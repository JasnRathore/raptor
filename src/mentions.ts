import { promises as fsp } from "node:fs";
import path from "node:path";
import { resolveRealInWorkspace } from "./tools/fsutil.js";

/**
 * `@file` mentions in user messages.
 *
 * A token like `@src/foo.ts` or `@"docs/my notes.md"` at the start of the
 * message or after whitespace is replaced with an `<attached_file path="...">`
 * block containing the file's text, so the model sees it without having to
 * call a tool. Mentions that do not resolve to a readable file in the
 * workspace are left as typed (missing files silently; problem files with a
 * warning).
 */

export interface MentionedFile {
  /** Path relative to the workspace, with forward slashes. */
  path: string;
  /** Lines included in the block. */
  lines: number;
  /** Total lines in the file (before truncation). */
  totalLines: number;
  truncated: boolean;
  chars: number;
}

export interface MentionExpansion {
  text: string;
  included: MentionedFile[];
  warnings: string[];
}

export interface MentionOptions {
  workspaceRoot: string;
  /** Files larger than this are not attached. Default 1 MB. */
  maxFileBytes?: number;
  /** Lines per file before truncation. Default 2000. */
  maxLinesPerFile?: number;
  /** Characters per file before truncation. Default 100,000. */
  maxCharsPerFile?: number;
  /** Total attached characters allowed in one message. Default 200,000. */
  maxTotalChars?: number;
}

const MENTION_RE = /(^|\s)@(?:"([^"\n]+)"(#\d+(?:-\d*)?)?|([^\s]+))/g;
const RANGE_RE = /#(\d+)(-(\d*))?$/;
const DEFAULT_MAX_FILE_BYTES = 1_000_000;
const DEFAULT_MAX_LINES = 2000;
const DEFAULT_MAX_CHARS = 100_000;
const DEFAULT_MAX_TOTAL_CHARS = 200_000;

function escapeAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Keep file content from closing or opening the wrapper tag. */
export function escapeAttachedContent(content: string): string {
  return content.replace(/<(\/?)(attached_file)/gi, "&lt;$1$2");
}

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  const body = text.endsWith("\n") ? text.slice(0, -1) : text;
  return body.split("\n").length;
}

type Resolved =
  | { kind: "ok"; rel: string; abs: string }
  | { kind: "missing" }
  | { kind: "skip"; warning: string };

async function resolveMention(root: string, token: string): Promise<Resolved> {
  const abs = path.resolve(root, token);
  const rel = path.relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    return { kind: "skip", warning: "Not attaching @" + token + ": it is outside the workspace." };
  }
  let real: string;
  try {
    real = await resolveRealInWorkspace(root, abs, "@file", token);
  } catch (err) {
    return { kind: "skip", warning: "Not attaching @" + token + ": " + (err instanceof Error ? err.message : String(err)) };
  }
  let stat: import("node:fs").Stats;
  try {
    stat = await fsp.stat(real);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as NodeJS.ErrnoException).code === "ENOTDIR") return { kind: "missing" };
    return { kind: "skip", warning: "Not attaching @" + token + ": " + (err instanceof Error ? err.message : String(err)) };
  }
  if (!stat.isFile()) {
    return { kind: "skip", warning: "Not attaching @" + token + ": it is not a regular file." };
  }
  return { kind: "ok", rel: rel.split(path.sep).join("/"), abs: real };
}

/**
 * Replace `@file` mentions in a user message with attached file contents.
 * Never throws: unreadable files become warnings and stay as typed text.
 */
