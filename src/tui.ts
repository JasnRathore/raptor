/**
 * OpenTUI front end for the interactive session (`--tui`).
 *
 * The centered home composer docks below the transcript on first output.
 * Pickers float above both layouts and keep the draft intact.
 *
 * TuiUi extends the line-based Ui so every existing print* helper keeps
 * working: `status(text)` converts ANSI into OpenTUI styled chunks, and
 * `writeText(delta)` streams into the current assistant entry. TuiReader
 * implements PromptReader: main/continuation prompts use the composer (typed
 * input while a turn runs is queued FIFO), everything else opens the modal.
 */
import type { Choice, Completer, Completion } from "./completion.js";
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
import { pickerStep } from "./picker.js";
import { draftKey, type DraftChat, type DraftStore } from "./drafts.js";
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
  "▄                               ▄    ",
  "█▀▀▀ █▀▀█ █▀▀█ █▀▀█ █▀▀▀ █▀▀█ █▀▀█ █▀▀█",
  "█▀▀  █    █▀▀▀ █▀▀▀ █    █  █ █  █ █▀▀▀",
  "▀    ▀    ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀ ▀▀▀▀",
];

function wordmark(width: number): StyledText {
  if (width < 43) return styled([chunk("free", { fg: THEME.dim }), chunk("code", { fg: THEME.text, bold: true })]);
  return styled(LOGO.flatMap((row, i) => [
    chunk((i ? "\n" : "") + row.slice(0, 20), { fg: THEME.dim }),
    chunk(row.slice(20), { fg: THEME.text }),
  ]));
}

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

const DEFAULT_IDLE_HINT = "Enter send   shift+tab modes   ctrl+p commands";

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
  { label: "View changes", command: "/diff" },
  { label: "Show usage", command: "/usage" },
  { label: "Show context", command: "/context" },
  { label: "Toggle thinking", command: "/thinking" },
  { label: "Toggle sidebar", command: "/sidebar", key: "b" },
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

