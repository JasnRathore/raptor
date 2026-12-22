/**
 * OpenTUI front end for the interactive session (`--tui`).
 *
 * Layout (full screen, alternate buffer):
 *   ┌ header ─────────────────────────────────────────────┐  model · mode · ctx
 *   │ account · workspace                                 │  (2 rows + rule)
 *   ├ transcript (scrollable, sticky bottom) ─────────────┤  assistant text,
 *   │ ...                                                 │  traces, command output
 *   ├ modal (only while a prompt needs an answer) ────────┤  approvals, ask.user,
 *   │ question / y/n prompt + input                       │  sign-in, confirm
 *   ├ footer ─────────────────────────────────────────────┤
 *   │ › composer (multi-line)                             │
 *   │ spinner / key hint                                  │
 *   └─────────────────────────────────────────────────────┘
 *
 * TuiUi extends the line-based Ui so every existing print* helper keeps
 * working: `status(text)` converts ANSI into OpenTUI styled chunks, and
 * `writeText(delta)` streams into the current assistant entry. TuiReader
 * implements PromptReader: main/continuation prompts use the composer (typed
 * input while a turn runs is queued FIFO), everything else opens the modal.
 */
import type { Completer } from "./completion.js";
import picocolors from "picocolors";
import { renderMarkdown } from "./markdown.js";
import {
  BoxRenderable,
  InputRenderable,
  RGBA,
  ScrollBoxRenderable,
  StyledText,
  TextRenderable,
  TextareaRenderable,
  createCliRenderer,
  type CliRenderer,
  type KeyEvent,
  type PasteEvent,
  type TextChunk,
} from "@opentui/core";
import type { PromptKind, PromptReader, QuestionOptions } from "./input.js";
import { pickerLines, pickerStep } from "./picker.js";
import { InputHistory, SPINNER_FRAMES, maskText, parseAnsi, stripAnsi, truncateText, type AnsiColor, type AnsiRun } from "./tui-core.js";
import { Ui, formatPlanLabel, type BannerInfo, type SpinnerOptions, type UiChrome, type UiOptions } from "./ui.js";

// Colors from OpenCode's default theme (MIT).
const THEME = {
  bg: "#0a0a0a",
  panel: "#141414",
  element: "#1e1e1e",
  border: "#484848",
  text: "#eeeeee",
  dim: "#808080",
  faint: "#606060",
  accent: "#fab283",
  secondary: "#5c9cf5",
  amber: "#f5a742",
  red: "#e06c75",
  green: "#7fd88f",
  yellow: "#e5c07b",
  magenta: "#9d7cd8",
  blue: "#5c9cf5",
  white: "#ffffff",
} as const;

const MODE_COLORS: Record<string, string> = { edit: THEME.secondary, plan: THEME.magenta, ask: THEME.yellow, auto: THEME.red };

const LOGO = [
  "                █                        █      ",
  "█▀▀▀  █▀▀█  █▀▀█  █▀▀█  █▀▄▀█  █▀▀█  █▀▀█  █▀▀█",
  "█     █  █  █  █  █▀▀▀  █ ▀ █  █  █  █  █  █▀▀▀",
  "▀▀▀▀  ▀▀▀▀  ▀▀▀▀  ▀▀▀▀  ▀   ▀  ▀▀▀▀  ▀▀▀▀  ▀▀▀▀",
];

const TOOL_ICONS: Record<string, string> = { read: "→", list: "→", edit: "←", write: "←", shell: "$", grep: "✱", glob: "✱", fetch: "%", ask: "?", agent: "│", skill: "→" };

const ANSI_HEX: Record<AnsiColor, string> = {
  black: "#5c6479",
  red: THEME.red,
  green: THEME.green,
  yellow: THEME.yellow,
  blue: THEME.blue,
  magenta: THEME.magenta,
  cyan: THEME.accent,
  white: "#c9d1e6",
  gray: THEME.faint,
  brightRed: "#ff9aa6",
  brightGreen: "#b2eab5",
  brightYellow: "#ffd59a",
  brightBlue: "#a9c3ff",
  brightMagenta: "#dcc2ff",
  brightCyan: "#a6d9ff",
  brightWhite: THEME.white,
};

const ATTR_BOLD = 1;
const ATTR_DIM = 2;
const ATTR_ITALIC = 4;
const ATTR_UNDERLINE = 8;
const ATTR_INVERSE = 32;
const ATTR_STRIKETHROUGH = 128;

const DEFAULT_IDLE_HINT = "Enter send · Tab complete · Shift+Tab mode · Ctrl+O details · Ctrl+P commands";

/** The command palette (Ctrl+P); `key` is the letter that follows Ctrl+X. */
const PALETTE: ReadonlyArray<{ label: string; command: string; key?: string }> = [
  { label: "Switch model", command: "/model", key: "m" },
  { label: "Switch session", command: "/resume", key: "l" },
  { label: "New session", command: "/new", key: "n" },
  { label: "Undo file changes", command: "/undo", key: "u" },
  { label: "Redo file changes", command: "/redo", key: "r" },
  { label: "Compact conversation", command: "/compact", key: "c" },
  { label: "Rewind conversation", command: "/rewind" },
  { label: "Switch account", command: "/account" },
  { label: "Skills", command: "/skills" },
  { label: "Help", command: "/help" },
  { label: "Exit", command: "/exit", key: "q" },
];
const MAX_TRANSCRIPT_ENTRIES = 500;
const MAX_COMPOSER_ROWS = 6;
const SCROLLBACK_LIMIT = 200_000;

const MARKDOWN_COLORS = picocolors.createColors(true);

const rgbaCache = new Map<string, RGBA>();
function rgba(hex: string): RGBA {
  let color = rgbaCache.get(hex);
  if (color === undefined) {
    color = RGBA.fromHex(hex);
    rgbaCache.set(hex, color);
  }
  return color;
}

function chunk(text: string, style: { fg?: string; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean; strikethrough?: boolean } = {}): TextChunk {
  const out: TextChunk = { __isChunk: true, text };
  if (style.fg !== undefined) out.fg = rgba(style.fg);
  let attributes = 0;
  if (style.bold === true) attributes |= ATTR_BOLD;
  if (style.dim === true) attributes |= ATTR_DIM;
  if (style.italic === true) attributes |= ATTR_ITALIC;
  if (style.underline === true) attributes |= ATTR_UNDERLINE;
  if (style.strikethrough === true) attributes |= ATTR_STRIKETHROUGH;
  if (attributes !== 0) out.attributes = attributes;
  return out;
}

function styled(chunks: TextChunk[]): StyledText {
  return new StyledText(chunks);
}

/** Convert ANSI runs (from the base Ui) into OpenTUI styled chunks. */
function runsToStyledText(runs: readonly AnsiRun[]): StyledText {
  const chunks: TextChunk[] = [];
  for (const run of runs) {
    if (run.text.length === 0) continue;
    const out: TextChunk = { __isChunk: true, text: run.text };
    if (run.fg !== undefined) out.fg = rgba(ANSI_HEX[run.fg]);
    let attributes = 0;
    if (run.bold === true) attributes |= ATTR_BOLD;
    if (run.dim === true) attributes |= ATTR_DIM;
    if (run.italic === true) attributes |= ATTR_ITALIC;
    if (run.underline === true) attributes |= ATTR_UNDERLINE;
    if (run.inverse === true) attributes |= ATTR_INVERSE;
    if (run.strikethrough === true) attributes |= ATTR_STRIKETHROUGH;
    if (attributes !== 0) out.attributes = attributes;
    chunks.push(out);
  }
  return new StyledText(chunks);
}

