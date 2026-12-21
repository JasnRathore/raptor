import type { PromptReader, QuestionOptions } from "./input.js";
import type { AskUser, AskUserOutcome, AskUserRequest } from "./tools/ask.js";
import type { Ui } from "./ui.js";

export type AskLineOutcome = { kind: "answer"; answer: string | null } | { kind: "aborted" };

/**
 * Ask one line on the reader, racing an abort signal. On abort the pending
 * question is cancelled (resolved with null) so the shared reader never keeps
 * a ghost prompt around.
 */
export async function askLine(
  reader: PromptReader,
  prompt: string,
  signal: AbortSignal | undefined,
  opts: Pick<QuestionOptions, "escape" | "remember" | "kind"> = { remember: false },
): Promise<AskLineOutcome> {
  const answerPromise = reader.question(prompt, opts).then((answer) => ({ kind: "answer" as const, answer }));
  if (!signal) return answerPromise;
  if (signal.aborted) {
    reader.cancelPending();
    return { kind: "aborted" };
  }
  let cleanup: (() => void) | undefined;
  const abortPromise = new Promise<{ kind: "aborted" }>((resolve) => {
    const onAbort = () => resolve({ kind: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });
    cleanup = () => signal.removeEventListener("abort", onAbort);
  });
  let outcome: AskLineOutcome;
  try {
    outcome = await Promise.race([answerPromise, abortPromise]);
  } finally {
    cleanup?.();
  }
  if (outcome.kind === "aborted") reader.cancelPending();
  return outcome;
}

export interface UserAskerOptions {
  /** The reader to ask on, or null when running non-interactively (answers "unavailable"). */
  reader: PromptReader | null;
  ui: Ui;
  /** Signal for the current turn (or exec script), so an interrupt cancels a waiting question. */
  getSignal: () => AbortSignal | undefined;
  /** Called when the question prompt starts waiting for the user (e.g. to pause the exec timeout). */
  onWaitStart?: () => void;
  /** Called when that wait ends. Paired with `onWaitStart`. */
  onWaitEnd?: () => void;
}

function oneLine(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1).trimEnd()}…` : one;
}

/**
 * Backing implementation of `tools.ask.user`: shows the model's question in
 * the terminal, reads one answer line (number, option text, free text, or
 * Enter for the default), and serializes concurrent questions so only one is
 * pending on the shared reader at a time. Esc cancels the question; an
 * interrupt resolves "aborted".
 */
export function createUserAsker(opts: UserAskerOptions): AskUser {
  const { ui } = opts;
  const c = ui.c;

  const askNow = async (request: AskUserRequest, signal: AbortSignal | undefined): Promise<AskUserOutcome> => {
    const reader = opts.reader;
    if (reader === null) {
      ui.printWarning("user question skipped (running non-interactively): " + oneLine(request.question, 200));
      return { status: "unavailable" };
    }
    if (signal?.aborted) return { status: "aborted" };

    const options = request.options ?? [];
    const fallback = request.default;
    const resumeSpinner = ui.suspendSpinner();
    opts.onWaitStart?.();
    try {
      ui.printUserQuestion(request.question, options);
      const prompt = fallback !== undefined && fallback.length > 0 ? `  Answer ${c.dim("[" + fallback + "]")} › ` : "  Answer › ";
      for (;;) {
        const outcome = await askLine(reader, prompt, signal, { escape: "cancel", remember: false, kind: "ask" });
        if (outcome.kind === "aborted") {
          ui.printInfo("  Cancelled.");
          return { status: "aborted" };
        }
        if (outcome.answer === null) {
          ui.printInfo("  Cancelled.");
          return { status: "cancelled" };
        }
        const raw = outcome.answer.trim();
        if (raw.length === 0) {
          if (fallback !== undefined && fallback.length > 0) return { status: "answered", answer: fallback };
          ui.printInfo("  Please type an answer, or press Esc to cancel.");
          continue;
        }
        if (options.length > 0) {
          if (/^\d+$/.test(raw)) {
            const index = Number.parseInt(raw, 10);
            if (index >= 1 && index <= options.length) {
              return { status: "answered", answer: options[index - 1]! };
            }
            ui.printInfo(`  Please choose a number from 1 to ${options.length}, type an option, or press Esc to cancel.`);
            continue;
          }
          const match = options.find((option) => option.toLowerCase() === raw.toLowerCase());
          if (match !== undefined) return { status: "answered", answer: match };
        }
        return { status: "answered", answer: raw };
      }
    } finally {
      opts.onWaitEnd?.();
      resumeSpinner();
    }
  };

  // A script may ask several questions at once (Promise.all): serialize them
  // so only one prompt is pending on the reader at a time. Capture the signal
  // now, not when the queued question gets to run: the script may have ended
  // (or been interrupted) while this question was still queued.
  let queue: Promise<unknown> = Promise.resolve();
  return (request: AskUserRequest): Promise<AskUserOutcome> => {
    const signal = opts.getSignal();
    const result = queue.then(() => askNow(request, signal));
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}
