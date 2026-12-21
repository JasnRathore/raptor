/**
 * Pure helpers for the OpenTUI front end: ANSI SGR parsing (the base Ui emits
 * picocolors escapes), input history navigation and small formatting utilities.
 * No OpenTUI imports live here so plain Node tests can cover the logic.
 */

export type AnsiColor =
  | "black"
  | "red"
  | "green"
  | "yellow"
  | "blue"
  | "magenta"
  | "cyan"
  | "white"
  | "gray"
  | "brightRed"
  | "brightGreen"
  | "brightYellow"
  | "brightBlue"
  | "brightMagenta"
  | "brightCyan"
  | "brightWhite";

export interface AnsiRun {
  text: string;
  fg?: AnsiColor;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
  strikethrough?: boolean;
}

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

const ANSI_SOURCE = String.raw`\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]`;

const FG_COLORS: readonly AnsiColor[] = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
const BRIGHT_COLORS: readonly AnsiColor[] = [
  "gray",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
];

/** Remove ANSI escape sequences and carriage returns, leaving plain text. */
export function stripAnsi(text: string): string {
  return text.replace(new RegExp(ANSI_SOURCE, "g"), "").replace(/\r/g, "");
}

/**
 * Split text containing SGR colour/style escapes (as emitted by picocolors or
 * `Ui`) into runs with a small set of named colours and style flags. Unknown
 * escape sequences are dropped; newlines and tabs pass through unchanged.
 */
export function parseAnsi(text: string): AnsiRun[] {
  const runs: AnsiRun[] = [];
  let fg: AnsiColor | undefined;
  let bold = false;
  let dim = false;
  let italic = false;
  let underline = false;
  let inverse = false;
  let strike = false;

  const styleKey = (): string =>
    `${fg ?? ""}|${bold ? 1 : 0}${dim ? 1 : 0}${italic ? 1 : 0}${underline ? 1 : 0}${inverse ? 1 : 0}${strike ? 1 : 0}`;

  const push = (chunk: string): void => {
    const normalized = chunk.replace(/\r/g, "");
    if (normalized.length === 0) return;
    const key = styleKey();
    const last = runs[runs.length - 1];
    if (last !== undefined && runStyleKey(last) === key) {
      last.text += normalized;
      return;
    }
    const run: AnsiRun = { text: normalized };
    if (fg !== undefined) run.fg = fg;
    if (bold) run.bold = true;
    if (dim) run.dim = true;
    if (italic) run.italic = true;
    if (underline) run.underline = true;
    if (inverse) run.inverse = true;
    if (strike) run.strikethrough = true;
    runs.push(run);
  };

  const applySgr = (params: string): void => {
    const codes = params.length === 0 ? [0] : params.split(";").map((part) => (part.length === 0 ? 0 : Number(part)));
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i] ?? 0;
      if (code === 0) {
        fg = undefined;
        bold = dim = italic = underline = inverse = strike = false;
      } else if (code === 1) bold = true;
      else if (code === 2) dim = true;
      else if (code === 3) italic = true;
      else if (code === 4) underline = true;
      else if (code === 7) inverse = true;
      else if (code === 9) strike = true;
      else if (code === 21 || code === 22) {
        bold = false;
        dim = false;
      } else if (code === 23) italic = false;
      else if (code === 24) underline = false;
      else if (code === 27) inverse = false;
      else if (code === 29) strike = false;
      else if (code >= 30 && code <= 37) fg = FG_COLORS[code - 30];
      else if (code === 39) fg = undefined;
      else if (code >= 90 && code <= 97) fg = BRIGHT_COLORS[code - 90];
      else if (code === 38 || code === 48) {
        // Extended colour: skip its parameters (38;5;n or 38;2;r;g;b).
        const mode = codes[i + 1];
        if (mode === 5) i += 2;
        else if (mode === 2) i += 4;
      }
    }
  };

  const pattern = new RegExp(ANSI_SOURCE, "g");
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) push(text.slice(lastIndex, match.index));
    lastIndex = match.index + match[0].length;
    const sequence = match[0];
    if (sequence.startsWith("\x1b[")) {
      const csi = /^\x1b\[([0-9;?]*)([@-~])$/.exec(sequence);
      if (csi !== null && csi[2] === "m" && !(csi[1] ?? "").includes("?")) applySgr(csi[1] ?? "");
    }
  }
  if (lastIndex < text.length) push(text.slice(lastIndex));
  return runs;
}

function runStyleKey(run: Omit<AnsiRun, "text">): string {
  return `${run.fg ?? ""}|${run.bold ? 1 : 0}${run.dim ? 1 : 0}${run.italic ? 1 : 0}${run.underline ? 1 : 0}${run.inverse ? 1 : 0}${run.strikethrough ? 1 : 0}`;
}

export const MAX_HISTORY = 500;

/**
 * Input history with a saved draft: `prev()`/`next()` walk oldest-first
 * entries while keeping whatever the user had typed before browsing.
 */
export class InputHistory {
  private entries: string[] = [];
  private index = -1;
  private draft = "";

  constructor(initial: readonly string[] = []) {
    this.seed(initial);
  }

  /** Replace the history (oldest first); blank entries are dropped. */
  seed(entries: readonly string[]): void {
    this.entries = entries.filter((entry) => entry.trim().length > 0).slice(-MAX_HISTORY);
    this.reset();
  }

  /** Record a submitted entry (ignores blanks and immediate duplicates). */
  push(entry: string): void {
    this.reset();
    if (entry.trim().length === 0) return;
    if (this.entries[this.entries.length - 1] === entry) return;
    this.entries.push(entry);
    if (this.entries.length > MAX_HISTORY) this.entries.splice(0, this.entries.length - MAX_HISTORY);
  }

  /** All entries, oldest first. */
  all(): string[] {
    return [...this.entries];
  }

  get length(): number {
    return this.entries.length;
  }

  /** True while browsing (until `reset()` or walking past the newest entry). */
  get navigating(): boolean {
    return this.index !== -1;
  }

  /** Step to an older entry; `current` becomes the draft that `next()` restores. */
  prev(current: string): string | null {
    if (this.entries.length === 0) return null;
    if (this.index === -1) {
      this.draft = current;
      this.index = this.entries.length - 1;
      return this.entries[this.index] ?? null;
    }
    if (this.index > 0) this.index--;
    return this.entries[this.index] ?? null;
  }

  /** Step to a newer entry, or back to the saved draft past the newest. */
  next(): string | null {
    if (this.index === -1) return null;
    if (this.index < this.entries.length - 1) {
      this.index++;
      return this.entries[this.index] ?? null;
    }
    this.index = -1;
    const draft = this.draft;
    this.draft = "";
    return draft;
  }

  /** Stop browsing (the draft is discarded). */
  reset(): void {
    this.index = -1;
    this.draft = "";
  }
}

/** Shorten `text` to at most `max` characters, ending in an ellipsis when cut. */
export function truncateText(text: string, max: number): string {
  if (max <= 0) return "";
  if (text.length <= max) return text;
  if (max === 1) return "…";
  return text.slice(0, max - 1) + "…";
}

/** Bullets used to display a hidden secret of `value` (one per code point). */
export function maskText(value: string, bullet = "•"): string {
  return bullet.repeat(Array.from(value).length);
}