/** One exec script with its tool calls and output, shown as a single line until expanded. */
interface ToolGroup {
  entry: TextRenderable;
  lines: string[];
  calls: number;
  failed: number;
  last: string;
  outcome: string;
  open: boolean;
}

/** The scrollable transcript: styled status lines plus one live assistant entry. */
export class Transcript {
  private readonly entries: Array<TextRenderable | BoxRenderable> = [];
  private home: TextRenderable | null = null;
  private streamEntry: TextRenderable | null = null;
  private streamText = "";
  private scrollback = "";
  private group: ToolGroup | null = null;
  private readonly groups: ToolGroup[] = [];
  /** Whether tool blocks are expanded (Ctrl+O, or --verbose). */
  toolsExpanded = false;

  constructor(
    private readonly renderer: CliRenderer,
    private readonly box: ScrollBoxRenderable,
    private readonly maxEntries: number = MAX_TRANSCRIPT_ENTRIES,
  ) {}

  private appendScrollback(text: string): void {
    this.scrollback += text;
    if (this.scrollback.length > SCROLLBACK_LIMIT) {
      this.scrollback = this.scrollback.slice(this.scrollback.length - Math.floor(SCROLLBACK_LIMIT * 0.75));
    }
  }

  private addEntry(content: StyledText): TextRenderable {
    const renderable = new TextRenderable(this.renderer, {
      content,
      width: "100%",
      wrapMode: "word",
      paddingLeft: 3,
      paddingRight: 2,
    });
    this.box.add(renderable);
    this.entries.push(renderable);
    this.trim();
    return renderable;
  }

  private trim(): void {
    while (this.entries.length > this.maxEntries) {
      const oldest = this.entries.shift();
      if (oldest === undefined) break;
      if (oldest === this.streamEntry) {
        this.streamEntry = null;
        this.streamText = "";
      }
      const at = this.groups.findIndex((g) => g.entry === oldest);
      if (at >= 0 && this.groups.splice(at, 1)[0] === this.group) this.group = null;
      this.box.remove(oldest);
      oldest.destroyRecursively();
    }
  }

  /** Start a collapsed block for one exec script. */
  startToolGroup(): void {
    this.streamEntry = null;
    this.streamText = "";
    const entry = this.addEntry(styled([chunk(" ")]));
    const group: ToolGroup = { entry, lines: [], calls: 0, failed: 0, last: "", outcome: "", open: this.toolsExpanded };
    entry.onMouseUp = () => {
      group.open = !group.open;
      this.drawGroup(group);
    };
    this.group = group;
    this.groups.push(group);
    this.drawGroup(group);
  }

  /** Add detail lines (ANSI) to the current block, starting one if there is none. */
  addToolDetail(lines: string[], info: { call?: { text: string; ok: boolean }; outcome?: string } = {}): void {
    if (this.group === null) this.startToolGroup();
    const group = this.group as ToolGroup;
    group.lines.push(...lines);
    if (info.call !== undefined) {
      group.calls++;
      if (!info.call.ok) group.failed++;
      group.last = info.call.text;
    }
    if (info.outcome !== undefined) {
      group.outcome = info.outcome;
      this.appendScrollback(stripAnsi(this.groupSummary(group)) + "\n");
      this.group = null;
    }
    this.drawGroup(group);
  }

  /** Expand or collapse every tool block. */
  toggleTools(): void {
    this.toolsExpanded = !this.toolsExpanded;
    for (const group of this.groups) {
      group.open = this.toolsExpanded;
      this.drawGroup(group);
    }
  }

  private groupSummary(group: ToolGroup): string {
    const parts = ["exec"];
    if (group.calls > 0) parts.push(group.calls + (group.calls === 1 ? " call" : " calls"));
    if (group.failed > 0) parts.push(group.failed + " failed");
    // While the script runs, name the latest call; afterwards, how it ended.
    const tail = group.outcome.length > 0 ? group.outcome : group.last;
    if (tail.length > 0) parts.push(tail);
    return parts.join(" · ");
  }

  private drawGroup(group: ToolGroup): void {
    const summary = truncateText(stripAnsi(this.groupSummary(group)), Math.max(20, this.renderer.width - 10));
    const color = group.failed > 0 || group.outcome.includes("✗") ? THEME.red : THEME.dim;
    const chunks = [chunk((group.open ? "▾ " : "▸ ") + summary, { fg: color })];
    if (group.open && group.lines.length > 0) {
      chunks.push(chunk("\n"), ...runsToStyledText(parseAnsi(group.lines.join("\n"))).chunks);
    }
    group.entry.content = styled(chunks);
    this.renderer.requestRender();
  }

  /** The start screen, shown until the conversation begins. */
  showHome(): void {
    this.home = new TextRenderable(this.renderer, {
      content: styled([chunk(LOGO.join("\n"), { fg: THEME.dim, bold: true })]),
      alignSelf: "center",
      marginTop: 3,
      marginBottom: 2,
      wrapMode: "none",
    });
    this.box.add(this.home);
  }

  private hideHome(): void {
    if (this.home === null) return;
    this.box.remove(this.home);
    this.home.destroy();
    this.home = null;
  }

  /** Append one line (or block) of status text, converting ANSI escapes. */
  addStatusAnsi(text: string): void {
    this.streamEntry = null;
    this.streamText = "";
    const plain = stripAnsi(text);
    const runs = parseAnsi(text);
    this.appendScrollback(plain + "\n");
    if (plain.trim().length === 0) {
      this.addEntry(styled([chunk(" ")]));
    } else {
      this.addEntry(runsToStyledText(runs));
    }
    this.renderer.requestRender();
  }

  /** Echo a submitted message (main prompt) into the transcript. */
  addUser(text: string): void {
    this.streamEntry = null;
    this.streamText = "";
    this.appendScrollback(`› ${text}\n`);
    this.hideHome();
    const block = new BoxRenderable(this.renderer, {
      width: "100%",
      flexShrink: 0,
      marginTop: 1,
      marginBottom: 1,
      paddingTop: 1,
      paddingBottom: 1,
      paddingLeft: 1,
      border: ["left"],
      borderStyle: "heavy",
      borderColor: THEME.secondary,
      backgroundColor: THEME.panel,
    });
    block.add(
      new TextRenderable(this.renderer, {
        content: styled([chunk("› ", { fg: THEME.dim }), chunk(text, { fg: THEME.text })]),
        width: "100%",
        wrapMode: "word",
      }),
    );
    this.box.add(block);
    this.entries.push(block);
    this.trim();
    this.renderer.requestRender();
  }

  /** Echo an extra line of a backslash-continued message. */
  addContinuation(text: string): void {
    this.streamEntry = null;
    this.streamText = "";
    this.appendScrollback(`  … ${text}\n`);
    this.addEntry(styled([chunk("  … ", { fg: THEME.faint }), chunk(text, { fg: THEME.text })]));
    this.renderer.requestRender();
  }

