/**
 * JSON-lines front end for graphical clients (`raptor --bridge`, used by the
 * desktop app). It plugs into the same two seams as the TUI: a Ui that emits
 * structured events on stdout and a PromptReader fed by messages on stdin, so
 * commands, approvals, sessions and permission rules behave exactly as they do
 * in the terminal.
 */
import { createInterface } from "node:readline";
import { commandPrefix } from "./approval.js";
import type { WriteRequest } from "./approval.js";
import type { TurnSummary } from "./agent.js";
import type { WebUsage } from "./claude-web.js";
import type { Completer } from "./completion.js";
import type { PromptKind, PromptReader, QuestionOptions } from "./input.js";
import type { ExecResult } from "./sandbox.js";
import type { ToolTrace } from "./trace.js";
import { InputHistory, stripAnsi } from "./tui-core.js";
import { Ui, formatPlanLabel, type BannerInfo, type SpinnerOptions, type UiChrome, type UiOptions } from "./ui.js";

export const BRIDGE_PROTOCOL = 1;
const DELTA_FLUSH_MS = 30;
const OUTPUT_FLUSH_MS = 100;
const OUTPUT_BUFFER_CHARS = 8_000;

export type BridgeEvent = { type: string } & Record<string, unknown>;
export type Emit = (event: BridgeEvent) => void;

/** What the client may ask for at any time, supplied by the CLI once the session is set up. */
export type BridgeHost = Record<string, (params: Record<string, unknown>) => unknown>;

/** Ui that reports everything as events instead of drawing it. */
export class BridgeUi extends Ui {
  private collected: string[] | null = null;
  private spinner: { text: string; opts: SpinnerOptions; startedAt: number } | null = null;
  private spinnerTick: ReturnType<typeof setInterval> | undefined;
  private suspended = false;
  private pendingOutput = "";
  private outputTimer: ReturnType<typeof setTimeout> | undefined;
  /** The approval or question about to be asked; the reader attaches it to the prompt. */
  private pendingRequest: Record<string, unknown> | null = null;

  constructor(private readonly send: Emit, opts: UiOptions = {}) {
    super({ ...opts, tty: true, color: false, quiet: false });
    this.maxReplayedDetails = Number.POSITIVE_INFINITY;
  }

  takeRequest(): Record<string, unknown> | null {
    const request = this.pendingRequest;
    this.pendingRequest = null;
    return request;
  }

  /** Empty the client's transcript (new or resumed session). */
  clear(): void {
    this.send({ type: "clear" });
  }

  protected override status(text = ""): void {
    const plain = stripAnsi(text);
    if (this.collected !== null) this.collected.push(plain);
    else if (plain.trim().length > 0) this.note("plain", plain);
  }

  private note(level: "plain" | "info" | "warning" | "error", text: string): void {
    this.send({ type: "note", level, text: stripAnsi(text) });
  }

  override updateChrome(patch: Partial<UiChrome>): void {
    this.send({ type: "chrome", patch });
  }

  override writeText(delta: string): void {
    if (delta.length === 0) return;
    this.stopSpinner();
    this.send({ type: "delta", text: delta });
  }

  override ensureNewline(): void {
    this.send({ type: "textEnd" });
  }

  override printReply(text: string): void {
    this.send({ type: "assistant", text });
  }

  override printUserEcho(text: string): void {
    this.send({ type: "user", text });
  }

  override printInfo(message: string): void {
    if (this.collected !== null) this.collected.push(stripAnsi(message));
    else this.note("info", message);
  }

  override printLoaded(info: { project: string | null; skills: number; commands: readonly string[] }): void {
    if (info.project === null && info.skills === 0 && info.commands.length === 0) return;
    this.send({ type: "loaded", ...info });
  }

  override printSkillList(skills: ReadonlyArray<{ name: string; description: string; project: boolean }>): void {
    this.send({ type: "skills", skills });
  }

