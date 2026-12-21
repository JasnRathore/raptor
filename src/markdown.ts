/**
 * A small Markdown-to-ANSI renderer for streamed replies: headings, emphasis, inline code, links,
 * lists, quotes, code fences and tables. Anything it does not recognise passes through unchanged.
 */
import type picocolors from "picocolors";
import { stripAnsi } from "./tui-core.js";

type Colors = ReturnType<typeof picocolors.createColors>;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|(\s*:?-+:?\s*\|)+\s*$/;

function inline(text: string, c: Colors): string {
  // Code spans are split out first so nothing inside them is treated as markup.
  return text
    .split(/(`[^`]+`)/)
    .map((part, i) => {
      if (i % 2 === 1) return c.cyan(part.slice(1, -1));
      return part
        .replace(/(?<![\w*/\\])\*\*(?![\s*/])(.+?)(?<![\s*/])\*\*(?![\w*/])/g, (_m, s: string) => c.bold(s))
        .replace(/(?<![\w*/\\])\*(?![\s*/.])([^*]+?)(?<![\s*/])\*(?![\w*/.])/g, (_m, s: string) => c.italic(s))
        .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => `${c.underline(label)} ${c.dim(`(${url})`)}`);
    })
    .join("");
}

function block(line: string, c: Colors): string {
  const heading = /^(#{1,6})\s+(.*)$/.exec(line);
  if (heading) return c.bold(c.cyan(inline(heading[2] as string, c)));
  if (/^ {0,3}([-*_])( *\1){2,}\s*$/.test(line)) return c.dim("─".repeat(40));
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
  if (bullet) return `${bullet[1]}${c.dim("•")} ${inline(bullet[2] as string, c)}`;
  const quote = /^\s*>\s?(.*)$/.exec(line);
  if (quote) return `${c.dim("│")} ${c.dim(inline(quote[1] as string, c))}`;
  return inline(line, c);
}

function table(rows: string[], c: Colors, width: number): string {
  if (rows.length < 2 || !TABLE_RULE.test(rows[1] as string)) return rows.map((r) => block(r, c)).join("\n");
  const cells = rows
    .filter((_r, i) => i !== 1)
    .map((r) => r.trim().slice(1, -1).split(/(?<!\\)\|/).map((cell) => inline(cell.trim().replace(/\\\|/g, "|"), c)));
  const size = (cell: string): number => Array.from(stripAnsi(cell)).length;
  const columns = Math.max(...cells.map((r) => r.length));
  const widths = Array.from({ length: columns }, (_v, i) => Math.max(1, ...cells.map((r) => size(r[i] ?? ""))));
  // Too wide to line up: the source is easier to read than a wrapped grid.
  if (widths.reduce((a, b) => a + b + 3, 0) > width) return rows.map((r) => inline(r, c)).join("\n");
  const row = (r: string[], head: boolean): string =>
    widths
      .map((w, i) => {
        const cell = r[i] ?? "";
        return (head ? c.bold(cell) : cell) + " ".repeat(w - size(cell));
      })
      .join(c.dim(" │ "))
      .trimEnd();
  const rule = c.dim(widths.map((w) => "─".repeat(w)).join("─┼─"));
  return [row(cells[0] as string[], true), rule, ...cells.slice(1).map((r) => row(r, false))].join("\n");
}

/** Renders text as it streams in: push() returns whatever is safe to print so far. */
export class MarkdownStream {
  private line = "";
  /** True once part of the current line has been printed. */
  private started = false;
  private fence: string | null = null;
  private rows: string[] = [];

  constructor(
    private readonly c: Colors,
    private readonly width = 100,
  ) {}

  push(delta: string): string {
    let out = "";
    const parts = delta.split("\n");
    for (let i = 0; i < parts.length; i++) {
      this.line += (parts[i] as string).replace(/\r/g, "");
      if (i < parts.length - 1) out += this.endLine("\n");
    }
    return out + this.words();
  }

  /** Print everything still held back. */
  flush(): string {
    let out = this.line !== "" || this.started ? this.endLine("") : "";
    if (this.rows.length > 0) out += this.takeTable();
    return out;
  }

  private takeTable(): string {
    const out = table(this.rows, this.c, this.width);
    this.rows = [];
    return out;
  }

  private endLine(end: string): string {
    const line = this.line;
    const started = this.started;
    this.line = "";
    this.started = false;
    if (started) return inline(line, this.c) + end;
    if (this.fence === null && TABLE_ROW.test(line)) {
      this.rows.push(line);
      return "";
    }
    const before = this.rows.length > 0 ? this.takeTable() + "\n" : "";
    const fence = FENCE.exec(line)?.[1];
    if (this.fence !== null) {
      const closes = fence !== undefined && fence.startsWith(this.fence) && line.trim() === fence;
      if (closes) this.fence = null;
      return before + (closes ? this.c.dim(line) : this.c.yellow(line)) + end;
    }
    if (fence !== undefined) {
      this.fence = fence;
      return before + this.c.dim(line) + end;
    }
    return before + block(line, this.c) + end;
  }

  /** Release whole words of a plain paragraph, so long lines still appear as they arrive. */
  private words(): string {
    if (this.fence !== null || this.rows.length > 0) return "";
    // Lines that may turn out to be a heading, list, table, quote, rule or fence wait for the newline.
    if (!this.started && !/^[A-Za-z("'][\s\S]/.test(this.line)) return "";
    const cut = this.line.lastIndexOf(" ");
    if (cut < 0) return "";
    const ready = this.line.slice(0, cut + 1);
    // Keep waiting while a code span, emphasis or link is still open.
    const bare = ready.replace(/`[^`]*`/g, "");
    if (bare.includes("`") || (bare.match(/\*+/g)?.length ?? 0) % 2 !== 0 || /\[[^\]]*$|\]\([^)]*$/.test(bare)) return "";
    this.line = this.line.slice(cut + 1);
    this.started = true;
    return inline(ready, this.c);
  }
}

export function renderMarkdown(text: string, c: Colors, width?: number): string {
  const stream = new MarkdownStream(c, width);
  return stream.push(text) + stream.flush();
}
