/**
 * TUI attached to a background daemon session: the worker owns the agent and
 * keeps running when this terminal closes. Daemon events drive the same TuiApp
 * that the in-process TUI uses, and composer/modal input goes back to the
 * session over the daemon protocol.
 */
import { envVar } from "./env.js";
import { BUILTIN_COMMAND_NAMES } from "./commands.js";
import { createCompleter } from "./completion.js";
import { getConfigPaths, saveHistory } from "./config.js";
import { draftStore } from "./drafts.js";
import {
  daemonAttach,
  daemonSendInput,
  ensureDaemon,
  openDaemonEvents,
  type BridgeEvent,
  type DaemonAttachResponse,
  type DaemonEventStream,
  type DaemonInfo,
} from "./daemon.js";
import type { PromptKind } from "./input.js";
import type { ExecResult } from "./sandbox.js";
import { openTuiSession, type OpenTuiOptions, type TuiApp } from "./tui.js";
import type { UiChrome, SpinnerOptions } from "./ui.js";
import type { WebUsage } from "./claude-web.js";

export interface DaemonTuiOptions {
  version: string;
  verbose?: boolean;
  quiet?: boolean;
  color?: boolean;
  resume?: string;
  continue?: boolean;
  daemonSession?: string;
  /** Raw CLI arguments forwarded to the worker when it has to be created. */
  args?: string[];
  /** Environment for config/daemon discovery (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
  /** Working directory to attach from (defaults to process.cwd()). */
  cwd?: string;
  /** CLI entry used when starting the daemon (defaults to process.argv[1]). */
  cliEntry?: string;
  /** Override the TUI app factory (used by rendered tests). */
  openApp?: (options: OpenTuiOptions) => Promise<TuiApp>;
}

export type DaemonTuiOutcome =
  | { kind: "done"; code: number }
  | { kind: "fallback"; warning?: string }
  | { kind: "error"; message: string };

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function skillEntries(value: unknown): { name: string; description: string; project: boolean }[] {
  if (!Array.isArray(value)) return [];
  const out: { name: string; description: string; project: boolean }[] = [];
  for (const raw of value) {
    const entry = asRecord(raw);
    if (entry === null || typeof entry.name !== "string") continue;
    out.push({
      name: entry.name,
      description: typeof entry.description === "string" ? entry.description : "",
      project: entry.project === true,
    });
  }
  return out;
}

function printQuestionContext(ui: TuiApp["ui"], kind: PromptKind, event: BridgeEvent): void {
  const context = asRecord(event.context);
  const type = context !== null ? asString(context.type) : "";
  if (type === "shell" || kind === "approval") {
    if (context !== null && typeof context.command === "string") {
      const cwd = typeof context.cwd === "string" && context.cwd.length > 0 ? context.cwd : undefined;
      ui.printShellApprovalRequest(context.command, cwd);
    }
    return;
  }
  if (type === "write" || kind === "write-approval") {
    if (context !== null) {
      const preview = asStringArray(context.preview);
      ui.printWriteApprovalRequest({
        tool: asString(context.tool),
        path: asString(context.path),
        preview,
        ...(context.forced === true ? { forced: true } : {}),
      });
    }
    return;
  }
  if (type === "ask" || kind === "ask") {
    if (context !== null) {
      ui.printUserQuestion(asString(context.question) || asString(event.prompt), asStringArray(context.options));
    }
    return;
  }
  if (type === "login") {
    ui.printLoginIntro();
    const url = asString(context?.url);
    if (url.length > 0) {
      ui.printInfo("Sign in at " + url + " in your browser, then paste the sessionKey value here.", { force: true });
    }
  }
}