  /** The streaming reply with its Markdown applied; the scrollback keeps the source. */
  private formatted(): StyledText {
    const rendered = renderMarkdown(this.streamText, MARKDOWN_COLORS, this.renderer.width - 4);
    const styledText = runsToStyledText(parseAnsi(rendered));
    for (const part of styledText.chunks) part.fg ??= rgba(THEME.text);
    return styledText;
  }

  /** Stream assistant prose into the current assistant entry. */
  writeText(delta: string): void {
    if (delta.length === 0) return;
    this.appendScrollback(delta);
    if (this.streamEntry === null) {
      this.streamText = "";
      this.streamEntry = this.addEntry(styled([chunk("")]));
    }
    this.streamText += delta;
    this.streamEntry.content = this.formatted();
    this.renderer.requestRender();
  }

  /** Finish a streamed assistant entry on a fresh line. */
  ensureNewline(): void {
    if (this.streamEntry === null) return;
    if (!this.streamText.endsWith("\n")) {
      this.streamText += "\n";
      this.appendScrollback("\n");
      this.streamEntry.content = this.formatted();
      this.renderer.requestRender();
    }
    this.streamEntry = null;
    this.streamText = "";
  }

  /** Plain text of everything appended so far (bounded), for the post-exit scrollback dump. */
  getScrollback(): string {
    return this.scrollback;
  }
}

interface TuiUiHost {
  transcript: Transcript;
  headerLine1: TextRenderable;
  headerLine2: TextRenderable;
  promptBox?: BoxRenderable;
  statusLine: TextRenderable;
  renderer: CliRenderer;
  err: NodeJS.WritableStream;
  dumpOnClose: boolean;
  version: string;
}

/** Ui that renders into the OpenTUI surface instead of stdout/stderr. */
export class TuiUi extends Ui {
  private readonly host: TuiUiHost;
  private chrome: UiChrome = {};
  private closed = false;
  private closeFinished = false;
  private closeChunks: string[] = [];
  /** Set while the lines of a print method are being collected for a tool block. */
  private captured: string[] | null = null;
  private hint: string | null = null;
  private notice: string | null = null;
  /** How many typed messages are waiting for the running task. */
  queued: () => number = () => 0;
  /** Told when a task starts or stops, to restyle the composer. */
  onBusy: (busy: boolean) => void = () => {};

  /** A task started: drop the last notice. */
  taskStarted(): void {
    this.notice = null;
    this.onBusy(true);
    this.setHint(null);
  }

  /** The prompt is free again; says how long a task took if it was noticeable. */
  taskFinished(seconds: number): void {
    this.onBusy(false);
    this.notice = seconds >= 2 ? `✓ Finished in ${seconds}s` : null;
    this.setHint(null);
  }

  private uiSpinnerTimer: ReturnType<typeof setInterval> | undefined;
  private uiSpinnerFrame = 0;
  private uiSpinnerStartedAt = 0;
  private uiSpinnerText = "";
  private uiSpinnerOpts: SpinnerOptions = {};
  private uiSpinnerActive = false;
  private uiSpinnerSuspended = false;
  private uiSpinnerEpoch = 0;

  constructor(host: TuiUiHost, opts: UiOptions) {
    super({ ...opts, tty: true, color: opts.color ?? true });
    this.host = host;
    // Collapsed blocks take one entry each, so a resumed session can keep all of its tool detail.
    this.maxReplayedDetails = Number.POSITIVE_INFINITY;
    this.renderHeader();
    this.updateStatusLine();
  }

  /** True once the renderer has been torn down (later status lines go to stderr). */
  get isClosed(): boolean {
    return this.closed;
  }

  override updateChrome(patch: Partial<UiChrome>): void {
    this.chrome = { ...this.chrome, ...patch };
    if (this.closed) return;
    this.renderHeader();
    this.host.renderer.requestRender();
  }

  /** Re-render the header (e.g. after a terminal resize). */
  refreshChrome(): void {
    if (this.closed) return;
    this.renderHeader();
    this.updateStatusLine();
  }

  override printBanner(info: BannerInfo): void {
    const account: string[] = [];
    if (info.email !== undefined && info.email.length > 0) account.push(info.email);
    if (info.plan !== undefined && info.plan.length > 0) account.push(`${formatPlanLabel(info.plan)} plan`);
    if (info.orgName !== undefined && info.orgName.length > 0) account.push(info.orgName);
    this.updateChrome({
      model: info.model,
      workspaceRoot: info.workspaceRoot,
      autoApprove: info.autoApprove,
      customEndpoint: info.customEndpoint === true,
      account: account.join(" · "),
    });
  }

  private renderHeader(): void {
    const c = this.chrome;
    const width = Math.max(20, this.host.renderer.width || this.host.renderer.terminalWidth || 80);

    const first: TextChunk[] = [];
    const mode = c.mode ?? "edit";
    const modeColor = MODE_COLORS[mode] ?? THEME.secondary;
    first.push(chunk(mode.charAt(0).toUpperCase() + mode.slice(1), { fg: modeColor, bold: true }));
    first.push(chunk(" · ", { fg: THEME.faint }));
    first.push(chunk(c.model ?? "…", { fg: THEME.text }));
    if (this.host.promptBox !== undefined) this.host.promptBox.borderColor = modeColor;
    if (c.thinking === true) {
      first.push(chunk(" · ", { fg: THEME.faint }));
      first.push(chunk("thinking", { fg: THEME.magenta }));
    }
    if (c.effort !== undefined && c.effort.length > 0) {
      first.push(chunk(" · ", { fg: THEME.faint }));
      first.push(chunk(`effort ${c.effort}`, { fg: THEME.dim }));
    }
    first.push(chunk(" · ", { fg: THEME.faint }));
    const pct = c.contextPercent;
    first.push(
      chunk(pct === undefined ? "ctx –" : `ctx ${pct}%`, {
        fg: pct !== undefined && pct >= 70 ? THEME.yellow : THEME.dim,
      }),
    );
    if (pct !== undefined) {
      const filled = Math.max(0, Math.min(10, Math.round(pct / 10)));
      const level = pct >= 90 ? THEME.red : pct >= 70 ? THEME.yellow : THEME.green;
      first.push(chunk(" " + "█".repeat(filled), { fg: level }), chunk("░".repeat(10 - filled), { fg: THEME.border }));
    }
    this.host.headerLine1.content = styled(first);

    const bits: string[] = [];
    if (c.account !== undefined && c.account.length > 0) bits.push(c.account);
    if (c.customEndpoint === true) bits.push("custom endpoint");
    if (c.autoApprove === true) bits.push("shell auto-approved");
    if (c.workspaceRoot !== undefined && c.workspaceRoot.length > 0) bits.push(c.workspaceRoot);
    const line = truncateText(" " + bits.join(" · "), Math.max(0, width - 1));
    this.host.headerLine2.content = styled([chunk(line, { fg: THEME.dim })]);
  }

  /** Set the idle status hint (e.g. while a modal is open); null restores the default. */
  setHint(hint: string | null): void {
    this.hint = hint;
    if (!this.closed && !(this.uiSpinnerActive && !this.uiSpinnerSuspended)) this.updateStatusLine();
  }

