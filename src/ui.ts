import type { WriteRequest } from "./approval.js";
import type { HistoryItem } from "./sessions.js";
import { MarkdownStream, renderMarkdown } from "./markdown.js";
import { stripAnsi } from "./tui-core.js";
import { createColors } from "picocolors";
import { formatDuration } from "./format.js";
import type { TurnSummary } from "./agent.js";
import type { WebUsage } from "./claude-web.js";
import type { ExecResult } from "./sandbox.js";
import type { ToolTrace } from "./trace.js";

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const SPINNER_INTERVAL_MS = 90;
/** Scripts, tool lines and results shown again when a session is resumed (newest first to be kept). */
const MAX_REPLAYED_DETAILS = 30;
const EXEC_PREVIEW_LINES = 20;
const ERROR_PREVIEW_LINES = 8;
const RESULT_PREVIEW_CHARS = 110;

export interface UiOptions {
  /** Assistant answers only (kept clean for piping). Default: process.stdout. */
  out?: NodeJS.WritableStream;
  /** Status UI: banner, spinner, exec traces, approvals, info, warnings, errors, summaries. Default: process.stderr. */
  err?: NodeJS.WritableStream;
  /** Force colors on/off. Default: auto-detect from the error stream. */
  color?: boolean;
  /** Print the exec source and the full output each exec sends back to the model. */
  verbose?: boolean;
  /** Hide banner, exec previews, tool traces, logs, summaries and info. Warnings/errors and prompts still show. */
  quiet?: boolean;
  /** Override TTY detection (the TUI renders through OpenTUI, so it passes true). */
  tty?: boolean;
}

/** Header facts the TUI shows; the line-based Ui ignores them. */
export interface UiChrome {
  model?: string;
  mode?: string;
  effort?: string;
  thinking?: boolean;
  contextPercent?: number;
  workspaceRoot?: string;
  account?: string;
  autoApprove?: boolean;
  customEndpoint?: boolean;
}

export interface SpinnerOptions {
  /** Extra text evaluated on every frame (e.g. a countdown). */
  detail?: () => string;
  /** Hint shown after `hintDelaySeconds` (default "Esc to interrupt"). */
  hint?: string;
  /** Seconds of elapsed time before the hint appears. Default 3. */
  hintDelaySeconds?: number;
  /** Include the elapsed-seconds counter. Default true. */
  showElapsed?: boolean;
}

function detectColor(stream: NodeJS.WritableStream): boolean {
  const env = process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== "" && env.FORCE_COLOR !== "0") return true;
  return Boolean((stream as NodeJS.WritableStream & { isTTY?: boolean }).isTTY);
}

/** "claude_free" → "free", "claude_max_5x" → "max 5x". */
export function formatPlanLabel(plan: string): string {
  switch (plan) {
    case "claude_free":
      return "free";
    case "claude_pro":
      return "pro";
    case "claude_max_5x":
      return "max 5x";
    case "claude_max_20x":
      return "max 20x";
    default: {
      const stripped = plan.replace(/^claude_/, "").replace(/_/g, " ").trim();
      return stripped.length > 0 ? stripped : "unknown";
    }
  }
}

