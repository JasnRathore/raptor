import type { CompletionResult, WebAttachment, WebUsage } from "./claude-web.js";
import {
  buildExecResultMessage,
  buildFirstMessage,
  buildMisfenceNudge,
  withPendingResults,
  type ExecOutcome,
} from "./prompt.js";
import type { ExecResult } from "./sandbox.js";
import { ExecStreamFilter, findMisfencedToolCode } from "./toolparse.js";

export interface CompletionRequest {
  prompt: string;
  /** Native claude.ai inline text documents, passed only with the user's first request of a turn. */
  attachments?: WebAttachment[];
  /** Native claude.ai uploaded file ids, passed only with the user's first request of a turn. */
  files?: string[];
  signal?: AbortSignal;
  /** Receives raw assistant text deltas (prose and `exec` fences alike). */
  onTextDelta?: (delta: string) => void;
  /**
   * Set when the transport supports it: polled during the stream and, once it
   * returns true, the transport stops reading and resolves with the text so far.
   */
  shouldStop?: () => boolean;
}

/**
 * Sends one prompt into the current claude.ai conversation and resolves with
 * the complete raw reply. Injected so the turn loop can be tested without the
 * network.
 */
export type Complete = (request: CompletionRequest) => Promise<CompletionResult>;

export type TurnStopReason = "end_turn" | "max_turns" | "max_tokens" | "refusal";

export interface TurnSummary {
  stopReason: TurnStopReason;
  /** Model requests made during this turn (each request may run several exec scripts). */
  requests: number;
  /** exec scripts actually run during this turn. */
  execCalls: number;
  durationMs: number;
  /** Latest claude.ai plan-usage snapshot reported during this turn, if any. */
  usage: WebUsage | null;
}

/** UI callbacks. All optional so tests and one-shot modes can stay silent. */
export interface TurnUi {
  onRequestStart?(): void;
  onRequestEnd?(): void;
  onAssistantStart?(): void;
  onTextDelta?(delta: string): void;
  onAssistantEnd?(): void;
  onExecStart?(code: string): void;
  onExecEnd?(result: ExecResult): void;
  onInfo?(message: string): void;
  onWarning?(message: string): void;
  onTurnEnd?(summary: TurnSummary): void;
}

export interface RunTurnOptions {
  complete: Complete;
  prompt: string;
  /** Bridge instructions, injected with the first message of a conversation. */
  instructions: string;
  /** True when this is the first message of a new claude.ai conversation. */
  firstMessage: boolean;
  /** Maximum number of model round-trips for this user request. */
  maxTurns: number;
  /** Runs the model's script (sandbox + host tools + store). Receives the turn signal. */
  runExec: (code: string, signal?: AbortSignal) => Promise<ExecResult>;
  /**
   * Exec results from an earlier turn that never reached the model. They are
   * delivered ahead of `prompt` so nothing the scripts produced is lost.
   */
  pending?: ExecOutcome[];
  /** Overrides the note shown above carried-over exec results. */
  pendingNote?: string;
  /**
   * Called with the exec results that were produced but not delivered when the
   * turn ends (max-turns, abort) or fails (network/auth error). Called with an
   * empty array once everything has been delivered.
   */
  onPendingResults?: (outcomes: ExecOutcome[]) => void;
  /**
   * Messages the user typed while the turn was running. Asked for between tool
   * calls, so they reach the model with the exec results at no extra request.
   */
  steer?: () => string[];
  ui?: TurnUi;
  signal?: AbortSignal;
  /**
   * When a reply has no exec block but contains tool-calling code in an
   * ordinary js/ts fence, ask the model once per turn to resend it as an exec
   * block. Default true.
   */
  nudgeMisfencedCode?: boolean;
  /**
   * Stop consuming each reply as soon as its first exec block closes and run it
   * right away. Later prose or additional exec blocks in that reply are
   * ignored, and transports that can cancel the stream do so. Default false.
   */
  stopAtFirstExec?: boolean;
  /** Native claude.ai inline text documents sent with the user's first request (not follow-ups). */
  attachments?: WebAttachment[];
  /** Native claude.ai uploaded file ids sent with the user's first request (not follow-ups). */
  files?: string[];
}