function chunk(text: string, style: { bg?: string; fg?: string; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean; strikethrough?: boolean } = {}): TextChunk {
  const out: TextChunk = { __isChunk: true, text };
  if (style.bg !== undefined) out.bg = rgba(style.bg);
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
  onSession: (title?: string) => void = () => {};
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
    this.onSession();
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

  clearView(): void {
    for (const entry of this.entries.splice(0)) {
      this.box.remove(entry);
      entry.destroyRecursively();
    }
    this.streamEntry = null;
    this.streamText = "";
    this.group = null;
    this.groups.length = 0;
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
    this.onSession(text);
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
  sidebar: TextRenderable;
  home: () => boolean;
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
    this.refreshChrome();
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

    const home = this.host.home();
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
    if (c.effort !== undefined && c.effort.length > 0 && (!home || c.effort !== "medium")) {
      first.push(chunk(" · ", { fg: THEME.faint }));
      first.push(chunk(`effort ${c.effort}`, { fg: THEME.dim }));
    }
    first.push(chunk(" · ", { fg: THEME.faint }));
    const pct = c.contextPercent;
    if (home) first.push(chunk("Anthropic", { fg: THEME.dim }));
    else first.push(
      chunk(pct === undefined ? "ctx –" : `ctx ${pct}%`, {
        fg: pct !== undefined && pct >= 70 ? THEME.yellow : THEME.dim,
      }),
    );
    if (!home && pct !== undefined && width >= 90) {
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
    const side = this.host.sidebar;
    side.content = styled([
      chunk("Context\n", { fg: THEME.text, bold: true }),
      chunk((pct ?? "–") + "% used\n" + (c.model ?? "…"), { fg: THEME.dim }),
      chunk("\n\nAccount\n", { fg: THEME.text, bold: true }),
      chunk(c.account || "not saved", { fg: THEME.dim }),
      chunk("\n\nWorkspace\n", { fg: THEME.text, bold: true }),
      chunk(c.workspaceRoot ?? "", { fg: THEME.dim }),
      chunk("\n\nPermissions\n", { fg: THEME.text, bold: true }),
      chunk(c.autoApprove ? "Shell auto-approved" : mode, { fg: modeColor }),
    ]);
    const line = truncateText(" " + bits.join(" · "), Math.max(0, width - 5));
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
      if (this.host.home() && this.hint === null && this.notice === null) {
        const width = Math.min(75, this.host.renderer.width - 4);
        const hints = width >= 47 ? "shift+tab modes   ctrl+p commands" : "ctrl+p commands";
        const space = Math.max(0, width - hints.length - 1);
        const path = this.chrome.workspaceRoot ?? "";
        const short = path.length <= space ? path : space > 4 ? "…" + path.slice(1 - space) : "";
        this.host.statusLine.content = styled([
          chunk(short.padEnd(space + 1), { fg: THEME.dim }),
          ...(width >= 47 ? [chunk("shift+tab", { fg: THEME.text }), chunk(" modes   ", { fg: THEME.dim })] : []),
          chunk("ctrl+p", { fg: THEME.text }), chunk(" commands", { fg: THEME.dim }),
        ]);
      } else this.host.statusLine.content = styled([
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
  toggleSidebar(): void;
  showPicker(title: string, query: string, rows: string[], index: number): void;
  suggest(rows: string[], index: number): void;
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
  onImmediateCommand: ((name: string, arg: string, line: string) => boolean) | null = null;
  private choices: string[] = [];
  private choiceIndex = -1;
  private leader = false;
  /** The text Tab just filled in; its list stays up until the text changes. */
  private completed: string | null = null;
  /** The @file suggestions behind the list, when that is what it shows. */
  private mentions: Choice[] = [];
  private looked = "";
  private secret = "";
  private closed = false;
  private taskStartedAt: number | null = null;
  /** True when the reader drives a background daemon session instead of a local agent. */
  remote = false;
  /** True while the background session is working; enables the idle-only shortcuts. */
  remoteBusy = false;
  /** User submissions and palette commands forwarded to the attached daemon session. */
  onRemoteInput: ((message: Record<string, unknown>) => void) | null = null;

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
      this.saveDraft();
      this.suggest();
    };

    ctx.renderer.keyInput.on("keypress", this.keyHandler);
    ctx.renderer.keyInput.on("paste", this.pasteHandler);
    ctx.composer.onSubmit = () => this.submitComposer();
    ctx.composer.onContentChange = this.contentChangeHandler;
    // Moving the caret into or out of a mention changes what is suggested.
    ctx.composer.onCursorChange = () => this.suggest();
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
    this.picking?.("cancel");
    this.setChoices([]);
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
    if (this.picking !== null) {
      this.picking("cancel");
      return;
    }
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
      // Cancelling the prompt is not the user discarding their text.
      this.draftId = null;
      this.ctx.clearComposer();
      this.history.reset();
      pending.resolve(null);
    }
  }

  private picking: ((key: string, typed?: string) => void) | null = null;
  readonly canPick = true;

  pick(title: string, items: readonly string[], selected = 0): Promise<number | null> {
    if (this.closed || this.modal !== null || this.picking !== null || items.length === 0) return Promise.resolve(null);
    this.setChoices([]);
    return new Promise((resolve) => {
      let index = Math.max(0, Math.min(items.length - 1, selected));
      let query = "";
      const all = items.map((label, id) => ({ label, id }));
      let matches = all;
      const draw = () => this.ctx.showPicker(title, query, matches.map((item) => item.label), index);
      this.picking = (key, typed) => {
        if (key === "up" || key === "down" || key === "pageup" || key === "pagedown") {
          index = pickerStep(index, key, matches.length);
        } else if (key === "escape" || key === "cancel" || key === "return" || key === "kpenter") {
          const cancel = key === "escape" || key === "cancel";
          if (!cancel && !matches[index]) return;
          this.picking = null;
          this.ctx.hideModal();
          resolve(cancel ? null : matches[index]!.id);
          return;
        } else if (key === "backspace" || typed) {
          query = key === "backspace" ? Array.from(query).slice(0, -1).join("") : query + typed;
          const terms = query.toLowerCase().trim().split(/\s+/);
          matches = all.filter(({ label }) => terms.every((term) => label.toLowerCase().includes(term)));
          index = 0;
        }
        draw();
      };
      this.ctx.blurInputs();
      draw();
    });
  }

  refreshMenus(): void {
    this.picking?.("resize");
    if (this.choices.length) this.ctx.suggest(this.choices, Math.max(0, this.choiceIndex));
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
    this.ctx.composer.onCursorChange = undefined;
    this.ctx.modalInput.off("enter", this.modalEnterHandler);
    this.ctx.shutdown();
  }

  private drafts: DraftStore | null = null;
  private draftId: string | null = null;
  /** History text shown by Up/Down; it is not a draft until edited. */
  private recalled: string | null = null;

  private draftChat: DraftChat | null = null;

  /** Show and keep the unsent text of `chat`. */
  useDraft(drafts: DraftStore, chat: DraftChat): void {
    const key = draftKey(chat);
    const before = this.draftChat;
    this.draftChat = chat;
    if (this.closed || key === this.draftId) return;
    const previous = this.draftId;
    this.drafts = drafts;
    this.draftId = key;
    const typed = this.ctx.composer.plainText;
    // Text typed before the chat was named, or while this chat was first saved, moves with it.
    const sameChat = before !== null && before.sessionId === chat.sessionId && !before.saved;
    if (typed.length > 0 && (previous === null || sameChat)) {
      if (previous !== null) drafts.set(previous, "");
      drafts.set(key, typed);
      return;
    }
    const saved = drafts.get(key);
    if (saved.length > 0 || typed.length > 0) this.ctx.setComposerText(saved);
  }

  private saveDraft(): void {
    if (this.draftId === null) return;
    const text = this.ctx.composer.plainText;
    if (text === this.recalled) return;
    this.recalled = null;
    this.drafts?.set(this.draftId, text);
  }

  getHistory(): string[] {
    return this.history.all();
  }

  /** Replace the history (e.g. from the attached daemon session's `hello` event). */
  seedHistory(entries: readonly string[]): void {
    this.history.seed(entries);
  }

  /** Track whether the background session is working (for keyboard shortcuts). */
  setRemoteBusy(busy: boolean): void {
    this.remoteBusy = busy;
  }

  private remoteQueued = 0;

  /** Messages the background session reported as queued behind its running task. */
  setRemoteQueued(count: number): void {
    this.remoteQueued = Math.max(0, count);
    this.ctx.render();
  }

  /**
   * Cancel a modal or picker the daemon opened once the daemon says it closed
   * (or on Ctrl+C when it is cancellable). Returns true when something was open.
   */
  cancelRemotePrompt(): boolean {
    if (this.picking !== null) {
      this.cancelPending();
      return true;
    }
    if (this.modal !== null && this.modal.opts.escape === "cancel") {
      this.cancelPending();
      return true;
    }
    return false;
  }

  // ---- composer / history ---------------------------------------------------

  private submitComposer(): void {
    if (this.closed || this.modal || this.picking) return;
    const text = this.ctx.composer.plainText.replace(/\r/g, "");
    this.recalled = null;
    this.setChoices([]);
    if (text.trim() === "/sidebar") {
      this.ctx.clearComposer();
      this.ctx.toggleSidebar();
      return;
    }
    if (text.trim().length === 0) {
      this.ctx.clearComposer();
      this.history.reset();
      return;
    }
    this.ctx.clearComposer();
    this.history.push(text);

    if (this.remote) {
      // The daemon session echoes user messages and reports busy/idle itself.
      this.onRemoteInput?.({ type: "submit", text });
      return;
    }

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
    // No question is waiting (a turn is running): management commands can run now.
    if (this.onImmediateCommand !== null) {
      const parsed = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
      if (parsed !== null && this.onImmediateCommand((parsed[1] ?? "").toLowerCase(), (parsed[2] ?? "").trim(), text)) {
        this.ctx.transcript.addUser(text);
        return;
      }
    }
    // Queue everything else FIFO and echo now.
    this.queue.push(text);
    this.ctx.transcript.addUser(text);
  }

  /** Show what Tab would offer while a /command or @file is being typed. */
  private suggest(): void {
    if (this.closed || this.modal !== null || this.picking) return;
    const text = this.ctx.composer.plainText;
    const cursor = this.caret();
    const key = cursor + " " + text;
    if (key === this.looked) return;
    this.looked = key;
    if (text === this.completed) return;
    this.completed = null;
    const result = this.completer?.(text, cursor) ?? null;
    if (result?.choices) {
      this.setMentions(result.choices);
      return;
    }
    if (!result || result.candidates.length || result.line.trim() === text) {
      this.setChoices(result?.candidates ?? []);
      return;
    }
    const mention = /(?:^|\s)@(?:"[^"]*|[^\s"]*)$/.exec(text);
    const value = result.line.slice(mention ? mention.index + mention[0].indexOf("@") + 1 : 0).trim().replace(/^"|"$/g, "");
    this.setChoices([value]);
  }

  /** The caret as an index into the composer's text. */
  private caret(): number {
    const composer = this.ctx.composer;
    return composer.getTextRange(0, composer.cursorOffset).length;
  }

  private lookUp(): Completion | null {
    return this.completer?.(this.ctx.composer.plainText, this.caret()) ?? null;
  }

  private setMentions(mentions: Choice[]): void {
    this.setChoices(mentions.map((choice) => choice.label));
    this.mentions = mentions;
  }

  private setLine(line: string, cursor = line.length): void {
    const composer = this.ctx.composer;
    if (cursor < line.length) {
      // Offsets count screen cells, so measure the part before the caret by placing it alone.
      this.ctx.setComposerText(line.slice(0, cursor));
      const offset = composer.cursorOffset;
      this.ctx.setComposerText(line);
      composer.cursorOffset = offset;
    } else this.ctx.setComposerText(line);
  }

  private setChoices(choices: string[]): void {
    this.mentions = [];
    if (!choices.length && !this.choices.length) return;
    this.choices = choices.filter((value) => !value.startsWith("… +"));
    this.choiceIndex = -1;
    this.ctx.suggest(this.choices, 0);
  }

  private acceptChoice(): void {
    const value = this.choices[Math.max(0, this.choiceIndex)];
    if (!value) return;
    if (this.mentions.length) {
      const choice = this.lookUp()?.choices?.find((c) => c.label === value);
      this.setChoices([]);
      if (choice) this.setLine(choice.line, choice.cursor);
      return;
    }
    const line = this.ctx.composer.plainText;
    const dir = value.endsWith("/");
    const quoted = /\s/.test(value) || /@"[^"]*$/.test(line);
    const path = quoted ? '"' + value + (dir ? "" : '"') : value;
    const mention = /(?:^|\s)@(?:"[^"]*|[^\s"]*)$/.exec(line);
    const next = mention ? line.slice(0, mention.index + mention[0].indexOf("@") + 1) + path : value;
    this.setChoices([]);
    this.ctx.setComposerText(next + (dir ? "" : " "));
  }

  /** Run a palette command as if it had been typed; only while the prompt is free. */
  private runCommand(command: string): void {
    if (command === "/sidebar") {
      this.ctx.toggleSidebar();
      return;
    }
    if (this.remote) {
      if (!this.remoteBusy) this.onRemoteInput?.({ type: "submit", text: command, silent: true });
      return;
    }
    const pending = this.pendingMain;
    if (pending === null) return;
    this.pendingMain = null;
    this.ctx.transcript.addUser(command);
    this.taskStartedAt = Date.now();
    this.ctx.ui.taskStarted();
    pending.resolve(command);
  }

  private async openPalette(): Promise<void> {
    this.setChoices([]);
    const labels = PALETTE.map((p) => p.label.padEnd(24) + (p.key === undefined ? p.command : "ctrl+x " + p.key));
    const index = await this.pick("Commands", labels);
    const chosen = index === null ? undefined : PALETTE[index];
    if (chosen !== undefined) this.runCommand(chosen.command);
  }

  private complete(): void {
    const result = this.lookUp();
    if (result === null) return;
    this.completed = result.line;
    this.setLine(result.line, result.cursor);
    if (result.choices && result.candidates.length) this.setMentions(this.lookUp()?.choices ?? []);
    else this.setChoices(result.candidates);
  }

  private historyStep(direction: -1 | 1): void {
    const current = this.ctx.composer.plainText;
    const next = direction === -1 ? this.history.prev(current) : this.history.next();
    if (next === null) return;
    this.recalled = next;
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

  /** True when the prompt is free for palette commands (local pending main, or remote idle). */
  private get promptFree(): boolean {
    return this.pendingMain !== null || (this.remote && !this.remoteBusy);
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
      const typed = !ctrl && !meta && !key.super && /^[^\x00-\x1f\x7f]$/u.test(key.sequence) ? key.sequence : "";
      this.picking(ctrl && (name === "c" || name === "d") ? "cancel" : name, typed);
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
      if (this.choices.length && !this.modal) this.setChoices([]);
      else if (this.leader) { this.leader = false; this.ctx.ui.setHint(null); }
      else this.handleEscape();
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

    if (this.choices.length && !ctrl && !meta && !shift) {
      if (name === "up" || name === "down") {
        key.preventDefault();
        key.stopPropagation();
        this.choiceIndex = pickerStep(Math.max(0, this.choiceIndex), name, this.choices.length);
        this.ctx.suggest(this.choices, this.choiceIndex);
        return;
      }
      if (name === "tab" || ((name === "return" || name === "kpenter") && (this.choiceIndex >= 0 || this.ctx.composer.plainText === "/"))) {
        key.preventDefault();
        key.stopPropagation();
        if (name === "tab" && this.choiceIndex < 0 && this.lookUp()?.line !== this.ctx.composer.plainText) this.complete();
        else this.acceptChoice();
        return;
      }
    }
    if (name === "tab" && !ctrl && !meta) {
      key.preventDefault();
      key.stopPropagation();
      if (shift || !this.lookUp()) {
        this.setChoices([]);
        this.onCycleMode?.();
      } else this.complete();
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
    if (ctrl && !meta && name === "x" && this.promptFree) {
      key.preventDefault();
      key.stopPropagation();
      this.leader = true;
      this.ctx.ui.setHint("ctrl+x: b sidebar · m model · l sessions · n new · u undo · r redo · c compact · q exit");
      return;
    }
    if (ctrl && !meta && name === "p") {
      key.preventDefault();
      key.stopPropagation();
      if (this.promptFree) void this.openPalette();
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
    if (ctrl && !meta && name === "d" && this.promptFree && this.ctx.composer.plainText.length === 0) {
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
    if (this.picking) {
      event.preventDefault();
      event.stopPropagation();
      this.picking("paste", new TextDecoder().decode(event.bytes).replace(/[\x00-\x1f\x7f]/g, ""));
      return;
    }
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
    return this.remote ? this.remoteQueued : this.queue.length;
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
  showHome(): void;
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
    id: "raptor-root",
    width: "100%",
    height: "100%",
    flexDirection: "column",
    justifyContent: "center",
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
    alignSelf: "center",
    width: "100%",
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
  const base = new TextRenderable(renderer, { height: 1, wrapMode: "none" });
  footer.add(base);
  footer.add(statusLine);
  const logo = new TextRenderable(renderer, { alignSelf: "center", marginBottom: 2, wrapMode: "none" });
  const sidebarBox = new BoxRenderable(renderer, {
    width: 33, padding: 2, backgroundColor: THEME.panel, flexDirection: "column",
  });
  const sessionTitle = new TextRenderable(renderer, { height: 2, marginBottom: 2, wrapMode: "word" });
  const sidebar = new TextRenderable(renderer, { wrapMode: "word" });
  sidebarBox.add(sessionTitle);
  sidebarBox.add(sidebar);
  const surface = new BoxRenderable(renderer, { width: "100%", height: "100%", flexDirection: "row" });
  const version = new TextRenderable(renderer, {
    position: "absolute", bottom: 1, right: 2, height: 1,
    content: styled([chunk(options.version ?? "", { fg: THEME.dim })]),
  });
  let home = true;
  let sidebarOverride: boolean | undefined;
  let title = "";
  const layout = (): void => {
    const wide = renderer.width >= 120 && renderer.height >= 22;
    sidebarBox.visible = !home && renderer.width >= 85 && renderer.height >= 18 && (sidebarOverride ?? wide);
    root.width = Math.max(1, renderer.width - (sidebarBox.visible ? 33 : 0));
    transcriptBox.visible = !home;
    logo.visible = home && renderer.height >= 15;
    logo.content = wordmark(renderer.width);
    footer.width = home ? Math.min(renderer.width, 79) : "100%";
    version.visible = home && renderer.height >= 18;
    headerLine2.visible = !home && !sidebarBox.visible;
    composerMarker.visible = !home;
    base.content = styled([chunk("╹", { fg: THEME.secondary }), chunk("▀".repeat(Math.max(0, renderer.width - 5)), { fg: THEME.element })]);
  };

  const suggestions = new TextRenderable(renderer, {
    position: "absolute", left: 2, bottom: 6, zIndex: 4, visible: false,
    bg: THEME.panel, wrapMode: "none",
  });
  footer.add(suggestions);
  const dialog = new TextRenderable(renderer, {
    position: "absolute", zIndex: 10, visible: false, bg: THEME.panel, wrapMode: "none",
  });
  surface.add(dialog);
  const menuRows = (rows: string[], index: number, width: number, count: number): TextChunk[] => {
    const start = Math.max(0, Math.min(index - Math.floor(count / 2), rows.length - count));
    return rows.slice(start, start + count).map((item, i) => {
      const selected = start + i === index;
      const line = (selected ? "› " : "  ") + item.replace(/[\x00-\x1f\x7f]/g, " ");
      return chunk((i ? "\n" : "") + truncateText(line, width).padEnd(width), selected
        ? { fg: THEME.bg, bg: THEME.accent, bold: true } : { fg: THEME.text });
    });
  };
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

  root.add(logo);
  root.add(transcriptBox);
  root.add(footer);
  root.add(headerLine2);
  root.add(version);
  surface.add(root);
  surface.add(sidebarBox);
  renderer.root.add(surface);
  layout();

  const transcript = new Transcript(renderer, transcriptBox, options.maxTranscriptEntries ?? MAX_TRANSCRIPT_ENTRIES);
  transcript.toolsExpanded = options.verbose === true;
  transcript.onSession = (text) => {
    if (!title && text && !text.startsWith("/")) {
      title = text.trim().split("\n")[0] ?? "";
      sessionTitle.content = styled([chunk(truncateText(title, 54), { fg: THEME.text, bold: true })]);
    }
    if (!home) return;
    home = false;
    layout();
    ui.refreshChrome();
  };

  const ui = new TuiUi(
    {
      transcript,
      sidebar,
      home: () => home,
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
    toggleSidebar: () => {
      sidebarOverride = !sidebarBox.visible;
      layout();
      ui.refreshChrome();
    },
    suggest: (rows, index) => {
      suggestions.visible = rows.length > 0;
      const width = Math.max(1, (home ? Math.min(renderer.width, 79) : root.width) - 4);
      suggestions.width = width;
      suggestions.bottom = 5 + Math.max(1, composer.height);
      const labels = rows.map((item) => {
        const command = PALETTE.find((entry) => entry.command === item);
        return command ? item.padEnd(18) + command.label : item;
      });
      suggestions.content = styled(menuRows(labels, index, width, Math.max(1, Math.min(10, footer.y || renderer.height - 7))));
      renderer.requestRender();
    },
    showPicker: (title, query, rows, index) => {
      modalVisible = true;
      dialog.visible = true;
      const width = Math.max(12, Math.min(64, renderer.width - 4));
      const count = Math.max(1, Math.min(10, renderer.height - 6));
      dialog.width = width;
      dialog.left = Math.max(0, Math.floor((renderer.width - width) / 2));
      dialog.top = Math.max(0, Math.floor((renderer.height - Math.min(count, Math.max(rows.length, 1)) - 4) / 2));
      const search = query || "Search " + title.toLowerCase();
      dialog.content = styled([
        chunk("\n  " + truncateText(search, width - 9).padEnd(width - 7), { fg: query ? THEME.text : THEME.dim }),
        chunk("esc\n\n", { fg: THEME.dim }),
        ...(rows.length ? menuRows(rows, index, width, count) : [chunk("  No matches", { fg: THEME.dim })]),
        chunk("\n ", { fg: THEME.dim }),
      ]);
      renderer.requestRender();
    },
    hideModal: () => {
      if (!modalVisible) return;
      modalVisible = false;
      dialog.visible = false;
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
    layout();
    reader.refreshMenus();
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
    showHome: () => {
      transcript.clearView();
      title = "";
      sessionTitle.content = "";
      home = true;
      layout();
      ui.refreshChrome();
    },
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
      renderer.setTerminalTitle(options.title ?? "raptor");
    } catch {
      // Setting the window title is cosmetic.
    }
    return app;
  } catch (err) {
    renderer.destroy();
    throw err;
  }
}