  /**
   * Write the buffered transcript to stderr once the terminal is restored,
   * then flush anything the CLI printed after the screen was closed so the
   * transcript always comes first.
   */
  writeClosedTranscript(text: string): void {
    if (this.closeFinished) return;
    if (this.host.dumpOnClose && text.length > 0) {
      this.host.err.write(text.endsWith("\n") ? text : text + "\n");
    }
    if (this.closeChunks.length > 0) {
      this.host.err.write(this.closeChunks.join(""));
      this.closeChunks = [];
    }
    this.closeFinished = true;
  }

  private writeAfterClose(text: string): void {
    if (this.closeFinished) this.host.err.write(text);
    else this.closeChunks.push(text);
  }

  private writeClosed(text: string): void {
    this.writeAfterClose(stripAnsi(text) + "\n");
  }

  override printUserEcho(text: string): void {
    if (this.closed) return super.printUserEcho(text);
    this.host.transcript.addUser(text);
    this.host.renderer.requestRender();
  }

  protected override status(text = ""): void {
    if (this.closed) {
      this.writeClosed(text);
      return;
    }
    if (this.captured !== null) {
      this.captured.push(text);
      return;
    }
    this.host.transcript.addStatusAnsi(text);
    this.host.renderer.requestRender();
  }

  /** The full (verbose) lines a print method produces, kept for a collapsible block. */
  private capture(print: () => void): string[] {
    const lines: string[] = [];
    const verbose = this.verbose;
    this.captured = lines;
    this.verbose = true;
    try {
      print();
    } finally {
      this.captured = null;
      this.verbose = verbose;
    }
    return lines;
  }

  override printExec(code: string): void {
    if (this.closed || this.quiet) return super.printExec(code);
    this.host.transcript.startToolGroup();
    // The first captured line is the "exec" title, which the block's own header replaces.
    this.host.transcript.addToolDetail(this.capture(() => super.printExec(code)).slice(1));
  }

  override printExecResult(result: Parameters<Ui["printExecResult"]>[0]): void {
    if (this.closed || this.quiet) return super.printExecResult(result);
    const lines = this.capture(() => super.printExecResult(result));
    const outcome = stripAnsi(lines[0] ?? "").replace(/^\s*└\s*/, "");
    this.host.transcript.addToolDetail(lines, { outcome });
  }

  override printToolTrace(trace: Parameters<Ui["printToolTrace"]>[0]): void {
    const verb = /^[a-z]+/.exec(trace.text)?.[0] ?? "";
    const icon = TOOL_ICONS[verb];
    const shown = icon === undefined ? trace : { ...trace, text: `${icon} ${trace.text}` };
    if (this.closed || this.quiet) return super.printToolTrace(shown);
    const lines = this.capture(() => super.printToolTrace(shown));
    this.host.transcript.addToolDetail(lines, { call: { text: trace.text, ok: trace.ok } });
  }

  override writeText(delta: string): void {
    if (delta.length === 0) return;
    if (this.closed) {
      this.writeAfterClose(delta);
      return;
    }
    this.stopSpinner();
    this.host.transcript.writeText(delta);
  }

  override ensureNewline(): void {
    if (this.closed) return;
    this.host.transcript.ensureNewline();
  }

  // ---- spinner (rendered on the footer status row) --------------------------

  override startSpinner(text: string, opts: SpinnerOptions = {}): void {
    this.uiSpinnerText = text;
    this.uiSpinnerOpts = opts;
    if (this.closed || this.quiet) return;
    if (this.uiSpinnerActive) {
      if (!this.uiSpinnerSuspended) this.updateStatusLine();
      return;
    }
    this.uiSpinnerActive = true;
    this.uiSpinnerFrame = 0;
    this.uiSpinnerStartedAt = Date.now();
    if (this.uiSpinnerSuspended) return;
    this.updateStatusLine();
    this.startUiSpinnerTimer();
  }

  override stopSpinner(): void {
    this.clearLivePreview();
    if (!this.uiSpinnerActive) return;
    const wasVisible = this.uiSpinnerTimer !== undefined || !this.uiSpinnerSuspended;
    this.uiSpinnerActive = false;
    this.uiSpinnerSuspended = false;
    this.uiSpinnerEpoch++;
    if (this.uiSpinnerTimer !== undefined) clearInterval(this.uiSpinnerTimer);
    this.uiSpinnerTimer = undefined;
    if (wasVisible && !this.closed) this.updateStatusLine();
  }

  override suspendSpinner(): () => void {
    if (this.uiSpinnerSuspended) return () => {};
    this.uiSpinnerSuspended = true;
    const epoch = ++this.uiSpinnerEpoch;
    const wasVisible = this.uiSpinnerTimer !== undefined;
    if (this.uiSpinnerTimer !== undefined) clearInterval(this.uiSpinnerTimer);
    this.uiSpinnerTimer = undefined;
    if (wasVisible && !this.closed) this.updateStatusLine();
    return () => {
      if (this.uiSpinnerEpoch !== epoch) return;
      this.uiSpinnerSuspended = false;
      if (!this.uiSpinnerActive || this.closed || this.quiet) return;
      this.updateStatusLine();
      this.startUiSpinnerTimer();
    };
  }

  private startUiSpinnerTimer(): void {
    this.uiSpinnerTimer = setInterval(() => this.updateStatusLine(), 90);
    this.uiSpinnerTimer.unref?.();
  }

  private updateStatusLine(): void {
    if (this.closed) return;
    if (this.uiSpinnerActive && !this.uiSpinnerSuspended) {
      const frame = SPINNER_FRAMES[this.uiSpinnerFrame++ % SPINNER_FRAMES.length] ?? "-";
      const elapsedSec = Math.floor((Date.now() - this.uiSpinnerStartedAt) / 1000);
      const parts: string[] = [this.uiSpinnerText];
      const detail = this.uiSpinnerOpts.detail?.();
      if (detail !== undefined && detail.length > 0) parts.push(detail);
      if (elapsedSec >= 1 && this.uiSpinnerOpts.showElapsed !== false) parts.push(`${elapsedSec}s`);
      if (elapsedSec >= (this.uiSpinnerOpts.hintDelaySeconds ?? 3)) parts.push(this.uiSpinnerOpts.hint ?? "Esc to interrupt");
      const output = this.livePreview(120);
      if (output.length > 0) parts.push(output);
      const [label = "", ...details] = parts;
      const queued = this.queued();
      this.host.statusLine.content = styled([
        chunk(` ${frame} `, { fg: THEME.amber, bold: true }),
        chunk(label, { fg: THEME.text, bold: true }),
        ...(queued > 0 ? [chunk(` · ${queued} queued`, { fg: THEME.accent })] : []),
        chunk(details.map((part) => ` · ${part}`).join(""), { fg: THEME.dim }),
      ]);
    } else {
      this.host.statusLine.content = styled([
        ...(this.hint === null && this.notice !== null ? [chunk(` ${this.notice} ·`, { fg: THEME.green })] : []),
        chunk(` ${this.hint ?? DEFAULT_IDLE_HINT}`, { fg: this.hint === null ? THEME.faint : THEME.dim }),
      ]);
    }
    this.host.renderer.requestRender();
  }