function applyEvent(app: TuiApp, event: BridgeEvent, state: { busyStarted: number | null }): void {
  const { ui, reader } = app;
  switch (event.type) {
    case "hello": {
      const history = asStringArray(event.history);
      if (history.length > 0 || reader.getHistory().length > 0) reader.seedHistory(history);
      break;
    }
    case "clear":
      app.showHome();
      break;
    case "chrome": {
      const patch = asRecord(event.patch);
      if (patch !== null) ui.updateChrome(patch as Partial<UiChrome>);
      break;
    }
    case "delta":
      ui.writeText(asString(event.text));
      break;
    case "textEnd":
      ui.ensureNewline();
      break;
    case "assistant":
      ui.printReply(asString(event.text));
      break;
    case "user":
      ui.printUserEcho(asString(event.text));
      break;
    case "exec":
      ui.printExec(asString(event.code));
      break;
    case "tool": {
      const diff = asStringArray(event.diff);
      ui.printToolTrace({ ok: event.ok !== false, text: asString(event.text), ...(diff.length > 0 ? { diff } : {}) });
      break;
    }
    case "exec_result": {
      const output = asString(event.output);
      const error = asString(event.error);
      const result: ExecResult = {
        output,
        hasOutput: output.length > 0,
        isError: event.ok === false,
        ...(error.length > 0 ? { error } : {}),
        logs: [],
        durationMs: typeof event.ms === "number" ? event.ms : 0,
        ...(event.aborted === true ? { aborted: true } : {}),
      };
      ui.printExecResult(result);
      break;
    }
    case "output":
      ui.showOutput(asString(event.chunk));
      break;
    case "log":
      ui.printLog(asString(event.text));
      break;
    case "summary": {
      const percent = typeof event.usagePercent === "number" ? event.usagePercent : undefined;
      ui.printTurnSummary(
        {
          stopReason: "end_turn",
          requests: typeof event.requests === "number" ? event.requests : 0,
          execCalls: typeof event.execCalls === "number" ? event.execCalls : 0,
          durationMs: typeof event.ms === "number" ? event.ms : 0,
          usage:
            percent === undefined
              ? null
              : { withinLimit: true, ...(percent !== undefined ? { percent } : {}), resetsAt: null, windows: [] },
        },
        asString(event.model),
      );
      break;
    }
    case "usage":
      ui.printUsage((asRecord(event.usage) as WebUsage | null) ?? null);
      break;
    case "loaded":
      ui.printLoaded({
        project: typeof event.project === "string" ? event.project : null,
        skills: typeof event.skills === "number" ? event.skills : 0,
        commands: asStringArray(event.commands),
      });
      break;
    case "skills":
      ui.printSkillList(skillEntries(event.skills));
      break;
    case "section":
      ui.printSection(asString(event.title), asString(event.body));
      break;
    case "note": {
      const level = asString(event.level);
      const text = asString(event.text);
      if (level === "error") ui.printError(text);
      else if (level === "warning") ui.printWarning(text);
      else ui.printInfo(text);
      break;
    }
    case "activity": {
      const text = asString(event.text);
      if (text.length > 0) {
        const detail = asString(event.detail);
        const opts: SpinnerOptions = {
          hint: "Esc to interrupt",
          hintDelaySeconds: 3,
          ...(detail.length > 0 ? { detail: () => detail } : {}),
        };
        ui.startSpinner(text, opts);
      } else ui.stopSpinner();
      break;
    }
    case "busy": {
      const wasBusy = reader.remoteBusy;
      reader.setRemoteBusy(true);
      if (!wasBusy) {
        state.busyStarted = Date.now();
        ui.taskStarted();
      }
      break;
    }
    case "idle": {
      const wasBusy = reader.remoteBusy;
      const started = state.busyStarted;
      state.busyStarted = null;
      reader.setRemoteBusy(false);
      ui.taskFinished(wasBusy && started !== null ? Math.round((Date.now() - started) / 1000) : 0);
      ui.stopSpinner();
      break;
    }
    case "queued":
      reader.setRemoteQueued(typeof event.count === "number" ? event.count : 0);
      break;
    case "stderr": {
      const line = asString(event.line);
      if (line.length > 0 && !/ExperimentalWarning|--trace-warnings/.test(line)) ui.printWarning(line);
      break;
    }
    default:
      break;
  }
}