function abortError(): Error {
  const err = new Error("Request cancelled");
  err.name = "AbortError";
  return err;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  throw abortError();
}

export function formatToolResult(result: ExecResult): string {
  if (!result.isError) return result.output;
  const error = result.error ?? "exec failed";
  if (result.hasOutput && result.output.trim().length > 0) {
    return `Error: ${error}\n\nOutput produced before the error:\n${result.output}`;
  }
  return `Error: ${error}`;
}

const INTERRUPTED_BEFORE_START = "Not run: the user interrupted the turn before this script started.";
const INTERRUPTED_MID_RUN = "Interrupted by the user before this script finished.";

/**
 * Code Mode turn loop over a claude.ai conversation.
 *
 * One user request goes in. Each round-trip sends a prompt (the user's text on
 * a fresh conversation — wrapped with the bridge instructions — or the
 * `<exec_result>` message for the previous reply's exec blocks). The streamed
 * reply is split into prose (forwarded to the UI live) and `exec` blocks,
 * which are run in order. When a reply contains no `exec` block, the turn is
 * over. Conversation history lives on claude.ai's side.
 *
 * Exec results that are produced but never accepted by the model (the turn was
 * interrupted, hit maxTurns, or the next request failed) are reported through
 * `onPendingResults` so the caller can hand them over on the next message.
 */