  /** Freeze the UI and return the transcript text to dump after the terminal is restored. */
  markClosed(): string {
    if (this.closed) return "";
    this.closed = true;
    if (this.uiSpinnerTimer !== undefined) clearInterval(this.uiSpinnerTimer);
    this.uiSpinnerTimer = undefined;
    this.uiSpinnerActive = false;
    const dump = this.host.transcript.getScrollback();
    return dump.endsWith("\n") || dump.length === 0 ? dump : dump + "\n";
  }
}

interface TuiContext {
  renderer: CliRenderer;
  ui: TuiUi;
  transcript: Transcript;
  composer: TextareaRenderable;
  modalInput: InputRenderable;
  render(): void;
  focusComposer(): void;
  focusModalInput(): void;
  blurInputs(): void;
  showModal(kind: PromptKind, prompt: string, masked: boolean): void;
  hideModal(): void;
  showPicker(title: string, body: string): void;
  setSecretText(text: string): void;
  setComposerText(text: string): void;
  clearComposer(): void;
  getModalInputValue(): string;
  clearModalInput(): void;
  syncComposerHeight(): void;
  scrollTranscript(direction: -1 | 1): void;
  shutdown(): void;
}

const MODAL_TITLES: Record<PromptKind, string> = {
  main: " message ",
  continuation: " message ",
  approval: " shell approval ",
  "write-approval": " file change ",
  ask: " question ",
  secret: " claude.ai sign in ",
  confirm: " confirm ",
};

interface PendingMain {
  resolve: (value: string | null) => void;
  kind: PromptKind;
}

interface PendingModal {
  resolve: (value: string | null) => void;
  opts: QuestionOptions;
  kind: PromptKind;
}

/** PromptReader backed by the composer, modal panel and key handling of the TUI. */
export class TuiReader implements PromptReader {
  onEscape: (() => void) | null = null;
  onInterrupt: (() => void) | null = null;

  private readonly history: InputHistory;
  private pendingMain: PendingMain | null = null;
  private modal: PendingModal | null = null;
  private readonly queue: string[] = [];
  completer: Completer | null = null;
  onCycleMode: (() => void) | null = null;
  private showingCandidates = false;
  private leader = false;
  /** The text Tab just filled in; its list stays up until the text changes. */
  private completed: string | null = null;
  private secret = "";
  private closed = false;
  private taskStartedAt: number | null = null;

  private readonly keyHandler: (key: KeyEvent) => void;
  private readonly pasteHandler: (event: PasteEvent) => void;
  private readonly modalEnterHandler: (value: string) => void;
  private readonly contentChangeHandler: () => void;

  constructor(
    private readonly ctx: TuiContext,
    history: readonly string[] = [],
  ) {
    this.history = new InputHistory(history);
    this.keyHandler = (key) => this.handleKey(key);
    this.pasteHandler = (event) => this.handlePaste(event);
    this.modalEnterHandler = (value) => this.submitModal(value);
    this.contentChangeHandler = () => {
      this.ctx.syncComposerHeight();
      this.suggest();
    };

    ctx.renderer.keyInput.on("keypress", this.keyHandler);
    ctx.renderer.keyInput.on("paste", this.pasteHandler);
    ctx.composer.onSubmit = () => this.submitComposer();
    ctx.composer.onContentChange = this.contentChangeHandler;
    ctx.modalInput.on("enter", this.modalEnterHandler);
  }

  // ---- PromptReader ---------------------------------------------------------

  question(_prompt: string, opts: QuestionOptions = {}): Promise<string | null> {
    const kind: PromptKind = opts.kind ?? "main";
    if (this.closed) return Promise.resolve(null);

    if (kind === "main" || kind === "continuation") {
      if (this.pendingMain !== null) {
        return Promise.reject(new Error("TuiReader.question() called while another question is pending"));
      }
      const queued = this.queue.shift();
      if (queued !== undefined) {
        this.taskStartedAt ??= Date.now();
        this.ctx.ui.taskStarted();
        this.ctx.focusComposer();
        return Promise.resolve(queued);
      }
      const started = this.taskStartedAt;
      this.taskStartedAt = null;
      this.ctx.ui.taskFinished(started === null ? 0 : Math.round((Date.now() - started) / 1000));
      return new Promise((resolve) => {
        this.pendingMain = { resolve, kind };
        this.ctx.focusComposer();
        this.ctx.render();
      });
    }

    if (this.modal !== null || this.pendingMain !== null) {
      return Promise.reject(new Error("TuiReader.question() called while another question is pending"));
    }
    const masked = opts.mask === true;
    this.secret = "";
    return new Promise((resolve) => {
      this.modal = { resolve, opts, kind };
      this.ctx.showModal(kind, _prompt, masked);
      if (masked) this.ctx.blurInputs();
      else this.ctx.focusModalInput();
    });
  }

  /** Cancel the question currently waiting (if any) without closing the reader. */
  cancelPending(): void {
    if (this.modal !== null) {
      const modal = this.modal;
      this.modal = null;
      this.secret = "";
      this.ctx.hideModal();
      modal.resolve(null);
      return;
    }
    if (this.pendingMain !== null) {
      const pending = this.pendingMain;
      this.pendingMain = null;
      this.ctx.clearComposer();
      this.history.reset();
      pending.resolve(null);
    }
  }

  private picking: ((key: string) => void) | null = null;
  readonly canPick = true;