export async function runDaemonTui(options: DaemonTuiOptions): Promise<DaemonTuiOutcome> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  if (envVar(env, "NO_DAEMON") === "1") return { kind: "fallback" };

  const info: DaemonInfo | null = await ensureDaemon(env, options.cliEntry ?? process.argv[1] ?? "");
  if (info === null) {
    return { kind: "fallback", warning: "could not start the background session daemon; using the in-process TUI instead." };
  }

  let app: TuiApp;
  try {
    const openApp = options.openApp ?? openTuiSession;
    app = await openApp({
      history: [],
      verbose: options.verbose,
      quiet: options.quiet,
      color: options.color,
      title: "raptor",
      version: options.version,
    });
  } catch (err) {
    return { kind: "fallback", warning: "Could not start the TUI (" + (err instanceof Error ? err.message : String(err)) + "); using the line-based session instead." };
  }

  const { ui, reader } = app;
  reader.remote = true;
  const remoteCommands: string[] = [...BUILTIN_COMMAND_NAMES, "sidebar"];
  reader.completer = createCompleter({
    workspaceRoot: cwd,
    commands: () => remoteCommands,
  });

  let attach: DaemonAttachResponse;
  try {
    attach = await daemonAttach(info, {
      cwd,
      ...(options.daemonSession !== undefined && options.daemonSession.length > 0
        ? { sessionId: options.daemonSession }
        : {}),
      ...(options.resume !== undefined && options.resume.length > 0 ? { resume: options.resume } : {}),
      ...(options.continue === true ? { continue: true } : {}),
      args: options.args ?? process.argv.slice(2),
    });
  } catch (err) {
    reader.close();
    await app.closed.catch(() => {});
    return { kind: "error", message: err instanceof Error ? err.message : String(err) };
  }

  let inputChain: Promise<void> = Promise.resolve();
  let closing = false;
  let sessionEnded = false;
  let streamClosed = false;
  let readyDone = false;
  let resolveReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const markReady = (): void => {
    if (readyDone) return;
    readyDone = true;
    resolveReady();
  };
  const sendInput = (message: Record<string, unknown>): void => {
    inputChain = inputChain.then(async () => {
      // Wait for the event stream to subscribe first so a response cannot be
      // routed to a client that has no stream yet.
      await ready;
      try {
        await daemonSendInput(info, attach.clientId, message);
      } catch (err) {
        if (!closing) {
          ui.printWarning("Could not reach the background session: " + (err instanceof Error ? err.message : String(err)));
        }
      }
    });
  };
  reader.onRemoteInput = sendInput;

  let activeQuestionId: number | null = null;
  let activePickId: number | null = null;

  reader.onInterrupt = () => {
    if (reader.cancelRemotePrompt()) return;
    if (reader.remoteBusy) sendInput({ type: "interrupt" });
    else if (!closing) app.close();
  };
  reader.onEscape = () => {
    if (reader.remoteBusy) sendInput({ type: "interrupt" });
  };
  reader.onCycleMode = () => {
    sendInput({ type: "cycleMode" });
  };

  const state = { busyStarted: null as number | null };
  const clearOpenPicker = (): void => {
    if (activePickId === null) return;
    activePickId = null;
    reader.cancelPending();
  };
  const showQuestion = (event: BridgeEvent): void => {
    const id = typeof event.id === "number" ? event.id : -1;
    const kind = (typeof event.kind === "string" ? event.kind : "ask") as PromptKind;
    const prompt = asString(event.prompt);
    printQuestionContext(ui, kind, event);
    clearOpenPicker();
    if (activeQuestionId !== null) {
      // Another pending question replaced this one; resolve locally without answering it.
      activeQuestionId = null;
      reader.cancelPending();
    }
    activeQuestionId = id;
    void reader
      .question(prompt, {
        kind,
        mask: event.mask === true,
        escape: event.cancellable === true ? "cancel" : "ignore",
      })
      .then((value) => {
        if (activeQuestionId !== id) return;
        activeQuestionId = null;
        sendInput({ type: "answer", id, value });
      })
      .catch(() => {
        if (activeQuestionId === id) activeQuestionId = null;
      });
  };
  const showPick = (event: BridgeEvent): void => {
    const id = typeof event.id === "number" ? event.id : -1;
    const title = asString(event.title);
    const items = asStringArray(event.items);
    const selected = typeof event.selected === "number" ? event.selected : 0;
    if (activeQuestionId !== null) {
      activeQuestionId = null;
      reader.cancelPending();
    }
    if (activePickId !== null) {
      activePickId = null;
      reader.cancelPending();
    }
    activePickId = id;
    void reader
      .pick(title, items, selected)
      .then((index) => {
        if (activePickId !== id) return;
        activePickId = null;
        sendInput({ type: "picked", id, index });
      })
      .catch(() => {
        if (activePickId === id) activePickId = null;
      });
  };

  const drafts = draftStore(getConfigPaths(env).home);
  let stream!: DaemonEventStream;
  let appDone = false;
  const closeApp = (): void => {
    if (appDone) return;
    appDone = true;
    try {
      app.close();
    } catch {
      /* already shut down */
    }
  };
  stream = openDaemonEvents(info, attach.session.id, attach.clientId, 0, {
    onEvent: (event) => {
      if (event.type === "synced") markReady();
      switch (event.type) {
        case "question":
          showQuestion(event);
          return;
        case "questionClosed": {
          if (activeQuestionId !== null && activeQuestionId === event.id) {
            activeQuestionId = null;
            reader.cancelPending();
          }
          return;
        }
        case "pick":
          showPick(event);
          return;
        case "pickClosed": {
          if (activePickId !== null && activePickId === event.id) {
            activePickId = null;
            reader.cancelPending();
          }
          return;
        }
        case "catalog": {
          const commands = Array.isArray(event.commands) ? event.commands : [];
          const names = commands
            .map((entry) => asRecord(entry))
            .filter((entry): entry is Record<string, unknown> => entry !== null && typeof entry.name === "string")
            .map((entry) => String(entry.name));
          if (names.length > 0) {
            remoteCommands.splice(0, remoteCommands.length, ...names, "sidebar");
          }
          applyEvent(app, event, state);
          reader.useDraft(drafts, {
            sessionId: typeof event.sessionId === "string" ? event.sessionId : null,
            saved: event.saved === true,
            workspace: typeof event.workspace === "string" ? event.workspace : cwd,
          });
          return;
        }
        case "exit": {
          sessionEnded = true;
          const code = typeof event.code === "number" ? event.code : null;
          if (code !== null && code !== 0) ui.printWarning("The background session ended unexpectedly (exit code " + code + ").");
          closeApp();
          return;
        }
        default:
          applyEvent(app, event, state);
          break;
      }
    },
    onError: (err) => {
      if (!closing && !sessionEnded) ui.printWarning("The background session stream ended: " + err.message);
    },
    onClose: () => {
      markReady();
      streamClosed = true;
      if (!closing && !sessionEnded) {
        ui.printWarning("The background session disconnected.");
        closeApp();
      }
    },
  });

  const onSigint = (): void => {
    closeApp();
  };
  process.on("SIGINT", onSigint);
  try {
    await app.closed;
  } finally {
    process.off("SIGINT", onSigint);
    closing = true;
    await inputChain.catch(() => {});
    if (!streamClosed) {
      stream.close();
      await stream.done.catch(() => {});
    }
    const history = reader.getHistory();
    if (history.length > 0) {
      try {
        await saveHistory(getConfigPaths(env), history);
      } catch {
        /* history persistence is best-effort */
      }
    }
  }
  return { kind: "done", code: 0 };
}