  override printWarning(message: string): void {
    this.note("warning", message);
  }

  override printError(message: string): void {
    this.note("error", message);
  }

  override printSection(title: string, body: string): void {
    this.send({ type: "section", title: stripAnsi(title), body: stripAnsi(body) });
  }

  override printHelp(): void {
    const lines: string[] = [];
    this.collected = lines;
    try {
      super.printHelp();
    } finally {
      this.collected = null;
    }
    this.send({ type: "section", title: "Help", body: lines.join("\n").trim() });
  }

  override printBanner(info: BannerInfo): void {
    const account = [info.email, info.plan ? formatPlanLabel(info.plan) + " plan" : "", info.orgName].filter(Boolean).join(" · ");
    this.updateChrome({
      model: info.model,
      workspaceRoot: info.workspaceRoot,
      autoApprove: info.autoApprove,
      customEndpoint: info.customEndpoint === true,
      account,
    });
  }

  override printLoginIntro(): void {
    this.pendingRequest = { type: "login" };
  }

  /** Marks the next question as a sign-in for the desktop's in-app webview. */
  requestLogin(url: string): void {
    this.pendingRequest = { type: "login", url };
  }

  override printExec(code: string): void {
    this.send({ type: "exec", code });
  }

  override printToolTrace(trace: ToolTrace): void {
    this.send({ type: "tool", ok: trace.ok, text: stripAnsi(trace.text), diff: trace.diff ?? [] });
  }

  override printExecResult(result: ExecResult): void {
    this.flushOutput();
    this.send({
      type: "exec_result",
      ok: !result.isError,
      aborted: result.aborted === true,
      ms: result.durationMs,
      output: result.output,
      error: result.error ?? "",
    });
  }

  override printLog(line: string): void {
    this.send({ type: "log", text: stripAnsi(line) });
  }

  override printShellApprovalRequest(command: string, cwd?: string): void {
    this.pendingRequest = { type: "shell", command, cwd: cwd ?? "", prefix: commandPrefix(command) };
  }

  override printWriteApprovalRequest(request: WriteRequest): void {
    this.pendingRequest = {
      type: "write",
      tool: request.tool,
      path: request.path,
      preview: request.preview,
      forced: request.forced === true,
    };
  }

  override printUserQuestion(question: string, options: readonly string[] = []): void {
    this.pendingRequest = { type: "ask", question, options: [...options] };
  }

  override printUsage(usage: WebUsage | null): void {
    this.send({ type: "usage", usage });
  }

  override printTurnSummary(summary: TurnSummary, model: string): void {
    if (summary.requests === 0) return;
    this.send({
      type: "summary",
      model,
      requests: summary.requests,
      execCalls: summary.execCalls,
      ms: summary.durationMs,
      usagePercent: summary.usage?.percent ?? null,
    });
  }

  // ---- activity indicator ---------------------------------------------------

  private emitSpinner(): void {
    const s = this.spinner;
    if (s === null || this.suspended) {
      this.send({ type: "activity", text: null });
      return;
    }
    this.send({
      type: "activity",
      text: s.text,
      detail: s.opts.detail?.() ?? "",
      startedAt: s.startedAt,
    });
  }

  override startSpinner(text: string, opts: SpinnerOptions = {}): void {
    this.spinner = { text, opts, startedAt: this.spinner?.startedAt ?? Date.now() };
    if (this.spinnerTick !== undefined) clearInterval(this.spinnerTick);
    this.spinnerTick = undefined;
    if (opts.detail !== undefined) {
      this.spinnerTick = setInterval(() => this.emitSpinner(), 1_000);
      this.spinnerTick.unref?.();
    }
    this.emitSpinner();
  }

  override stopSpinner(): void {
    if (this.spinnerTick !== undefined) clearInterval(this.spinnerTick);
    this.spinnerTick = undefined;
    if (this.spinner === null) return;
    this.spinner = null;
    this.suspended = false;
    this.emitSpinner();
  }

