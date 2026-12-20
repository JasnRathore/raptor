import type { LineReader } from "./input.js";
import type { Ui } from "./ui.js";

export interface ShellApprovalOptions {
  /** Allow every command without asking (`--yes`, or permission mode auto). A function is checked on every command. */
  autoApprove: boolean | (() => boolean);
  /** The reader to ask on, or null when running non-interactively (deny by default). */
  reader: LineReader | null;
  ui: Ui;
  /** Working directory of shell commands, shown in the approval prompt. */
  cwd?: string;
  /** Signal for the current turn (or exec script), so an interrupt cancels a pending prompt. */
  getSignal: () => AbortSignal | undefined;
  /** Called when the approval prompt starts waiting for the user (e.g. to pause the exec timeout). */
  onWaitStart?: () => void;
  /** Called when that wait ends. Paired with `onWaitStart`. */
  onWaitEnd?: () => void;
  /** Called when the user answers "q" at the approval prompt. */
  onQuit: () => void;
}

export type ShellApprover = (command: string) => Promise<boolean>;

/**
 * The prefix remembered by "always": the command's first token (e.g. `npm` for
 * `npm test`). Commands that begin with an env assignment or a quoted path have
 * no safe short prefix, so the whole command is used instead.
 */
export function commandPrefix(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length === 0) return "";
  const first = trimmed.split(/\s+/, 1)[0] ?? "";
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) return trimmed;
  return first;
}

/** True when `command` is `prefix` itself or starts with `prefix` followed by whitespace. */
export function commandMatchesPrefix(command: string, prefix: string): boolean {
  if (prefix.length === 0) return false;
  const trimmed = command.trim();
  if (trimmed === prefix) return true;
  return trimmed.startsWith(prefix) && /\s/.test(trimmed.charAt(prefix.length));
}

type AskOutcome = { kind: "answer"; answer: string | null } | { kind: "aborted" };

async function ask(reader: LineReader, prompt: string, signal: AbortSignal | undefined): Promise<AskOutcome> {
  const answerPromise = reader.question(prompt, { remember: false }).then((answer) => ({ kind: "answer" as const, answer }));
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
  let outcome: AskOutcome;
  try {
    outcome = await Promise.race([answerPromise, abortPromise]);
  } finally {
    cleanup?.();
  }
  if (outcome.kind === "aborted") reader.cancelPending();
  return outcome;
}

/**
 * Gate for `tools.shell.run`. Every shell command the model asks for passes
 * through here: auto-approved with `--yes`, otherwise the user must answer the
 * prompt. Non-interactive runs deny by default.
 *
 * Answers: y = run once, n = deny, a = always allow this command prefix for the
 * session, s = allow every command for the session, q = quit. Anything else
 * re-prompts instead of denying by accident.
 */