  pick(title: string, items: readonly string[], selected = 0): Promise<number | null> {
    if (this.closed || this.modal !== null || this.picking !== null || items.length === 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let index = Math.max(0, Math.min(items.length - 1, selected));
      const draw = (): void => {
        const [head = "", ...rest] = pickerLines(title, items, index, this.ctx.renderer.width - 4);
        this.ctx.showPicker(head, rest.join("\n"));
      };
      this.picking = (key) => {
        if (key === "up" || key === "down" || key === "pageup" || key === "pagedown") {
          index = pickerStep(index, key, items.length);
          draw();
          return;
        }
        if (key !== "return" && key !== "kpenter" && key !== "escape" && key !== "cancel") return;
        this.picking = null;
        this.ctx.hideModal();
        resolve(key === "return" || key === "kpenter" ? index : null);
      };
      this.ctx.blurInputs();
      draw();
    });
  }

  takeQueued(accept: (line: string) => boolean): string[] {
    const taken: string[] = [];
    while (this.queue.length > 0 && accept(this.queue[0] as string)) taken.push(this.queue.shift() as string);
    return taken;
  }

  close(): void {
    if (this.closed) return;
    this.picking?.("cancel");
    this.closed = true;
    this.history.reset();
    this.queue.length = 0;
    this.secret = "";

    const pending = this.pendingMain;
    this.pendingMain = null;
    pending?.resolve(null);
    const modal = this.modal;
    this.modal = null;
    modal?.resolve(null);

    this.ctx.renderer.keyInput.off("keypress", this.keyHandler);
    this.ctx.renderer.keyInput.off("paste", this.pasteHandler);
    this.ctx.composer.onSubmit = undefined;
    this.ctx.composer.onContentChange = undefined;
    this.ctx.modalInput.off("enter", this.modalEnterHandler);
    this.ctx.shutdown();
  }

  getHistory(): string[] {
    return this.history.all();
  }

  // ---- composer / history ---------------------------------------------------

  private submitComposer(): void {
    if (this.closed) return;
    if (this.modal !== null) return;
    const text = this.ctx.composer.plainText.replace(/\r/g, "");
    if (text.trim().length === 0) {
      this.ctx.clearComposer();
      this.history.reset();
      return;
    }
    this.ctx.clearComposer();
    this.history.push(text);

    const pending = this.pendingMain;
    if (pending !== null) {
      this.pendingMain = null;
      if (pending.kind === "continuation") this.ctx.transcript.addContinuation(text);
      else this.ctx.transcript.addUser(text);
      this.taskStartedAt = Date.now();
      this.ctx.ui.taskStarted();
      pending.resolve(text);
      return;
    }
    // No question is waiting (a turn is running): queue FIFO and echo now.
    this.queue.push(text);
    this.ctx.transcript.addUser(text);
  }

  /** Show what Tab would offer while a /command or @file is being typed. */
  private suggest(): void {
    if (this.modal !== null) return;
    const text = this.ctx.composer.plainText;
    if (text === this.completed) return;
    this.completed = null;
    const result = /(^\/[\w-]*|(^|\s)@[^\s]*)$/.test(text) ? (this.completer?.(text) ?? null) : null;
    const choices = result === null ? [] : result.candidates.length > 0 ? result.candidates : result.line.trim() !== text ? [result.line.trim()] : [];
    if (choices.length === 0 && !this.showingCandidates) return;
    this.showingCandidates = choices.length > 0;
    this.ctx.ui.setHint(choices.length > 0 ? "Tab: " + choices.slice(0, 8).join("  ") : null);
  }

  /** Run a palette command as if it had been typed; only while the prompt is free. */
  private runCommand(command: string): void {
    const pending = this.pendingMain;
    if (pending === null) return;
    this.pendingMain = null;
    this.ctx.transcript.addUser(command);
    this.taskStartedAt = Date.now();
    this.ctx.ui.taskStarted();
    pending.resolve(command);
  }

  private async openPalette(): Promise<void> {
    const labels = PALETTE.map((p) => p.label.padEnd(24) + (p.key === undefined ? p.command : "ctrl+x " + p.key));
    const index = await this.pick("Commands", labels);
    const chosen = index === null ? undefined : PALETTE[index];
    if (chosen !== undefined) this.runCommand(chosen.command);
  }

  private complete(): void {
    const result = this.completer?.(this.ctx.composer.plainText) ?? null;
    if (result === null) return;
    this.completed = result.line;
    this.ctx.setComposerText(result.line);
    if (result.candidates.length > 0) {
      this.showingCandidates = true;
      this.ctx.ui.setHint(result.candidates.join("  "));
    }
  }

  private historyStep(direction: -1 | 1): void {
    const current = this.ctx.composer.plainText;
    const next = direction === -1 ? this.history.prev(current) : this.history.next();
    if (next === null) return;
    this.ctx.setComposerText(next);
  }

  // ---- modal ----------------------------------------------------------------

  private submitModal(value: string): void {
    const modal = this.modal;
    if (modal === null) return;
    this.modal = null;
    this.secret = "";
    this.ctx.hideModal();
    modal.resolve(value);
  }

  private submitSecret(): void {
    const modal = this.modal;
    if (modal === null) return;
    const answer = this.secret;
    this.secret = "";
    this.modal = null;
    this.ctx.hideModal();
    modal.resolve(answer);
  }

  // ---- key / paste handling -------------------------------------------------

  private handleKey(key: KeyEvent): void {
    if (this.closed) return;
    if (key.eventType === "release") return;
    const name = key.name;
    const ctrl = key.ctrl === true;
    const meta = key.meta === true;
    const shift = key.shift === true;

    if (this.picking !== null) {
      key.preventDefault();
      key.stopPropagation();
      this.picking(ctrl && (name === "c" || name === "d") ? "cancel" : name);
      return;
    }

    // Ctrl+C: clear the active input first, then interrupt or close.
    if (ctrl && !meta && (name === "c" || key.sequence === "\x03")) {
      key.preventDefault();
      key.stopPropagation();
      this.handleCtrlC();
      return;
    }
    if (name === "escape") {
      key.preventDefault();
      key.stopPropagation();
      this.handleEscape();
      return;
    }

    // Scrolling works everywhere, including while an approval is open.
    if (name === "pageup" || name === "pagedown") {
      key.preventDefault();
      key.stopPropagation();
      this.ctx.scrollTranscript(name === "pageup" ? -1 : 1);
      return;
    }

    const modal = this.modal;
    if (modal !== null && modal.opts.mask === true) {
      // The hidden secret buffer has no focused InputRenderable: consume every key.
      key.preventDefault();
      key.stopPropagation();
      this.handleSecretKey(key);
      return;
    }
    if (modal !== null) {
      // The focused InputRenderable handles typing, Enter and editing.
      return;
    }

    if (this.showingCandidates) {
      this.showingCandidates = false;
      this.ctx.ui.setHint(null);
    }
    if (name === "tab" && !ctrl && !meta) {
      key.preventDefault();
      key.stopPropagation();
      if (shift) this.onCycleMode?.();
      else this.complete();
      return;
    }

    if (ctrl && !meta && !shift && name === "o") {
      key.preventDefault();
      key.stopPropagation();
      this.ctx.transcript.toggleTools();
      return;
    }

    if (this.leader) {
      this.leader = false;
      this.ctx.ui.setHint(null);
      key.preventDefault();
      key.stopPropagation();
      const bound = PALETTE.find((p) => p.key === name);
      if (bound !== undefined) this.runCommand(bound.command);
      return;
    }
    if (ctrl && !meta && name === "x" && this.pendingMain !== null) {
      key.preventDefault();
      key.stopPropagation();
      this.leader = true;
      this.ctx.ui.setHint("ctrl+x: m model · l sessions · n new · u undo · r redo · c compact · q exit");
      return;
    }
    if (ctrl && !meta && !shift && name === "p") {
      key.preventDefault();
      key.stopPropagation();
      void this.openPalette();
      return;
    }
    if ((name === "up" || name === "down") && !ctrl && !meta && !shift) {
      const current = this.ctx.composer.plainText;
      if (!current.includes("\n") || this.history.navigating) {
        key.preventDefault();
        key.stopPropagation();
        this.historyStep(name === "up" ? -1 : 1);
        return;
      }
    }
    if (ctrl && !meta && name === "d" && this.pendingMain !== null && this.ctx.composer.plainText.length === 0) {
      key.preventDefault();
      key.stopPropagation();
      this.close();
      return;
    }
  }

  private handleCtrlC(): void {
    if (this.modal !== null) {
      if (this.modal.opts.mask === true) {
        if (this.secret.length > 0) {
          this.secret = "";
          this.ctx.setSecretText("");
          return;
        }
      } else if (this.ctx.getModalInputValue().length > 0) {
        this.ctx.clearModalInput();
        return;
      }
    } else if (this.ctx.composer.plainText.length > 0) {
      this.ctx.clearComposer();
      return;
    }
    if (this.onInterrupt !== null) this.onInterrupt();
    else this.close();
  }

  private handleEscape(): void {
    const modal = this.modal;
    if (modal !== null) {
      if (modal.opts.escape === "cancel") this.cancelPending();
      return;
    }
    if (this.pendingMain !== null) return;
    this.onEscape?.();
  }

  private handleSecretKey(key: KeyEvent): void {
    const name = key.name;
    if (name === "return" || name === "kpenter" || name === "linefeed" || key.sequence === "\r" || key.sequence === "\n") {
      this.submitSecret();
      return;
    }
    if (name === "backspace" || name === "delete") {
      const chars = Array.from(this.secret);
      if (chars.length > 0) {
        chars.pop();
        this.secret = chars.join("");
        this.ctx.setSecretText(maskText(this.secret));
      }
      return;
    }
    if (key.ctrl === true || key.meta === true || key.super === true) return;
    const sequence = key.sequence ?? "";
    if (sequence.length === 0 || sequence.startsWith("\x1b")) return;
    let printable = "";
    for (const ch of Array.from(sequence)) {
      const code = ch.codePointAt(0) ?? 0;
      if (code >= 0x20 && code !== 0x7f) printable += ch;
    }
    if (printable.length === 0) return;
    this.secret += printable;
    this.ctx.setSecretText(maskText(this.secret));
  }

  private handlePaste(event: PasteEvent): void {
    if (this.closed) return;
    const modal = this.modal;
    if (modal === null || modal.opts.mask !== true) return; // composer / InputRenderable handle their own paste
    event.preventDefault();
    event.stopPropagation();
    const text = new TextDecoder().decode(event.bytes).replace(/[\r\n]+/g, "");
    if (text.length === 0) return;
    this.secret += text;
    this.ctx.setSecretText(maskText(this.secret));
  }

  /** Snapshot for tests and diagnostics. */
  get pendingQuestionKind(): PromptKind | null {
    return this.modal !== null ? this.modal.kind : this.pendingMain !== null ? this.pendingMain.kind : null;
  }

  get queuedCount(): number {
    return this.queue.length;
  }
}

