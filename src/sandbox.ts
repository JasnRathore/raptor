import vm from "node:vm";
import { format } from "node:util";
import type { RuntimeTools } from "./tools/types.js";

export type SandboxEvent =
  | { type: "log"; line: string }
  | { type: "tool-start"; name: string; args: unknown }
  | { type: "tool-end"; name: string; args: unknown; ok: boolean; ms: number; result?: unknown; error?: string };

/**
 * Handle for the wall-clock timeout of one exec script. Host tools that block
 * on the user (a shell approval prompt, for example) pause the clock while
 * they wait, so time spent deciding does not count against the script's
 * budget. pause() and resume() must be balanced; once the script has ended
 * both are no-ops.
 */
export interface ExecTimeoutControl {
  pause(): void;
  resume(): void;
}

export interface SandboxOptions {
  /** Typed host tools exposed to the script as `tools.<namespace>.<fn>(args)`. */
  tools: RuntimeTools;
  /** Backing map for `store(key, value)` / `load(key)`. Reuse one map across calls to persist state. */
  store?: Map<string, unknown>;
  /** Wall-clock limit for the whole script, including awaited tool calls (and excluding time spent paused via `onTimeoutControl`). */
  timeoutMs?: number;
  /** Cap on what is returned to the model. */
  maxOutputChars?: number;
  /** Backing implementation for the sandbox's `tools.describe(name)` helper (returns declarations for one namespace or tool). */
  describeTool?: (name: string) => string;
  /** Called before the script starts with a handle that can pause and resume its wall-clock timeout. */
  onTimeoutControl?: (control: ExecTimeoutControl) => void;
  /** Called after a timeout fires, before the result is returned (e.g. to kill spawned shell commands). */
  onTimeout?: () => void;
  /** Aborting this signal stops waiting for the script (e.g. the user pressed Esc). */
  signal?: AbortSignal;
  /** Called when the signal aborts, before the result is returned (e.g. to kill spawned shell commands). */
  onAbort?: () => void;
  /** Observability hook for logs and host tool calls. Errors thrown here are ignored. */
  onEvent?: (event: SandboxEvent) => void;
}

export interface ExecResult {
  /** What the model receives: text() output, or a fallback (return value / console logs / placeholder). */
  output: string;
  /** True when text() or a non-undefined return value produced the output. */
  hasOutput: boolean;
  isError: boolean;
  /** Error name + message (and a short stack for script errors) when isError is true. */
  error?: string;
  logs: string[];
  durationMs: number;
  /** True when the script was stopped because the run was interrupted. */
  aborted?: boolean;
}

const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_MAX_OUTPUT_CHARS = 40_000;
const MAX_ERROR_CHARS = 2_000;

class SandboxTimeout extends Error {}
class SandboxAbort extends Error {}

function isErrorLike(value: unknown): value is { name: string; message: string; stack?: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { name?: unknown }).name === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

function formatPart(part: unknown): string {
  if (typeof part === "string") return part;
  if (part === undefined) return "undefined";
  if (isErrorLike(part)) return `${part.name}: ${part.message}`;
  try {
    const json = JSON.stringify(part, null, 2);
    if (json !== undefined) return json;
  } catch {
    /* fall through to String() */
  }
  return String(part);
}

/** Keep frames from the model's own script (and map them back to its line numbers). */
function scriptFrames(lines: string[]): string[] {
  const frames: string[] = [];
  for (const line of lines) {
    if (!/^\s+at\s/.test(line)) continue;
    const m = /exec\.js:(\d+)(?::(\d+))?/.exec(line);
    if (m === null) continue;
    // The wrapper "(async () => {" is line 1 of exec.js.
    const codeLine = Number(m[1]) - 1;
    if (codeLine < 1) continue;
    frames.push(line.replace(/exec\.js:\d+(?::\d+)?/, `exec.js:${codeLine}${m[2] !== undefined ? `:${m[2]}` : ""}`));
    if (frames.length >= 5) break;
  }
  return frames;
}