export function createShellApprover(opts: ShellApprovalOptions): ShellApprover {
  const { ui } = opts;
  const c = ui.c;
  let sessionAllowAll = false;
  const allowedPrefixes: string[] = [];

  const denyNonInteractive = (command: string): false => {
    ui.printWarning(
      `shell command denied (running non-interactively without --yes): ${command}`,
    );
    return false;
  };

  const approveNow = async (command: string, signal: AbortSignal | undefined): Promise<boolean> => {
    const auto = typeof opts.autoApprove === "function" ? opts.autoApprove() : opts.autoApprove;
    if (auto || sessionAllowAll) return true;
    if (allowedPrefixes.some((prefix) => commandMatchesPrefix(command, prefix))) return true;
    const reader = opts.reader;
    if (reader === null) return denyNonInteractive(command);
    if (signal?.aborted) return false;

    const cwd = opts.cwd ?? process.cwd();
    const prefix = commandPrefix(command);
    const prefixLabel = prefix.length > 0 ? `${prefix} …` : "this command";
    // Hide the running spinner while the prompt is on screen: its redraws
    // would otherwise overwrite the question. Also pause the exec timeout so
    // time spent deciding does not count against the script's budget.
    const resumeSpinner = ui.suspendSpinner();
    opts.onWaitStart?.();
    try {
      ui.printShellApprovalRequest(command, cwd);
      const prompt =
        `  Allow? ${c.bold("y")}es · ${c.bold("n")}o · ${c.bold("a")}lways allow "${prefixLabel}" · ` +
        `${c.bold("s")}ession · ${c.bold("q")}uit › `;

      for (;;) {
        const outcome = await ask(reader, prompt, signal);
        if (outcome.kind === "aborted") {
          ui.printInfo("  Cancelled.");
          return false;
        }
        if (outcome.answer === null) return false;
        const choice = outcome.answer.trim().toLowerCase();

        if (choice === "y" || choice === "yes") return true;
        if (choice === "n" || choice === "no") return false;
        if (choice === "a" || choice === "always") {
          if (prefix.length > 0) {
            if (!allowedPrefixes.includes(prefix)) allowedPrefixes.push(prefix);
            ui.printInfo(`  Commands starting with "${prefix}" will be allowed without asking for the rest of this session.`);
          } else {
            sessionAllowAll = true;
            ui.printInfo("  Shell commands will be allowed without asking for the rest of this session.");
          }
          return true;
        }
        if (choice === "s" || choice === "session") {
          sessionAllowAll = true;
          ui.printInfo("  All shell commands will be allowed without asking for the rest of this session.");
          return true;
        }
        if (choice === "q" || choice === "quit") {
          opts.onQuit();
          return false;
        }
        ui.printInfo(
          `  Please answer y (yes), n (no), a (always allow "${prefixLabel}"), s (session), or q (quit).`,
        );
      }
    } finally {
      opts.onWaitEnd?.();
      resumeSpinner();
    }
  };

  // Scripts can start several shell.run calls at once (Promise.all). Serialize
  // the prompts so only one question is pending on the reader at a time. The
  // signal is captured now, not when the queued turn comes: a script can end
  // (or time out) before its queued approval ever gets to prompt.
  let queue: Promise<unknown> = Promise.resolve();
  return (command: string): Promise<boolean> => {
    const signal = opts.getSignal();
    const result = queue.then(() => approveNow(command, signal));
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

/** A file change waiting for the user's approval (permission mode ask). */
export interface WriteRequest {
  tool: string;
  path: string;
  /** Lines to show before asking: "- old", "+ new" for edits. */
  preview: string[];
}

export type WriteApprover = (request: WriteRequest) => Promise<boolean>;

export interface WriteApprovalOptions {
  /** The reader to ask on, or null when running non-interactively (deny). */
  reader: LineReader | null;
  ui: Ui;
  getSignal: () => AbortSignal | undefined;
  onWaitStart?: () => void;
  onWaitEnd?: () => void;
  onQuit: () => void;
}

/**
 * Gate for file changes in permission mode "ask". Answers: y = apply, n = deny,
 * a = apply this and every later change this session, q = quit. Prompts are
 * serialized like shell approvals, and non-interactive runs deny.
 */
export function createWriteApprover(opts: WriteApprovalOptions): WriteApprover {
  const { ui } = opts;
  const c = ui.c;
  let allowAll = false;

  const approveNow = async (request: WriteRequest, signal: AbortSignal | undefined): Promise<boolean> => {
    if (allowAll) return true;
    const reader = opts.reader;
    if (reader === null) {
      ui.printWarning(
        "file change denied (permission mode ask, running non-interactively): " + request.tool + " " + request.path,
      );
      return false;
    }
    if (signal?.aborted) return false;

    const resumeSpinner = ui.suspendSpinner();
    opts.onWaitStart?.();
    try {
      ui.printInfo("  " + request.tool + " " + request.path, { force: true });
      for (const line of request.preview) ui.printInfo("    " + line, { force: true });
      const prompt =
        "  Apply? " + c.bold("y") + "es \u00b7 " + c.bold("n") + "o \u00b7 " + c.bold("a") + "ll changes this session \u00b7 " + c.bold("q") + "uit \u203a ";

      for (;;) {
        const outcome = await ask(reader, prompt, signal);
        if (outcome.kind === "aborted") {
          ui.printInfo("  Cancelled.");
          return false;
        }
        if (outcome.answer === null) return false;
        const choice = outcome.answer.trim().toLowerCase();
        if (choice === "y" || choice === "yes") return true;
        if (choice === "n" || choice === "no") return false;
        if (choice === "a" || choice === "all" || choice === "always") {
          allowAll = true;
          ui.printInfo("  File changes will be applied without asking for the rest of this session.");
          return true;
        }
        if (choice === "q" || choice === "quit") {
          opts.onQuit();
          return false;
        }
        ui.printInfo("  Please answer y (yes), n (no), a (all changes this session), or q (quit).");
      }
    } finally {
      opts.onWaitEnd?.();
      resumeSpinner();
    }
  };

  let queue: Promise<unknown> = Promise.resolve();
  return (request: WriteRequest): Promise<boolean> => {
    const signal = opts.getSignal();
    const result = queue.then(() => approveNow(request, signal));
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}