export interface TuiAppOptions {
  /** Saved history (oldest first) to seed Up/Down navigation. */
  history?: readonly string[];
  version?: string;
  verbose?: boolean;
  quiet?: boolean;
  color?: boolean;
  /** Defaults to process.stderr. */
  err?: NodeJS.WritableStream;
  /** Print the transcript to `err` after the terminal is restored. Default true. */
  dumpOnClose?: boolean;
  maxTranscriptEntries?: number;
}

export interface TuiApp {
  readonly renderer: CliRenderer;
  readonly ui: TuiUi;
  readonly reader: TuiReader;
  readonly composer: TextareaRenderable;
  /** Close the reader and tear down the renderer (idempotent). */
  close(): void;
  /** Resolves after the renderer has shut down and any transcript dump was written. */
  readonly closed: Promise<void>;
}

/** Build the TUI on an existing renderer (used by openTuiSession and tests). */
export function createTuiApp(renderer: CliRenderer, options: TuiAppOptions = {}): TuiApp {
  const err = options.err ?? process.stderr;

  const root = new BoxRenderable(renderer, {
    id: "codemode-root",
    width: "100%",
    height: "100%",
    flexDirection: "column",
    backgroundColor: THEME.bg,
  });

  const headerLine1 = new TextRenderable(renderer, {
    id: "header-line-1",
    content: " ",
    width: "100%",
    height: 1,
    wrapMode: "none",
  });
  const headerLine2 = new TextRenderable(renderer, {
    id: "header-line-2",
    content: " ",
    width: "100%",
    height: 1,
    wrapMode: "none",
  });

  const transcriptBox = new ScrollBoxRenderable(renderer, {
    id: "transcript",
    flexGrow: 1,
    minHeight: 0,
    stickyScroll: true,
    stickyStart: "bottom",
    scrollY: true,
    scrollX: false,
    backgroundColor: THEME.bg,
  });
  try {
    transcriptBox.verticalScrollBar.visible = false;
  } catch {
    // Older/newer OpenTUI builds may expose the scrollbar differently; cosmetic only.
  }

  const footer = new BoxRenderable(renderer, {
    id: "footer",
    flexShrink: 0,
    flexDirection: "column",
    paddingLeft: 2,
    paddingRight: 2,
    backgroundColor: THEME.bg,
  });
  const promptBox = new BoxRenderable(renderer, {
    id: "prompt-box",
    flexShrink: 0,
    flexDirection: "column",
    border: ["left"],
    borderStyle: "heavy",
    borderColor: THEME.secondary,
    backgroundColor: THEME.element,
    paddingTop: 1,
  });
  const composerRow = new BoxRenderable(renderer, {
    id: "composer-row",
    flexDirection: "row",
    flexShrink: 0,
    paddingLeft: 1,
    paddingRight: 1,
  });
  const composerMarker = new TextRenderable(renderer, {
    id: "composer-marker",
    content: styled([chunk("› ", { fg: THEME.accent, bold: true })]),
    flexShrink: 0,
    height: 1,
  });
  const composer = new TextareaRenderable(renderer, {
    id: "composer",
    flexGrow: 1,
    height: 1,
    wrapMode: "word",
    placeholder: 'Ask anything… "Fix broken tests"',
    placeholderColor: THEME.faint,
    textColor: THEME.text,
    focusedTextColor: THEME.text,
    backgroundColor: THEME.element,
    focusedBackgroundColor: THEME.element,
    cursorColor: THEME.text,
    keyBindings: [
      { name: "return", action: "submit" },
      { name: "kpenter", action: "submit" },
      { name: "return", shift: true, action: "newline" },
      { name: "kpenter", shift: true, action: "newline" },
      { name: "linefeed", action: "newline" },
    ],
  });
  const statusLine = new TextRenderable(renderer, {
    id: "status-line",
    content: " ",
    width: "100%",
    height: 1,
    wrapMode: "none",
  });
  composerRow.add(composerMarker);
  composerRow.add(composer);
  const metaRow = new BoxRenderable(renderer, { id: "meta-row", flexShrink: 0, paddingTop: 1, paddingLeft: 1, height: 2 });
  metaRow.add(headerLine1);
  promptBox.add(composerRow);
  promptBox.add(metaRow);
  footer.add(promptBox);
  footer.add(statusLine);
  footer.add(headerLine2);

  const modalBox = new BoxRenderable(renderer, {
    id: "modal",
    border: true,
    borderStyle: "rounded",
    borderColor: THEME.amber,
    title: "",
    titleColor: THEME.amber,
    flexDirection: "column",
    flexShrink: 0,
    paddingX: 1,
    backgroundColor: THEME.panel,
  });
  const modalLabel = new TextRenderable(renderer, {
    id: "modal-label",
    content: " ",
    width: "100%",
    wrapMode: "word",
  });
  const modalRow = new BoxRenderable(renderer, {
    id: "modal-row",
    flexDirection: "row",
    flexShrink: 0,
  });
  const modalMarker = new TextRenderable(renderer, {
    id: "modal-marker",
    content: styled([chunk("› ", { fg: THEME.amber, bold: true })]),
    flexShrink: 0,
    height: 1,
  });
  const modalInput = new InputRenderable(renderer, {
    id: "modal-input",
    flexGrow: 1,
    placeholder: "",
    textColor: THEME.text,
    focusedTextColor: THEME.text,
    backgroundColor: THEME.panel,
    focusedBackgroundColor: THEME.panel,
    cursorColor: THEME.amber,
  });
  const modalSecret = new TextRenderable(renderer, {
    id: "modal-secret",
    content: " ",
    flexGrow: 1,
    height: 1,
    wrapMode: "none",
  });
  modalRow.add(modalMarker);
  modalBox.add(modalLabel);
  modalBox.add(modalRow);

  root.add(transcriptBox);
  root.add(footer);
  renderer.root.add(root);

  const transcript = new Transcript(renderer, transcriptBox, options.maxTranscriptEntries ?? MAX_TRANSCRIPT_ENTRIES);
  transcript.toolsExpanded = options.verbose === true;
  transcript.showHome();

  const ui = new TuiUi(
    {
      transcript,
      headerLine1,
      headerLine2,
      promptBox,
      statusLine,
      renderer,
      err,
      dumpOnClose: options.dumpOnClose !== false,
      version: options.version ?? "",
    },
    {
      verbose: options.verbose,
      quiet: options.quiet,
      color: options.color ?? true,
      tty: true,
      err,
    },
  );

  let modalVisible = false;
  let shuttingDown = false;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  const syncComposerHeight = (): void => {
    const rows = Math.max(1, composer.lineCount, composer.virtualLineCount);
    const height = Math.min(MAX_COMPOSER_ROWS, rows);
    if (composer.height !== height) composer.height = height;
  };

  const setComposerText = (text: string): void => {
    composer.setText(text);
    syncComposerHeight();
    composer.gotoBufferEnd();
    renderer.requestRender();
  };

  const ctx: TuiContext = {
    renderer,
    ui,
    transcript,
    composer,
    modalInput,
    render: () => renderer.requestRender(),
    focusComposer: () => {
      if (renderer.currentFocusedRenderable !== composer) composer.focus();
      renderer.requestRender();
    },
    focusModalInput: () => {
      modalInput.focus();
      renderer.requestRender();
    },
    blurInputs: () => {
      composer.blur();
      modalInput.blur();
      renderer.requestRender();
    },
    showModal: (kind, prompt, masked) => {
      modalVisible = true;
      const clean = stripAnsi(prompt).trim();
      // The modal row draws its own "› "; drop the trailing chevron from the prompt text.
      const labelText = clean.replace(/[›>]\s*$/, "").trim();
      modalBox.title = MODAL_TITLES[kind] ?? " prompt ";
      const tone = kind === "approval" || kind === "write-approval" ? THEME.amber : THEME.accent;
      modalBox.borderColor = tone;
      modalBox.titleColor = tone;
      modalLabel.content = styled([chunk(" " + labelText, { fg: THEME.text })]);
      const children = modalRow.getChildren();
      if (masked) {
        if (children.includes(modalInput)) modalRow.remove(modalInput);
        if (!children.includes(modalSecret)) modalRow.add(modalSecret);
        modalSecret.content = " ";
      } else {
        if (children.includes(modalSecret)) modalRow.remove(modalSecret);
        if (!children.includes(modalInput)) modalRow.add(modalInput);
        modalInput.value = "";
      }
      if (!root.getChildren().includes(modalBox)) {
        const index = root.getChildren().indexOf(footer);
        if (index >= 0) root.add(modalBox, index);
        else root.add(modalBox);
      }
      const hint = masked
        ? "Paste or type the value · Enter submit · Ctrl+C clear"
        : kind === "ask"
          ? "Enter submit · Esc cancel"
          : "Enter submit · Ctrl+C clears, then interrupts";
      ui.setHint(hint);
      renderer.requestRender();
    },
    showPicker: (title, body) => {
      modalVisible = true;
      modalBox.title = " choose ";
      modalBox.borderColor = THEME.accent;
      modalBox.titleColor = THEME.accent;
      const rows = body.split("\n").map((row) =>
        row.startsWith("› ")
          ? chunk("\n" + row, { fg: THEME.accent, bold: true })
          : chunk("\n" + row, { fg: row.startsWith("  ") ? THEME.text : THEME.faint }),
      );
      modalLabel.content = styled([chunk(title, { fg: THEME.white, bold: true }), ...rows]);
      const children = modalRow.getChildren();
      if (children.includes(modalInput)) modalRow.remove(modalInput);
      if (children.includes(modalSecret)) modalRow.remove(modalSecret);
      if (!root.getChildren().includes(modalBox)) root.add(modalBox, root.getChildren().indexOf(footer));
      renderer.requestRender();
    },
    hideModal: () => {
      if (!modalVisible) return;
      modalVisible = false;
      if (root.getChildren().includes(modalBox)) root.remove(modalBox);
      modalInput.value = "";
      modalSecret.content = " ";
      ui.setHint(null);
      if (renderer.currentFocusedRenderable !== composer) composer.focus();
      renderer.requestRender();
    },
    setSecretText: (text: string) => {
      modalSecret.content = styled([chunk(text.length > 0 ? text : " ", { fg: THEME.text })]);
      renderer.requestRender();
    },
    setComposerText,
    clearComposer: () => {
      composer.setText("");
      syncComposerHeight();
      composer.gotoBufferEnd();
      renderer.requestRender();
    },
    getModalInputValue: () => modalInput.value,
    clearModalInput: () => {
      modalInput.value = "";
      renderer.requestRender();
    },
    syncComposerHeight,
    scrollTranscript: (direction) => {
      transcriptBox.scrollBy(direction * 0.5, "viewport");
      if (!modalVisible) {
        const below = transcriptBox.scrollHeight - transcriptBox.viewport.height - transcriptBox.scrollTop;
        ui.setHint(below > 0 ? "↓ Scrolled back · PgDn to return to the latest" : null);
      }
      renderer.requestRender();
    },
    shutdown: () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const dump = ui.markClosed();
      renderer.off("resize", onResize);
      renderer.destroy();
      const finish = (): void => {
        ui.writeClosedTranscript(dump);
        resolveClosed();
      };
      Promise.resolve(renderer.closed).then(finish, finish);
    },
  };

  const reader = new TuiReader(ctx, options.history ?? []);
  ui.queued = () => reader.queuedCount;
  ui.onBusy = (busy) => {
    composerMarker.content = styled([chunk("› ", { fg: busy ? THEME.amber : THEME.accent, bold: true })]);
    composer.placeholder = busy
      ? "Type to steer the running task…"
      : 'Ask anything… "Fix broken tests"';
  };

  const onResize = (): void => {
    ui.refreshChrome();
  };
  renderer.on("resize", onResize);

  composer.focus();
  renderer.requestRender();

  return {
    renderer,
    ui,
    reader,
    composer,
    close: () => reader.close(),
    closed,
  };
}

export interface OpenTuiOptions extends TuiAppOptions {
  title?: string;
}

/** Create a real full-screen OpenTUI renderer and build the app on it. */
export async function openTuiSession(options: OpenTuiOptions = {}): Promise<TuiApp> {
  const renderer = await createCliRenderer({
    exitOnCtrlC: false,
    screenMode: "alternate-screen",
    useKittyKeyboard: { disambiguate: true },
    backgroundColor: THEME.bg,
    targetFps: 30,
    clearOnShutdown: true,
    consoleMode: "disabled",
  });
  try {
    const app = createTuiApp(renderer, options);
    try {
      renderer.setTerminalTitle(options.title ?? "freecode");
    } catch {
      // Setting the window title is cosmetic.
    }
    return app;
  } catch (err) {
    renderer.destroy();
    throw err;
  }
}