function describeError(err: unknown, timedOut: boolean, aborted: boolean, timeoutMs: number): string {
  if (aborted || err instanceof SandboxAbort) return "Interrupted.";
  if (timedOut || (isErrorLike(err) && (err as { code?: unknown }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT")) {
    return `exec timed out after ${timeoutMs} ms. A synchronous loop or an awaited call is likely stuck; simplify the script or run less work per exec.`;
  }
  if (isErrorLike(err)) {
    if (err.name === "ToolError") return err.message.slice(0, MAX_ERROR_CHARS);
    const lines = typeof err.stack === "string" ? err.stack.split("\n") : [];
    const header = `${err.name}: ${err.message}`;
    // Compile errors from `new vm.Script` have a stack that starts with the
    // location ("exec.js:17") followed by the source excerpt and caret, with
    // the "SyntaxError: …" line after them. Report the real message and the
    // line in the model's script instead of just the location.
    const compile = /^exec\.js:(\d+)(?::(\d+))?$/.exec((lines[0] ?? "").trim());
    if (compile !== null) {
      const codeLine = Number(compile[1]) - 1;
      const where = codeLine >= 1 ? ` (line ${codeLine} of the script)` : "";
      return `${header}${where}`.slice(0, MAX_ERROR_CHARS);
    }
    const frames = scriptFrames(lines);
    return (frames.length > 0 ? [header, ...frames].join("\n") : header).slice(0, MAX_ERROR_CHARS);
  }
  return String(err).slice(0, MAX_ERROR_CHARS);
}

function wrapTools(
  tools: RuntimeTools,
  emit: (event: SandboxEvent) => void,
  isStopped: () => boolean = () => false,
): RuntimeTools {
  const wrapped: RuntimeTools = {};
  for (const [namespace, fns] of Object.entries(tools)) {
    const group: Record<string, (args?: unknown) => Promise<unknown>> = {};
    for (const [fnName, fn] of Object.entries(fns)) {
      const fullName = `${namespace}.${fnName}`;
      group[fnName] = async (args?: unknown) => {
        // A script that kept running in the background after a timeout or
        // interrupt (e.g. after an awaited call settled) must not start new tools.
        if (isStopped()) throw new Error("Interrupted.");
        emit({ type: "tool-start", name: fullName, args });
        const startedAt = Date.now();
        try {
          const result = await fn(args);
          emit({ type: "tool-end", name: fullName, args, ok: true, ms: Date.now() - startedAt, result });
          return result;
        } catch (err) {
          const wrapped = err instanceof Error ? err : new Error(String(err));
          emit({
            type: "tool-end",
            name: fullName,
            args,
            ok: false,
            ms: Date.now() - startedAt,
            error: wrapped.message,
          });
          throw wrapped;
        }
      };
    }
    wrapped[namespace] = group;
  }
  return wrapped;
}

/**
 * Run a model-written async JavaScript function body in a `node:vm` context.
 *
 * Contract (mirrors the Code Mode article):
 *  - `await tools.<ns>.<fn>(args)` calls host tools across a structured bridge.
 *  - `text(...parts)` is the ONLY thing (besides a returned value) that enters the
 *    model's context. Raw tool payloads stay in memory here.
 *  - `store(key, value)` / `load(key)` keep state across exec calls without tokens.
 *  - `console.*` output is shown to the user, not returned to the model.
 *
 * SECURITY: `node:vm` is not a hardened security boundary against adversarial code.
 * It hides Node globals so the model's scripts only see the curated API, and file
 * tools enforce workspace containment, but a determined escape is possible. This is
 * acceptable for code generated by Claude on your own machine (the same trust level
 * as approving a shell command); use QuickJS / isolated-vm for untrusted code.
 */
export async function runExec(code: string, opts: SandboxOptions): Promise<ExecResult> {
  const startedAt = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputChars = opts.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const store = opts.store ?? new Map<string, unknown>();

  const logs: string[] = [];
  const outputChunks: string[] = [];
  let closed = false;

  const emit = (event: SandboxEvent) => {
    if (closed) return;
    try {
      opts.onEvent?.(event);
    } catch {
      /* UI hooks must never break execution */
    }
  };

  if (opts.signal?.aborted) {
    try {
      opts.onAbort?.();
    } catch {
      /* ignore */
    }
    return {
      output: "",
      hasOutput: false,
      isError: true,
      error: "Interrupted.",
      logs: [],
      durationMs: 0,
      aborted: true,
    };
  }

  const recordLog = (...args: unknown[]) => {
    if (closed) return;
    const line = format(...args);
    logs.push(line);
    emit({ type: "log", line });
  };

  // Timers are tracked so a script cannot keep the process alive after its exec ends.
  let nextTimerId = 1;
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  const intervals = new Map<number, ReturnType<typeof setInterval>>();

  const wrappedTools: Record<string, unknown> = wrapTools(opts.tools, emit, () => closed);
  wrappedTools["describe"] = (name: unknown): string => {
    if (closed) throw new Error("Interrupted.");
    if (typeof name !== "string") throw new Error('tools.describe(name): name must be a string such as "git" or "git.status"');
    if (opts.describeTool === undefined) throw new Error("tools.describe is not available in this sandbox");
    return opts.describeTool(name);
  };

  const sandbox: Record<string, unknown> = {
    tools: wrappedTools,
    text: (...parts: unknown[]) => {
      outputChunks.push(parts.map(formatPart).join(" "));
    },
    store: (key: unknown, value: unknown) => {
      if (typeof key !== "string" || key.length === 0) {
        throw new Error("store(key, value): key must be a non-empty string");
      }
      let copy: unknown;
      try {
        copy = structuredClone(value);
      } catch {
        copy = value;
      }
      store.set(key, copy);
    },
    load: (key: unknown) => {
      if (typeof key !== "string") throw new Error("load(key): key must be a string");
      return store.get(key);
    },
    console: {
      log: recordLog,
      info: recordLog,
      warn: recordLog,
      error: recordLog,
      debug: recordLog,
      dir: (value: unknown) => recordLog(value),
      table: (value: unknown) => recordLog(value),
    },
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    queueMicrotask,
    structuredClone,
    setTimeout: (fn: unknown, ms?: number, ...args: unknown[]) => {
      const id = nextTimerId++;
      const handle = setTimeout(() => {
        timers.delete(id);
        try {
          if (typeof fn === "function") (fn as (...a: unknown[]) => void)(...args);
        } catch (err) {
          recordLog("Uncaught error in setTimeout callback:", formatPart(err));
        }
      }, ms);
      timers.set(id, handle);
      return id;
    },
    clearTimeout: (id: unknown) => {
      if (typeof id !== "number") return;
      const handle = timers.get(id);
      if (handle !== undefined) {
        clearTimeout(handle);
        timers.delete(id);
      }
    },
    setInterval: (fn: unknown, ms?: number, ...args: unknown[]) => {
      const id = nextTimerId++;
      const handle = setInterval(() => {
        try {
          if (typeof fn === "function") (fn as (...a: unknown[]) => void)(...args);
        } catch (err) {
          recordLog("Uncaught error in setInterval callback:", formatPart(err));
        }
      }, ms);
      intervals.set(id, handle);
      return id;
    },
    clearInterval: (id: unknown) => {
      if (typeof id !== "number") return;
      const handle = intervals.get(id);
      if (handle !== undefined) {
        clearInterval(handle);
        intervals.delete(id);
      }
    },
  };

  const context = vm.createContext(sandbox, {
    name: "codemode-exec",
    codeGeneration: { strings: false, wasm: false },
  });

  let returned: unknown;
  let thrown: unknown;
  let hasThrown = false;
  let timedOut = false;
  let aborted = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let abortListener: (() => void) | undefined;
  let rejectTimeout: ((err: Error) => void) | undefined;
  let finished = false;

  // Wall-clock timeout that can be paused while a tool waits for the user
  // (e.g. a shell approval prompt). Only the time the script is actually
  // running counts against its budget.
  let remainingMs = timeoutMs;
  let runningSince = 0;
  let pauseDepth = 0;
  const armTimeout = (ms: number): void => {
    runningSince = Date.now();
    timeoutHandle = setTimeout(() => {
      timeoutHandle = undefined;
      rejectTimeout?.(new SandboxTimeout());
    }, Math.max(0, ms));
    timeoutHandle.unref?.();
  };
  const timeoutControl: ExecTimeoutControl = {
    pause: () => {
      if (finished) return;
      pauseDepth++;
      if (pauseDepth === 1 && timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
        remainingMs = Math.max(0, remainingMs - (Date.now() - runningSince));
      }
    },
    resume: () => {
      if (finished || pauseDepth === 0) return;
      pauseDepth--;
      if (pauseDepth === 0) armTimeout(remainingMs);
    },
  };

  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });

  try {
    opts.onTimeoutControl?.(timeoutControl);
  } catch {
    /* host hooks must never break execution */
  }

  try {
    // Wrapping in an async IIFE allows top-level await and `return value`.
    const script = new vm.Script(`(async () => {\n${code}\n})()`, {
      filename: "exec.js",
    });
    // Arm the timeout before running the script: its synchronous part can call
    // a tool that pauses the clock (a shell approval prompt starts waiting
    // before the script reaches its first await).
    if (pauseDepth === 0) armTimeout(remainingMs);
    // Note: runInContext runs the script synchronously up to its first await,
    // so a tool called there could already have aborted the signal. Check
    // `signal.aborted` when subscribing so that abort is never missed.
    const vmPromise = script.runInContext(context, { timeout: timeoutMs, displayErrors: false });

    const abortPromise = new Promise<never>((_, reject) => {
      const signal = opts.signal;
      if (!signal) return; // never settles: there is nothing to abort
      abortListener = () => {
        reject(new SandboxAbort());
      };
      if (signal.aborted) {
        abortListener();
        return;
      }
      signal.addEventListener("abort", abortListener, { once: true });
    });

    returned = await Promise.race([Promise.resolve(vmPromise as Promise<unknown>), timeoutPromise, abortPromise]);
  } catch (err) {
    hasThrown = true;
    thrown = err;
    // The race rejects with exactly one error. Classify the outcome by that
    // error (not by later flags) so that a timeout which also aborts pending
    // work — via onTimeout — is still reported as a timeout, not an interrupt.
    const vmTimedOut =
      isErrorLike(err) && (err as { code?: unknown }).code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
    if (err instanceof SandboxTimeout || vmTimedOut) {
      timedOut = true;
      try {
        opts.onTimeout?.();
      } catch {
        /* ignore */
      }
    } else if (err instanceof SandboxAbort) {
      aborted = true;
      try {
        opts.onAbort?.();
      } catch {
        /* ignore */
      }
    }
  } finally {
    finished = true;
    closed = true;
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    if (abortListener !== undefined) opts.signal?.removeEventListener("abort", abortListener);
    for (const handle of timers.values()) clearTimeout(handle);
    for (const handle of intervals.values()) clearInterval(handle);
    timers.clear();
    intervals.clear();
  }

  let output = outputChunks.filter((chunk) => chunk.length > 0).join("\n");
  let hasOutput = outputChunks.length > 0;

  if (!hasOutput) {
    if (returned !== undefined) {
      output = formatPart(returned);
      hasOutput = true;
    } else if (logs.length > 0) {
      // Forgiving fallback: models sometimes console.log() instead of calling text().
      output = logs.join("\n");
    }
  }

  if (output.length > maxOutputChars) {
    const fullOutput = output;
    const omitted = fullOutput.length - maxOutputChars;
    // Stash the full text in the session store under a fresh key so the model
    // can load and filter it in a later script instead of losing it. Reuse an
    // identical earlier stash (the model may re-emit it) and never overwrite a
    // key the model stored itself.
    let stashKey = "";
    for (let n = 1; ; n++) {
      const candidate = `__output_${n}`;
      if (!store.has(candidate)) {
        store.set(candidate, fullOutput);
        stashKey = candidate;
        break;
      }
      if (store.get(candidate) === fullOutput) {
        stashKey = candidate;
        break;
      }
    }
    const quoted = JSON.stringify(stashKey);
    output =
      `${fullOutput.slice(0, maxOutputChars)}\n... [output truncated: ${omitted} more characters; ` +
      `the full ${fullOutput.length}-character output is in store() under ${quoted} — ` +
      `call load(${quoted}) in a later exec script to inspect or summarise it]`;
  }

  const durationMs = Date.now() - startedAt;

  if (hasThrown) {
    return {
      output,
      hasOutput,
      isError: true,
      error: describeError(thrown, timedOut, aborted, timeoutMs),
      logs,
      durationMs,
      ...(aborted ? { aborted: true } : {}),
    };
  }

  if (output.trim().length === 0) {
    output = "(no output — pass results to text(...) to return them to the model)";
  }

  return { output, hasOutput, isError: false, logs, durationMs };
}