  override suspendSpinner(): () => void {
    if (this.suspended) return () => {};
    this.suspended = true;
    this.emitSpinner();
    return () => {
      this.suspended = false;
      this.emitSpinner();
    };
  }

  /** Live output of a running shell command, batched so a chatty command cannot flood the client. */
  override showOutput(chunk: string): void {
    this.pendingOutput = (this.pendingOutput + chunk).slice(-OUTPUT_BUFFER_CHARS);
    if (this.outputTimer !== undefined) return;
    this.outputTimer = setTimeout(() => this.flushOutput(), OUTPUT_FLUSH_MS);
    this.outputTimer.unref?.();
  }

  private flushOutput(): void {
    if (this.outputTimer !== undefined) clearTimeout(this.outputTimer);
    this.outputTimer = undefined;
    if (this.pendingOutput.length === 0) return;
    this.send({ type: "output", chunk: stripAnsi(this.pendingOutput) });
    this.pendingOutput = "";
  }
}

interface Waiting {
  id: number;
  kind: PromptKind;
  opts: QuestionOptions;
  resolve: (value: string | null) => void;
}

/** PromptReader answered by client messages. */
export class BridgeReader implements PromptReader {
  onEscape: (() => void) | null = null;
  onInterrupt: (() => void) | null = null;
  completer: Completer | null = null;
  onCycleMode: (() => void) | null = null;
  onImmediateCommand: ((name: string, arg: string, line: string) => boolean) | null = null;
  readonly canPick = true;
  /** A person with a screen is on the other end, so browser sign-in is possible without a TTY. */
  readonly graphical = true;

  private readonly history: InputHistory;
  private readonly queue: string[] = [];
  private main: Waiting | null = null;
  private modal: Waiting | null = null;
  private busy = false;
  private picking: { id: number; size: number; resolve: (index: number | null) => void } | null = null;
  private nextId = 0;
  private closed = false;

  constructor(
    private readonly emit: Emit,
    private readonly ui: BridgeUi,
    history: readonly string[] = [],
    private readonly onClose: () => void = () => {},
    private readonly onIdle: () => void = () => {},
  ) {
    this.history = new InputHistory(history);
  }

  question(prompt: string, opts: QuestionOptions = {}): Promise<string | null> {
    const kind = opts.kind ?? "main";
    if (this.closed) return Promise.resolve(null);
    const isMain = kind === "main" || kind === "continuation";
    if (isMain) {
      const queued = this.queue.shift();
      if (queued !== undefined) {
        this.busy = true;
        this.emit({ type: "queued", count: this.queue.length });
        this.emit({ type: "busy" });
        return Promise.resolve(queued);
      }
      if (this.main !== null) {
        return Promise.reject(new Error("BridgeReader.question() called while another question is pending"));
      }
    } else if (this.main !== null || this.modal !== null) {
      return Promise.reject(new Error("BridgeReader.question() called while another question is pending"));
    }
    return new Promise((resolve) => {
      const waiting: Waiting = { id: ++this.nextId, kind, opts, resolve };
      if (isMain) {
        this.main = waiting;
        this.busy = false;
        this.emit({ type: "idle", continuation: kind === "continuation" });
        this.onIdle();
        return;
      }
      this.modal = waiting;
      this.emit({
        type: "question",
        id: waiting.id,
        kind,
        prompt: stripAnsi(prompt).trim(),
        mask: opts.mask === true,
        cancellable: opts.escape === "cancel",
        context: this.ui.takeRequest(),
      });
    });
  }

  /** Ask the desktop client to sign in in its embedded window (falls back to a prompt). */
  signIn(url: string): Promise<string | null> {
    if (this.closed) return Promise.resolve(null);
    this.ui.requestLogin(url);
    return this.question("Sign in to claude.ai", { mask: true, kind: "secret", escape: "cancel" });
  }