export async function expandFileMentions(input: string, options: MentionOptions): Promise<MentionExpansion> {
  const root = path.resolve(options.workspaceRoot);
  const maxBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxLines = options.maxLinesPerFile ?? DEFAULT_MAX_LINES;
  const maxChars = options.maxCharsPerFile ?? DEFAULT_MAX_CHARS;
  const maxTotal = options.maxTotalChars ?? DEFAULT_MAX_TOTAL_CHARS;
  const included: MentionedFile[] = [];
  const warnings: string[] = [];
  let out = "";
  let last = 0;
  let totalChars = 0;
  let budgetWarned = false;

  const re = new RegExp(MENTION_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    const lead = match[1] ?? "";
    const rawToken = match[2] ?? match[4] ?? "";
    let token = rawToken.trim();
    if (token.length === 0) continue;
    let range = match[3] === undefined ? null : RANGE_RE.exec(match[3]);
    let resolved = await resolveMention(root, token);
    // "file#10-20" picks lines, unless a file is really named that.
    if (resolved.kind === "missing" && range === null && match[4] !== undefined) {
      range = RANGE_RE.exec(token);
      if (range !== null) {
        token = token.slice(0, range.index);
        resolved = await resolveMention(root, token);
      }
    }
    if (resolved.kind === "missing") continue;
    if (resolved.kind === "skip") {
      warnings.push(resolved.warning);
      continue;
    }

    let stat: import("node:fs").Stats;
    try {
      stat = await fsp.stat(resolved.abs);
    } catch {
      continue;
    }
    if (stat.size > maxBytes) {
      warnings.push(
        "Not attaching @" + token + ": it is " + Math.ceil(stat.size / 1024) + " KB (limit " + Math.floor(maxBytes / 1024) + " KB); read it with tools.fs instead.",
      );
      continue;
    }
    let raw: Buffer;
    try {
      raw = await fsp.readFile(resolved.abs);
    } catch (err) {
      warnings.push("Not attaching @" + token + ": " + (err instanceof Error ? err.message : String(err)));
      continue;
    }
    if (raw.subarray(0, Math.min(raw.length, 8192)).includes(0)) {
      warnings.push(
        "Not attaching @" + token + ": it looks like a binary file (use /attach or --attach to send it as a native claude.ai attachment).",
      );
      continue;
    }
    let content = raw.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const totalLines = lineCount(content);
    let truncated = false;
    let lines = content.split("\n");
    let span = "";
    let wanted = totalLines;
    if (range !== null) {
      const first = Math.max(1, Number(range[1]));
      const end = range[2] === undefined ? first : range[3] ? Number(range[3]) : totalLines;
      const final = Math.min(totalLines, end);
      if (first > final) {
        warnings.push("Not attaching @" + token + range[0] + ": the file has " + totalLines + " lines.");
        continue;
      }
      lines = lines.slice(first - 1, final);
      content = lines.join("\n");
      wanted = lines.length;
      span = ' lines="' + first + "-" + final + '"';
    }
    if (wanted > maxLines) {
      // Keep the first maxLines lines.
      content = lines.slice(0, maxLines).join("\n");
      truncated = true;
    }
    if (content.length > maxChars) {
      content = content.slice(0, maxChars);
      truncated = true;
    }
    const includedLines = truncated ? lineCount(content) : wanted;
    let body = content;
    if (truncated) {
      const note = "[truncated: showing " + includedLines + " of " + wanted + " lines]\n";
      if (body.length > 0 && !body.endsWith("\n")) body += "\n";
      body += note;
    } else if (body.length > 0 && !body.endsWith("\n")) {
      body += "\n";
    }
    const block = '<attached_file path="' + escapeAttr(resolved.rel) + '"' + span + '>\n' + escapeAttachedContent(body) + "</attached_file>";

    if (totalChars + block.length > maxTotal) {
      if (!budgetWarned) {
        warnings.push("Not attaching the remaining file mentions: the message already has " + totalChars + " characters of attached files.");
        budgetWarned = true;
      }
      continue;
    }

    const start = match.index + lead.length;
    out += input.slice(last, start) + block;
    last = match.index + match[0].length;
    totalChars += block.length;
    included.push({ path: resolved.rel, lines: includedLines, totalLines, truncated, chars: content.length });
  }
  out += input.slice(last);
  return { text: out, included, warnings };
}