export async function runTurn(opts: RunTurnOptions): Promise<TurnSummary> {
  const ui = opts.ui ?? {};
  const startedAt = Date.now();
  let requests = 0;
  let execCalls = 0;
  let stopReason: TurnStopReason = "max_turns";
  let usage: WebUsage | null = null;
  let nudged = false;
  let prompt = opts.prompt;
  /** Exec results that have been produced but not yet accepted by the model. */
  let unsent: ExecOutcome[] = opts.pending ? [...opts.pending] : [];

  const reportPending = (): void => {
    try {
      opts.onPendingResults?.(unsent.length > 0 ? [...unsent] : []);
    } catch {
      /* reporting must never mask the turn outcome */
    }
  };

  try {
    for (let step = 0; step < opts.maxTurns; step++) {
      throwIfAborted(opts.signal);

      if (step === 0) {
        if (unsent.length > 0) {
          const base = withPendingResults(opts.prompt, unsent, {
            wrapUserMessage: !opts.firstMessage,
            ...(opts.pendingNote !== undefined ? { note: opts.pendingNote } : {}),
          });
          prompt = opts.firstMessage ? buildFirstMessage(opts.instructions, base) : base;
        } else {
          prompt = opts.firstMessage ? buildFirstMessage(opts.instructions, opts.prompt) : opts.prompt;
        }
      }

      let textStarted = false;
      const stopAtFirstExec = opts.stopAtFirstExec === true;
      const filter = new ExecStreamFilter(
        (prose) => {
          if (!textStarted) {
            textStarted = true;
            ui.onAssistantStart?.();
          }
          ui.onTextDelta?.(prose);
        },
        stopAtFirstExec ? { stopAtFirstExec: true } : {},
      );

      ui.onRequestStart?.();
      let result: CompletionResult | undefined;
      let failure: unknown;
      let failed = false;
      let gotDelta = false;
      let raw = "";
      try {
        result = await opts.complete({
          prompt,
          ...(step === 0 && opts.attachments !== undefined && opts.attachments.length > 0
            ? { attachments: opts.attachments }
            : {}),
          ...(step === 0 && opts.files !== undefined && opts.files.length > 0 ? { files: opts.files } : {}),
          onTextDelta: (delta) => {
            gotDelta = true;
            raw += delta;
            filter.push(delta);
          },
          ...(stopAtFirstExec ? { shouldStop: () => filter.halted } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        // Tolerate transports that resolve without streaming deltas.
        if (!gotDelta && result.text.length > 0) {
          filter.push(result.text);
          raw = result.text;
        }
      } catch (err) {
        failed = true;
        failure = err;
      }
      try {
        filter.finish();
      } catch {
        /* finishing the parser must never mask the real outcome */
      }
      if (textStarted) ui.onAssistantEnd?.();
      ui.onRequestEnd?.();
      if (failed) throw failure;
      if (result === undefined) throw new Error("The model request finished without a reply.");

      // The model accepted this prompt (and anything carried in it).
      unsent = [];
      requests++;
      if (result.usage !== null) usage = result.usage;

      if (result.stopReason === "max_tokens" && filter.endedInsideExec) {
        stopReason = "max_tokens";
        ui.onWarning?.(
          "The reply was cut off in the middle of an `exec` block, so it was not run. Ask Claude to continue or split the task into smaller steps.",
        );
        break;
      }

      const blocks = filter.execBlocks;
      if (blocks.length === 0) {
        if (
          opts.nudgeMisfencedCode !== false &&
          !nudged &&
          result.stopReason !== "refusal" &&
          result.stopReason !== "max_tokens" &&
          findMisfencedToolCode(raw) !== null
        ) {
          nudged = true;
          ui.onInfo?.("Claude put tool-calling code in a non-`exec` fence, so nothing ran. Asking it to resend it as `exec`.");
          prompt = buildMisfenceNudge();
          continue;
        }
        if (result.stopReason === "refusal") {
          stopReason = "refusal";
          ui.onWarning?.("Claude declined this request (stop_reason: refusal).");
        } else if (result.stopReason === "max_tokens") {
          stopReason = "max_tokens";
          ui.onWarning?.("The reply hit the output limit and was cut off. Ask Claude to continue.");
        } else {
          stopReason = "end_turn";
        }
        break;
      }

      const outcomes: ExecOutcome[] = [];
      for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
        const code = blocks[blockIndex] ?? "";
        if (opts.signal?.aborted) {
          for (let rest = blockIndex; rest < blocks.length; rest++) {
            outcomes.push({ ok: false, content: INTERRUPTED_BEFORE_START });
          }
          unsent = outcomes;
          throw abortError();
        }
        ui.onExecStart?.(code);
        let execResult: ExecResult;
        try {
          execResult = await opts.runExec(code, opts.signal);
        } catch (err) {
          // runExec normally returns errors as results; never let a harness bug hang the turn.
          execResult = {
            output: "",
            hasOutput: false,
            isError: true,
            error: err instanceof Error ? err.message : String(err),
            logs: [],
            durationMs: 0,
          };
        }
        execCalls++;
        if (opts.signal?.aborted) {
          // The turn was interrupted: keep what this script produced (if it
          // finished) or say that it was cut short. Any later blocks never ran.
          ui.onExecEnd?.(execResult);
          outcomes.push(
            execResult.aborted === true
              ? { ok: false, content: INTERRUPTED_MID_RUN }
              : { ok: !execResult.isError, content: formatToolResult(execResult) },
          );
          for (let rest = blockIndex + 1; rest < blocks.length; rest++) {
            outcomes.push({ ok: false, content: INTERRUPTED_BEFORE_START });
          }
          unsent = outcomes;
          throw abortError();
        }
        ui.onExecEnd?.(execResult);
        outcomes.push({ ok: !execResult.isError, content: formatToolResult(execResult) });
      }

      unsent = outcomes;
      throwIfAborted(opts.signal);
      // Only when another request follows, or the message would be stranded.
      const typed = step + 1 < opts.maxTurns ? (opts.steer?.() ?? []) : [];
      const last = outcomes[outcomes.length - 1];
      // Kept on the outcome, so it is still delivered if this next request fails.
      if (typed.length > 0 && last !== undefined) last.userNote = typed.join("\n\n");
      prompt = buildExecResultMessage(outcomes);
    }

    if (stopReason === "max_turns") {
      ui.onWarning?.(`Stopped after ${opts.maxTurns} model requests (--max-turns). Send another message to continue.`);
    }

    reportPending();
    const summary: TurnSummary = {
      stopReason,
      requests,
      execCalls,
      durationMs: Date.now() - startedAt,
      usage,
    };
    ui.onTurnEnd?.(summary);
    return summary;
  } catch (err) {
    reportPending();
    throw err;
  }
}