  /** A message typed in the composer: answers the prompt, or queues behind the running task. */
  submit(text: string, silent = false, attachments: readonly string[] = []): void {
    if (this.closed || text.trim().length === 0) return;
    // Commands sent by the client's buttons are not echoed or remembered.
    if (!silent) {
      this.history.push(text);
      this.emit({ type: "user", text, ...(attachments.length > 0 ? { attachments: [...attachments] } : {}) });
    }
    if (this.busy && this.main === null && this.onImmediateCommand !== null) {
      const parsed = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
      if (
        parsed !== null &&
        this.onImmediateCommand((parsed[1] ?? "").toLowerCase(), (parsed[2] ?? "").trim(), text)
      ) {
        return;
      }
    }
    const main = this.main;
    if (main !== null) {
      this.main = null;
      this.busy = true;
      this.emit({ type: "busy" });
      main.resolve(text);
      return;
    }
    this.queue.push(text);
    this.emit({ type: "queued", count: this.queue.length });
  }

  answer(id: number, value: string | null): void {
    const modal = this.modal;
    if (modal === null || modal.id !== id) return;
    this.modal = null;
    this.emit({ type: "questionClosed", id });
    modal.resolve(value);
  }

  picked(id: number, index: number | null): void {
    const picking = this.picking;
    if (picking === null || picking.id !== id) return;
    this.picking = null;
    this.emit({ type: "pickClosed", id });
    const valid = index !== null && Number.isInteger(index) && index >= 0 && index < picking.size;
    picking.resolve(valid ? index : null);
  }

  pick(title: string, items: readonly string[], selected = 0): Promise<number | null> {
    if (this.closed || this.picking !== null || items.length === 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = ++this.nextId;
      this.picking = { id, size: items.length, resolve };
      this.emit({ type: "pick", id, title, items: [...items], selected });
    });
  }

  interrupt(): void {
    this.onEscape?.();
  }

  cancelPending(): void {
    const modal = this.modal;
    if (modal !== null) {
      this.modal = null;
      this.emit({ type: "questionClosed", id: modal.id });
      modal.resolve(null);
      return;
    }
    const main = this.main;
    this.main = null;
    main?.resolve(null);
  }

  takeQueued(accept: (line: string) => boolean): string[] {
    const taken: string[] = [];
    while (this.queue.length > 0 && accept(this.queue[0] as string)) taken.push(this.queue.shift() as string);
    if (taken.length > 0) this.emit({ type: "queued", count: this.queue.length });
    return taken;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.busy = false;
    this.queue.length = 0;
    if (this.picking !== null) this.picked(this.picking.id, null);
    this.cancelPending();
    this.onClose();
  }

  getHistory(): string[] {
    return this.history.all();
  }
}

export interface Bridge {
  readonly ui: BridgeUi;
  readonly reader: BridgeReader;
  /** False while the client window is in the background (used to decide whether to notify). */
  readonly focused: boolean;
  /**
   * Publish the session's queries. `catalog` (models, accounts, sessions,
   * commands) is sent to the client every time the prompt becomes free.
   */
  serve(host: BridgeHost): void;
  /** Send the lists now, for changes a client should see before the prompt is free. */
  publishCatalog(): void;
}

export interface BridgeOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  history?: readonly string[];
  verbose?: boolean;
  version?: string;
}