function formatResetTime(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "?";
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/** One-line, length-limited preview of what an exec returned to the model. */
export function resultPreview(result: ExecResult, maxChars = RESULT_PREVIEW_CHARS): string {
  if (result.isError || !result.hasOutput) return "";
  const oneLine = result.output.replace(/\s+/g, " ").trim();
  if (oneLine.length === 0) return "";
  return oneLine.length > maxChars ? `${oneLine.slice(0, maxChars - 1).trimEnd()}…` : oneLine;
}

export interface BannerInfo {
  model: string;
  workspaceRoot: string;
  autoApprove: boolean;
  email?: string;
  plan?: string;
  orgName?: string;
  /** True when talking to something other than https://claude.ai (tests/proxies). */
  customEndpoint?: boolean;
}

/** Saved text goes back to the terminal: drop escape sequences and other control characters. */
function safeText(text: string): string {
  return stripAnsi(text.replace(/\r\n/g, "\n")).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export class Ui {
  /** Assistant text stream. */
  readonly out: NodeJS.WritableStream;
  /** Status / diagnostics stream. */
  readonly err: NodeJS.WritableStream;
  readonly c: ReturnType<typeof createColors>;
  readonly tty: boolean;
  verbose: boolean;
  quiet: boolean;
  /** How many tool-detail items a resumed session shows again; older ones are only counted. */
  protected maxReplayedDetails = MAX_REPLAYED_DETAILS;

  private spinnerTimer: ReturnType<typeof setInterval> | undefined;
  private spinnerFrame = 0;
  private spinnerStartedAt = 0;
  private spinnerText = "";
  private spinnerOpts: SpinnerOptions = {};
  private spinnerActive = false;
  /** True while a user prompt is on screen and the spinner must not redraw. */
  private spinnerSuspended = false;
  /** Bumped whenever the spinner is stopped or suspended, invalidating older resume callbacks. */
  private spinnerEpoch = 0;
  private outAtLineStart = true;
  private markdown: MarkdownStream | null = null;
  private errAtLineStart = true;

  constructor(opts: UiOptions = {}) {
    this.out = opts.out ?? process.stdout;
    this.err = opts.err ?? process.stderr;
    this.tty = opts.tty ?? Boolean((this.err as NodeJS.WritableStream & { isTTY?: boolean }).isTTY);
    // Explicit --no-color wins; otherwise NO_COLOR / FORCE_COLOR / TTY decide.
    this.c = createColors(opts.color ?? detectColor(this.err));
    this.verbose = opts.verbose ?? false;
    this.quiet = opts.quiet ?? false;
  }

  /** Update the TUI header; the line-based UI has no persistent header, so this is a no-op. */
  updateChrome(_patch: Partial<UiChrome>): void {}

  // ---- streams and lines ---------------------------------------------------

  /** Write streamed assistant text verbatim to the answer stream. */
  writeText(delta: string): void {
    if (delta.length === 0) return;
    // Formatting is for a terminal only: piped answers stay exactly as Claude wrote them.
    if (this.styleAnswers) {
      this.markdown ??= new MarkdownStream(this.c, (this.out as { columns?: number }).columns);
      this.emit(this.markdown.push(delta));
    } else {
      this.emit(delta);
    }
  }

  private get styleAnswers(): boolean {
    return this.c.isColorSupported && Boolean((this.out as { isTTY?: boolean }).isTTY);
  }

  private emit(text: string): void {
    if (text.length === 0) return;
    this.stopSpinner();
    this.out.write(text);
    this.outAtLineStart = text.endsWith("\n");
  }

  /** Print text the Markdown renderer is still holding, before anything else is written. */
  private flushMarkdown(): void {
    const rest = this.markdown?.flush();
    this.markdown = null;
    if (rest) this.emit(rest);
  }

  /** An earlier reply, shown again when a session is resumed. */
  printReply(text: string): void {
    this.status(this.c.isColorSupported ? renderMarkdown(text, this.c, (this.err as { columns?: number }).columns) : text);
  }

  /** Make sure the answer stream ends on a fresh line. */
  ensureNewline(): void {
    this.flushMarkdown();
    if (!this.outAtLineStart) {
      this.out.write("\n");
      this.outAtLineStart = true;
    }
  }

  /**
   * Write one (or more) status lines to stderr. When both streams share a
   * terminal, first finish any partial answer line so the output stays in
   * order; an active spinner is paused, the lines written, and the spinner
   * re-rendered underneath.
   */
  protected status(text = ""): void {
    this.flushMarkdown();
    const spinnerWasActive = this.spinnerActive && !this.spinnerSuspended;
    if (spinnerWasActive) {
      if (this.spinnerTimer !== undefined) clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
      this.err.write("\r\x1b[2K");
    }
    if (this.tty && !this.outAtLineStart) {
      this.out.write("\n");
      this.outAtLineStart = true;
    }
    if (!this.errAtLineStart) {
      this.err.write("\n");
      this.errAtLineStart = true;
    }
    this.err.write(`${text}\n`);
    this.errAtLineStart = true;
    if (spinnerWasActive) {
      this.renderSpinner();
      this.startSpinnerTimer();
    }
  }

  // ---- spinner -------------------------------------------------------------

  /** What the user has typed while a task runs, shown on the spinner line (which would otherwise erase it). */
  typedAhead: (() => string) | null = null;
  private outputTail = "";

  /** Feed output of a running shell command; its latest line shows next to the spinner. */
  showOutput(chunk: string): void {
    this.outputTail = (this.outputTail + chunk).slice(-2_000);
  }

  /** The text shown after the spinner's status: what is being typed, else the latest output line. */
  protected livePreview(max: number): string {
    const typed = this.typedAhead?.() ?? "";
    if (typed.length > 0) return "› " + (typed.length > max ? "…" + typed.slice(-max) : typed);
    const lines = this.outputTail.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "").split(/[\r\n]+/);
    let last = "";
    for (let i = lines.length - 1; i >= 0 && last.length === 0; i--) {
      last = (lines[i] as string).replace(/[\x00-\x1f\x7f]+/g, " ").trim();
    }
    return last.length > max ? last.slice(0, max - 1) + "…" : last;
  }

  protected clearLivePreview(): void {
    this.outputTail = "";
  }

  /**
   * Begin (or update the label of) a one-line spinner on stderr. Calling it
   * while a spinner is already running changes the phase text without losing
   * the elapsed time. No-op when stderr is not a TTY (or in quiet mode).
   */
  startSpinner(text: string, opts: SpinnerOptions = {}): void {
    this.spinnerText = text;
    this.spinnerOpts = opts;
    if (!this.tty || this.quiet) return;
    if (this.spinnerActive) {
      if (!this.spinnerSuspended) this.renderSpinner();
      return;
    }
    this.spinnerActive = true;
    this.spinnerFrame = 0;
    this.spinnerStartedAt = Date.now();
    if (this.spinnerSuspended) return;
    this.renderSpinner();
    this.startSpinnerTimer();
  }

  stopSpinner(): void {
    this.clearLivePreview();
    if (!this.spinnerActive) return;
    const wasVisible = this.spinnerTimer !== undefined;
    this.spinnerActive = false;
    this.spinnerSuspended = false;
    this.spinnerEpoch++;
    if (this.spinnerTimer !== undefined) clearInterval(this.spinnerTimer);
    this.spinnerTimer = undefined;
    if (wasVisible) {
      this.err.write("\r\x1b[2K");
      this.errAtLineStart = true;
    }
  }

  /**
   * Temporarily hide the spinner while a prompt waits for the user (e.g. a
   * shell approval), so its redraws cannot overwrite the question. Call the
   * returned function once the prompt is done to bring the spinner back.
   */
  suspendSpinner(): () => void {
    if (this.spinnerSuspended) return () => {};
    this.spinnerSuspended = true;
    const epoch = ++this.spinnerEpoch;
    const wasVisible = this.spinnerTimer !== undefined;
    if (this.spinnerTimer !== undefined) clearInterval(this.spinnerTimer);
    this.spinnerTimer = undefined;
    if (wasVisible) {
      this.err.write("\r\x1b[2K");
      this.errAtLineStart = true;
    }
    return () => {
      if (this.spinnerEpoch !== epoch) return;
      this.spinnerSuspended = false;
      if (!this.spinnerActive || !this.tty || this.quiet) return;
      this.renderSpinner();
      this.startSpinnerTimer();
    };
  }

  private startSpinnerTimer(): void {
    this.spinnerTimer = setInterval(() => this.renderSpinner(), SPINNER_INTERVAL_MS);
    this.spinnerTimer.unref?.();
  }

  private renderSpinner(): void {
    if (!this.spinnerActive || this.spinnerSuspended) return;
    const frame = SPINNER_FRAMES[this.spinnerFrame++ % SPINNER_FRAMES.length] ?? "-";
    const elapsedSec = Math.floor((Date.now() - this.spinnerStartedAt) / 1000);
    const parts: string[] = [this.spinnerText];
    const detail = this.spinnerOpts.detail?.();
    if (detail !== undefined && detail.length > 0) parts.push(detail);
    if (elapsedSec >= 1 && this.spinnerOpts.showElapsed !== false) parts.push(`${elapsedSec}s`);
    const hintDelay = this.spinnerOpts.hintDelaySeconds ?? 3;
    if (elapsedSec >= hintDelay) parts.push(this.spinnerOpts.hint ?? "Esc to interrupt");
    let line = `${frame} ${parts.join(" · ")}`;
    // Kept to one terminal row: a wrapped spinner line could not be erased.
    const room = ((this.err as NodeJS.WriteStream).columns ?? 80) - line.length - 5;
    const preview = room > 8 ? this.livePreview(room) : "";
    if (preview.length > 0) line += " · " + preview;
    this.err.write(`\r\x1b[2K${this.c.dim(line)}`);
    this.errAtLineStart = true;
  }

  // ---- banner / login / help ----------------------------------------------

  printBanner(info: BannerInfo): void {
    if (this.quiet) return;
    const { c } = this;
    const endpoint = info.customEndpoint ? " (custom endpoint)" : "";
    this.status();
    this.status(`  ${c.bold(c.cyan("freecode"))} ${c.dim("·")} ${c.bold(info.model)} ${c.dim(`· claude.ai${endpoint}`)}`);
    const accountParts: string[] = [];
    if (info.email !== undefined && info.email.length > 0) accountParts.push(info.email);
    if (info.plan !== undefined && info.plan.length > 0) accountParts.push(`${formatPlanLabel(info.plan)} plan`);
    if (info.orgName !== undefined && info.orgName.length > 0) accountParts.push(info.orgName);
    if (accountParts.length > 0) this.status(`  ${c.dim("account")} ${accountParts.join(" · ")}`);
    this.status(`  ${c.dim("workspace")} ${info.workspaceRoot}`);
    this.status(
      `  ${c.dim("shell")} ${info.autoApprove ? c.yellow("auto-approved (--yes)") : "asks before running"} ${c.dim("·")} ${c.dim("/help for commands · Esc / Ctrl+C to interrupt")}`,
    );
    this.status();
  }

  printLoginIntro(): void {
    const { c } = this;
    this.status();
    this.status(`  ${c.bold("Sign in with claude.ai")} ${c.dim("(a free account works — no API key needed)")}`);
    this.status(`  ${c.bold("Press Enter")} to sign in through a browser window, or paste your sessionKey:`);
    this.status(`  ${c.dim("1.")} Open ${c.cyan("https://claude.ai")} in your browser and sign in.`);
    this.status(
      `  ${c.dim("2.")} Open DevTools (F12) → Application → Storage → Cookies → ${c.cyan("https://claude.ai")}`,
    );
    this.status(`  ${c.dim("3.")} Copy the value of the ${c.bold("sessionKey")} cookie (starts with sk-ant-sid01-…).`);
    this.status(`  ${c.dim("Pasted text is hidden; it is only sent to claude.ai to verify it.")}`);
    this.status();
  }

  promptForSessionKey(): string {
    return `  ${this.c.bold("sessionKey")} › `;
  }

  printHelp(): void {
    const { c } = this;
    this.status();
    this.status(c.dim("  Commands"));
    this.status(`    ${c.bold("/help")}       show this help`);
    this.status(`    ${c.bold("/new")}        start a new claude.ai conversation (carries over a short summary; clears store())`);
    this.status(`    ${c.bold("/continue")}   send unsent exec results (or ask Claude to keep going)`);
    this.status(`    ${c.bold("/sessions")}   list earlier sessions in this workspace`);
    this.status(`    ${c.bold("/resume")} ${c.dim("<n|id>")} continue an earlier session (reattaches to its claude.ai conversation)`);
    this.status(`    ${c.bold("/models")} ${c.dim("[n|id]")} list the models on your plan or switch to one (/model works too)`);
    this.status(`    ${c.bold("/mode")} ${c.dim("[name]")}   permission mode: plan (read-only) · ask · edit (default) · auto`);
    this.status(`    ${c.bold("/thinking")} ${c.dim("[on|off]")} extended thinking (experimental)`);
    this.status(`    ${c.bold("/effort")} ${c.dim("[low|medium|high]")} how much effort Claude should put in`);
    this.status(`    ${c.bold("/reload")}     re-read AGENTS.md / CLAUDE.md and custom commands; tell Claude if instructions changed`);
    this.status(`    ${c.bold("/skills")}     list skills (SKILL.md folders); /<name> runs one`);
    this.status(`    ${c.bold("/commands")}   list custom slash commands from .codemode/commands and ~/.codemode/commands`);
    this.status(`    ${c.bold("/attach")} ${c.dim("<path>")} attach a file to your next message (text inline; images/PDFs uploaded)`);
    this.status(`    ${c.bold("/attachments")} ${c.dim("[clear]")} list or clear files queued for your next message`);
    this.status(`    ${c.bold("/compact")}    summarise this conversation and continue in a fresh one (frees context)`);
    this.status(`    ${c.bold("/context")}    show the estimated context size and when it auto-compacts`);
    this.status(`    ${c.bold("/rules")} ${c.dim("[reload]")} show the allow/ask/deny permission rules (re-read them with reload)`);
    this.status(`    ${c.bold("/rewind")}     go back to before an earlier message, optionally restoring the files too`);
    this.status(`    ${c.bold("/undo")}       restore the workspace to the state before the last change`);
    this.status(`    ${c.bold("/redo")}       re-apply a change that was undone`);
    this.status(`    ${c.bold("/model")} ${c.dim("[id]")} switch the claude.ai model (no id lists the models on your plan)`);
    this.status(`    ${c.bold("/diff")}       show workspace changes (git diff --stat) and how to undo them`);
    this.status(`    ${c.bold("/usage")}      show the claude.ai usage snapshot from the last reply`);
    this.status(`    ${c.bold("/account")}    list / login <name> (browser) / add <name> (paste key) / use <name> / next / remove <name>: switch claude.ai accounts and carry the thread over`);
    this.status(`    ${c.bold("/logout")}     delete the saved session and accounts from this machine (the current session keeps working)`);
    this.status(`    ${c.bold("/exit")}       quit (or Ctrl+D)`);
    this.status();
    this.status(`    ${c.bold("!cmd")}        run a shell command yourself (output goes to Claude with your next message; !!cmd keeps it private)`);
    this.status();
    this.status(c.dim("  Keys"));
    this.status(`    ${c.bold("Tab")}         complete a /command or @file  ·  ${c.bold("Shift+Tab")} switch mode (edit → plan → ask)`);
    this.status(
      `    ${c.bold("Enter")}          send · end a line with ${c.bold("\\")} to continue on the next line; pasted lines are sent together · @path attaches a file`,
    );
    this.status(`    ${c.bold("Esc / Ctrl+C")}  interrupt the turn or the running exec script (Ctrl+C clears a typed line first, then exits)`);
    this.status(`    ${c.bold("Up / Down")}    input history (saved to ~/.codemode/history)`);
    this.status(
      `    ${c.bold("y / n / a / s / q")}  shell approval: yes · no · always allow that command prefix · whole session · quit; "n <why>" tells Claude why not`,
    );
    this.status();
  }

  prompt(): string {
    return `${this.c.bold(this.c.cyan("›"))} `;
  }

  continuationPrompt(): string {
    return `${this.c.dim("  … ")}`;
  }

  // ---- exec rendering ------------------------------------------------------

  printExec(code: string): void {
    if (this.quiet) return;
    const { c } = this;
    this.status(`${c.cyan("⏺")} ${c.bold("exec")}`);
    if (!this.verbose) return;
    const lines = code.replace(/\r\n/g, "\n").split("\n");
    for (const sourceLine of lines.slice(0, EXEC_PREVIEW_LINES)) {
      this.status(`${c.dim("  │ ")}${sourceLine}`);
    }
    if (lines.length > EXEC_PREVIEW_LINES) {
      this.status(`${c.dim(`  │ … +${lines.length - EXEC_PREVIEW_LINES} more lines`)}`);
    }
  }

  /** One-line trace of a host tool call (`read src/x.ts`, `edit src/x.ts +3 −1`, …). */
  printToolTrace(trace: ToolTrace): void {
    if (this.quiet) return;
    const { c } = this;
    const body = trace.ok ? trace.text : c.red(`✗ ${trace.text}`);
    this.status(`${c.dim("  │ ")}${body}`);
    for (const raw of trace.diff ?? []) {
      const line = safeText(raw);
      const color = line.startsWith("+") ? c.green : line.startsWith("-") ? c.red : c.dim;
      this.status(`${c.dim("  │   ")}${color(line)}`);
    }
  }

  printExecResult(result: ExecResult): void {
    if (this.quiet) return;
    const { c } = this;
    if (result.aborted === true) {
      this.status(`${c.dim("  └")} ${c.yellow("⏹ interrupted")} ${c.dim(`· ${formatDuration(result.durationMs)}`)}`);
      return;
    }
    if (result.isError) {
      const message = result.error ?? "exec failed";
      const lines = message.replace(/\r\n/g, "\n").split("\n").slice(0, ERROR_PREVIEW_LINES);
      this.status(
        `${c.dim("  └")} ${c.red(`✗ ${lines[0] ?? "exec failed"}`)} ${c.dim(`· ${formatDuration(result.durationMs)}`)}`,
      );
      for (const extra of lines.slice(1)) this.status(`${c.dim("    ")}${c.red(extra)}`);
    } else if (this.verbose) {
      this.status(`${c.dim("  └")} ${c.dim(`✓ ${formatDuration(result.durationMs)}`)}`);
    } else {
      const preview = resultPreview(result);
      const suffix = preview.length > 0 ? ` ${c.dim("·")} ${c.dim(preview)}` : "";
      this.status(`${c.dim("  └")} ${c.dim(`✓ ${formatDuration(result.durationMs)}`)}${suffix}`);
    }
    if (this.verbose) {
      const text = result.isError ? result.output : result.hasOutput ? result.output : "";
      if (text.trim().length > 0) {
        for (const sourceLine of text.replace(/\r\n/g, "\n").split("\n").slice(0, EXEC_PREVIEW_LINES)) {
          this.status(`${c.dim("    → ")}${c.dim(sourceLine)}`);
        }
      }
    }
  }

  /** A message the user sent earlier, shown again when a session is resumed. */
  printUserEcho(text: string): void {
    this.status(`${this.c.cyan("›")} ${text}`);
  }

  /** Replay a resumed session on screen (stderr, so piped answers stay clean). */
  printHistory(items: readonly HistoryItem[], maxMessages = 30): void {
    if (this.quiet || items.length === 0) return;
    const starts = items.flatMap((item, i) => (item.kind === "user" ? [i] : []));
    const skipped = Math.max(0, starts.length - maxMessages);
    const from = skipped > 0 ? (starts[skipped] as number) : 0;
    this.status();
    if (skipped > 0) this.status(this.c.dim(`… ${skipped} earlier message${skipped === 1 ? "" : "s"} not shown`));
    // Tool detail is by far the bulkiest part, and the TUI keeps a limited number of
    // entries: replay it only for the newest steps so earlier messages stay on screen.
    const shown = items.slice(from);
    const isDetail = (item: HistoryItem) => item.kind === "exec" || item.kind === "tool" || item.kind === "result";
    const details = shown.flatMap((item, i) => (isDetail(item) ? [i] : []));
    const hidden = Math.max(0, details.length - this.maxReplayedDetails);
    const detailFrom = hidden > 0 ? (details[hidden] as number) : 0;
    if (hidden > 0) this.status(this.c.dim(`… tool output of ${hidden} earlier step${hidden === 1 ? "" : "s"} not shown`));
    for (const [i, item] of shown.entries()) {
      if (i < detailFrom && isDetail(item)) continue;
      switch (item.kind) {
        case "user":
          this.status();
          this.printUserEcho(
            safeText(item.text).replace(/<attached_file path="([^"]*)">[\s\S]*?<\/attached_file>/g, "@$1"),
          );
          break;
        case "assistant":
          this.printReply(safeText(item.text));
          break;
        case "exec":
          this.printExec(safeText(item.code));
          break;
        case "tool":
          this.printToolTrace({ ok: item.ok, text: safeText(item.text), ...(item.diff ? { diff: item.diff } : {}) });
          break;
        case "result": {
          const output = safeText(item.output);
          this.printExecResult({
            output: item.ok ? output : "",
            hasOutput: output.trim().length > 0,
            isError: !item.ok,
            ...(item.ok ? {} : { error: output.trim() }),
            logs: [],
            durationMs: item.ms,
          });
          break;
        }
        case "break":
          this.status(this.c.dim(item.reason === "new" ? "── new conversation ──" : item.reason === "rewind" ? "── rewound ──" : "── conversation compacted ──"));
          break;
      }
    }
    this.status();
  }

  printLog(line: string): void {
    if (this.quiet) return;
    this.status(`${this.c.dim("  ·")} ${line}`);
  }

  printShellApprovalRequest(command: string, cwd?: string): void {
    const { c } = this;
    this.status();
    this.status(`  ${c.cyan("⏺")} ${c.bold("shell.run")}`);
    if (cwd !== undefined && cwd.length > 0) this.status(`  ${c.dim("cwd")} ${cwd}`);
    for (const sourceLine of command.replace(/\r\n/g, "\n").split("\n")) {
      this.status(`${c.dim("  │ ")}${c.yellow(sourceLine)}`);
    }
  }

  /** A file change waiting for approval (permission mode ask). */
  printWriteApprovalRequest(request: WriteRequest): void {
    this.printInfo("  " + request.tool + " " + request.path, { force: true });
    for (const line of request.preview) this.printInfo("    " + line, { force: true });
  }

  /** A question from `tools.ask.user`, with its numbered options if any. */
  printUserQuestion(question: string, options: readonly string[] = []): void {
    const { c } = this;
    this.status();
    this.status(`  ${c.cyan("⏺")} ${c.bold("ask.user")}`);
    for (const line of question.replace(/\r\n/g, "\n").split("\n")) {
      this.status(`  ${line}`);
    }
    options.forEach((option, index) => {
      this.status(`    ${c.dim(`${index + 1}.`)} ${option}`);
    });
  }

  /** Dim informational line. Hidden in quiet mode unless `force` is set (explicit command output). */
  printInfo(message: string, opts: { force?: boolean } = {}): void {
    if (this.quiet && opts.force !== true) return;
    this.status(this.c.dim(message));
  }

  /** `/skills`: grouped by where they live, one line each, cut to the terminal width. */
  printSkillList(skills: ReadonlyArray<{ name: string; description: string; project: boolean }>): void {
    const columns = Math.min((this.err as { columns?: number }).columns ?? 80, 100);
    const pad = Math.min(28, Math.max(...skills.map((s) => s.name.length + 1)));
    this.status();
    this.status(`  ${this.c.bold("Skills")} ${this.c.dim(`(${skills.length}) · /<name> runs one; Claude also loads them when a task matches`)}`);
    for (const [title, project] of [["This project", true], ["Global", false]] as const) {
      const group = skills.filter((s) => s.project === project).sort((a, b) => a.name.localeCompare(b.name));
      if (group.length === 0) continue;
      this.status();
      this.status(`  ${this.c.dim(`${title} (${group.length})`)}`);
      for (const skill of group) {
        const name = ("/" + skill.name).padEnd(pad);
        const room = Math.max(20, columns - name.length - 8);
        const text = skill.description.replace(/\s+/g, " ").trim();
        const short = text.length > room ? text.slice(0, room - 1).trimEnd() + "…" : text;
        this.status(`    ${this.c.cyan(name)}  ${this.c.dim(short)}`);
      }
    }
    this.status();
  }

  /** What was picked up at startup. */
  printLoaded(info: { project: string | null; skills: number; commands: readonly string[] }): void {
    if (info.project !== null) this.printInfo("Project instructions: " + info.project + ".");
    if (info.skills > 0) this.printInfo("Skills: " + info.skills + " available (/skills lists them).");
    if (info.commands.length > 0) {
      this.printInfo("Custom commands: " + info.commands.map((n) => "/" + n).join(" ") + " (/commands lists them).");
    }
  }

  printWarning(message: string): void {
    this.status(this.c.yellow(message));
  }

  printError(message: string): void {
    this.status(this.c.red(message));
  }

  /** A titled block of plain text (e.g. `/diff` output) on stderr. */
  printSection(title: string, body: string): void {
    const { c } = this;
    this.status();
    this.status(`  ${c.bold(title)}`);
    for (const line of body.replace(/\r\n/g, "\n").split("\n")) this.status(`    ${line}`);
    this.status();
  }

  printUsage(usage: WebUsage | null): void {
    const { c } = this;
    this.status();
    if (usage === null) {
      this.status(c.dim("  No usage data yet — claude.ai includes it with each reply."));
      this.status();
      return;
    }
    const status = usage.withinLimit ? c.green("within limit") : c.yellow("limit reached");
    const pct = typeof usage.percent === "number" ? ` · ${Math.round(usage.percent)}% used` : "";
    this.status(`  ${c.dim("claude.ai usage")} ${status}${pct}`);
    for (const w of usage.windows) {
      const parts: string[] = [w.label];
      if (typeof w.utilizationPercent === "number") parts.push(`${Math.round(w.utilizationPercent)}%`);
      if (w.status !== undefined) parts.push(w.status);
      if (w.resetsAtMs !== null) parts.push(`resets ${formatResetTime(w.resetsAtMs)}`);
      this.status(`    ${c.dim("·")} ${parts.join(" · ")}`);
    }
    this.status();
  }

  printTurnSummary(summary: TurnSummary, model: string): void {
    if (this.quiet || summary.requests === 0) return;
    const { c } = this;
    const parts: string[] = [model, `${summary.requests} req`];
    if (summary.execCalls > 0) parts.push(`${summary.execCalls} exec`);
    parts.push(formatDuration(summary.durationMs));
    const pct = summary.usage?.percent;
    if (typeof pct === "number") parts.push(`usage limit ${Math.round(pct)}%`);
    this.status(c.dim(`  ${parts.join(" · ")}`));
    this.status();
  }
}