export function openBridge(options: BridgeOptions = {}): Bridge {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const write = (event: BridgeEvent): void => {
    output.write(JSON.stringify(event) + "\n");
  };
  // Reply text arrives in tiny pieces; send it in batches. Anything else flushes
  // first, so the client sees events in the order they happened.
  let prose = "";
  let proseTimer: ReturnType<typeof setTimeout> | undefined;
  const flushProse = (): void => {
    if (proseTimer !== undefined) clearTimeout(proseTimer);
    proseTimer = undefined;
    if (prose.length > 0) write({ type: "delta", text: prose });
    prose = "";
  };
  const emit: Emit = (event) => {
    if (event.type === "delta") {
      prose += String(event.text);
      proseTimer ??= setTimeout(flushProse, DELTA_FLUSH_MS);
      return;
    }
    flushProse();
    write(event);
  };
  const lines = createInterface({ input, crlfDelay: Infinity });
  let host: BridgeHost = {};
  let focused = true;

  const ui = new BridgeUi(emit, options.verbose === undefined ? {} : { verbose: options.verbose });
  let publishing = false;
  let publishQueued = false;
  let publishSeq = 0;
  const publishCatalog = async (): Promise<void> => {
    // Coalesce bursts of catalog refreshes and never emit an older snapshot
    // after a newer refresh was requested (for example right after /model).
    const seq = ++publishSeq;
    if (publishing) {
      publishQueued = true;
      return;
    }
    publishing = true;
    try {
      for (;;) {
        publishQueued = false;
        const requestSeq = publishSeq;
        const catalog = await host.catalog?.({});
        if (catalog !== undefined) {
          if (requestSeq !== publishSeq) {
            publishQueued = true;
          } else {
            emit({ ...(catalog as Record<string, unknown>), type: "catalog" });
          }
        }
        if (!publishQueued) break;
      }
    } catch (err) {
      ui.printWarning("Could not refresh the lists: " + (err instanceof Error ? err.message : String(err)));
    } finally {
      publishing = false;
    }
  };
  const reader: BridgeReader = new BridgeReader(
    emit,
    ui,
    options.history ?? [],
    () => {
      emit({ type: "closed" });
      lines.close();
      input.pause();
    },
    () => void publishCatalog(),
  );

  const request = async (id: number, method: string, params: Record<string, unknown>): Promise<void> => {
    try {
      const handler = Object.hasOwn(host, method) ? host[method] : undefined;
      if (handler === undefined) throw new Error("Unknown or not yet available method: " + method);
      emit({ type: "response", id, result: (await handler(params)) ?? null });
    } catch (err) {
      emit({ type: "response", id, error: err instanceof Error ? err.message : String(err) });
    }
  };

  lines.on("line", (line) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg === null || typeof msg !== "object") return;
    const id = typeof msg.id === "number" ? msg.id : -1;
    switch (msg.type) {
      case "submit": {
        if (typeof msg.text === "string") {
          const attachments = Array.isArray(msg.attachments)
            ? msg.attachments.filter((value): value is string => typeof value === "string" && value.length > 0)
            : [];
          reader.submit(msg.text, msg.silent === true, attachments);
        }
        break;
      }
      case "answer":
        reader.answer(id, typeof msg.value === "string" ? msg.value : null);
        break;
      case "picked":
        reader.picked(id, typeof msg.index === "number" ? msg.index : null);
        break;
      case "interrupt":
        reader.interrupt();
        break;
      case "cycleMode":
        reader.onCycleMode?.();
        break;
      case "stop":
        // Explicit stop from a client: end the worker (closing stdin alone detaches).
        reader.close();
        break;
      case "focus":
        focused = msg.focused !== false;
        break;
      case "complete":
        emit({ type: "completion", id, result: reader.completer?.(String(msg.line ?? ""), typeof msg.cursor === "number" ? msg.cursor : undefined) ?? null });
        break;
      case "request":
        void request(id, String(msg.method), (msg.params ?? {}) as Record<string, unknown>);
        break;
    }
  });
  // The client went away: stop the running turn, then end the session.
  lines.on("close", () => {
    reader.interrupt();
    reader.close();
  });

  emit({ type: "hello", protocol: BRIDGE_PROTOCOL, version: options.version ?? "", history: [...(options.history ?? [])] });

  return {
    ui,
    reader,
    get focused() {
      return focused;
    },
    serve(next) {
      host = next;
      emit({ type: "ready" });
    },
    publishCatalog: () => void publishCatalog(),
  };
}
