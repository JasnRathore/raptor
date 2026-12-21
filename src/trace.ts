import { formatDuration } from "./format.js";

/** The tool-end event shape from the sandbox (kept structural so tests can build it). */
export interface ToolTraceEvent {
  name: string;
  args: unknown;
  ok: boolean;
  ms: number;
  result?: unknown;
  error?: string;
}

export interface ToolTrace {
  ok: boolean;
  /** One-line human summary, e.g. `edit src/parse.ts +3 −1 · 12ms`. */
  text: string;
  /** Changed lines of an edit, each starting with "+", "-" or " ". */
  diff?: string[];
}

const DIFF_MAX_LINES = 16;
const DIFF_MAX_WIDTH = 160;

/** The changed lines of an edit with one line of context, capped for the screen. */
export function diffLines(oldText: string, newText: string): string[] {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length * b.length > 250_000) return [];
  // lcs[i][j]: length of the common subsequence of a[i..] and b[j..].
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const all: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      all.push(" " + a[i]);
      i++;
      j++;
    } else if (i < a.length && (j >= b.length || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) all.push("-" + a[i++]);
    else all.push("+" + b[j++]);
  }
  const changed = (line: string | undefined): boolean => line !== undefined && line[0] !== " ";
  const shown = all.filter((line, k) => changed(line) || changed(all[k - 1]) || changed(all[k + 1]));
  const out = shown.slice(0, DIFF_MAX_LINES).map((line) => (line.length > DIFF_MAX_WIDTH ? line.slice(0, DIFF_MAX_WIDTH - 1) + "…" : line));
  if (shown.length > DIFF_MAX_LINES) out.push(` … +${shown.length - DIFF_MAX_LINES} more lines`);
  return out;
}

type Rec = Record<string, unknown>;

function asRecord(value: unknown): Rec | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : null;
}

function str(rec: Rec | null, key: string): string | undefined {
  const value = rec?.[key];
  return typeof value === "string" ? value : undefined;
}

function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1).trimEnd()}…` : oneLine;
}

function firstLine(text: string, max: number): string {
  const line = (text.split(/\r?\n/, 1)[0] ?? text).trim();
  return clip(line, max);
}

function splitLines(text: string): string[] {
  return text.length === 0 ? [] : text.split(/\r?\n/);
}

/**
 * Count added and removed lines between two snippets (LCS on lines). Used to
 * summarise an `editFile` call as `+3 −1`.
 */
export function countLineDelta(oldText: string, newText: string): { added: number; removed: number } {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length === 0) return { added: b.length, removed: 0 };
  if (b.length === 0) return { added: 0, removed: a.length };
  if (a.length * b.length > 1_000_000) {
    // Very large replacement: fall back to a cheap length comparison.
    return { added: Math.max(0, b.length - a.length), removed: Math.max(0, a.length - b.length) };
  }
  let prev = new Uint32Array(b.length + 1);
  let cur = new Uint32Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, cur[j - 1]!);
    }
    const swap = prev;
    prev = cur;
    cur = swap;
    cur.fill(0);
  }
  const lcs = prev[b.length]!;
  return { added: b.length - lcs, removed: a.length - lcs };
}

/** Count added and removed lines in a unified diff, ignoring file headers. */
export function countDiffLines(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) added++;
    else if (line.startsWith("-")) removed++;
  }
  return { added, removed };
}

/**
 * Turn one sandbox `tool-end` event into a compact, readable action line:
 * `read src/parse.ts`, `edit src/parse.ts +3 −1`, `write out/result.txt (new, 2 lines)`,
 * `shell npm test · exit 0 · 1.2s`. Failed calls get a short reason.
 */
export function formatToolTrace(event: ToolTraceEvent): ToolTrace {
  const args = asRecord(event.args);
  const result = asRecord(event.result);
  const [namespace, fn = ""] = event.name.split(".");
  let text: string;
  let stats = "";

  switch (`${namespace}.${fn}`) {
    case "fs.readFile": {
      text = `read ${str(args, "path") ?? "?"}`;
      break;
    }
    case "fs.writeFile": {
      const path = str(result, "path") ?? str(args, "path") ?? "?";
      const content = str(args, "content") ?? "";
      const lines = content.length === 0 ? 0 : splitLines(content.replace(/\r?\n$/, "")).length;
      const created = typeof result?.["created"] === "boolean" ? (result["created"] as boolean) : undefined;
      const extras: string[] = [];
      if (created !== undefined) extras.push(created ? "new" : "overwritten");
      extras.push(`${lines} line${lines === 1 ? "" : "s"}`);
      text = `write ${path} (${extras.join(", ")})`;
      break;
    }
    case "fs.editFile": {
      const path = str(result, "path") ?? str(args, "path") ?? "?";
      const oldString = str(args, "oldString") ?? "";
      const newString = str(args, "newString") ?? "";
      const { added, removed } = countLineDelta(oldString, newString);
      const replacements = typeof result?.["replacements"] === "number" ? (result["replacements"] as number) : 1;
      const times = replacements > 1 ? ` ×${replacements}` : "";
      text = `edit ${path} +${added} −${removed}${times}`;
      break;
    }
    case "fs.listDir": {
      text = `list ${str(args, "path") ?? "."}`;
      break;
    }
    case "fs.glob": {
      const pattern = args?.["pattern"];
      const shown = Array.isArray(pattern) ? pattern.map(String).join(", ") : typeof pattern === "string" ? pattern : "?";
      text = `glob ${clip(shown, 80)}`;
      break;
    }
    case "fs.grep": {
      const pattern = str(args, "pattern") ?? "";
      const flags = args?.["ignoreCase"] === true ? "i" : "";
      const where = str(args, "path");
      text = `grep /${clip(pattern, 60)}/${flags}${where !== undefined ? ` in ${clip(where, 60)}` : ""}`;
      break;
    }
    case "shell.run": {
      const command = str(args, "command") ?? "";
      text = `shell ${firstLine(command, 80)}`;
      if (event.ok && result !== null) {
        const exitCode = result["exitCode"];
        const parts: string[] = [];
        if (result["aborted"] === true) parts.push("interrupted");
        else if (result["timedOut"] === true) parts.push("timed out");
        else parts.push(`exit ${typeof exitCode === "number" ? exitCode : "?"}`);
        parts.push(formatDuration(event.ms));
        stats = parts.join(" · ");
      } else {
        stats = formatDuration(event.ms);
      }
      break;
    }
    case "git.status": {
      text = "git status";
      if (event.ok && result !== null) {
        const parts: string[] = [];
        if (result["detached"] === true) parts.push("detached");
        else if (typeof result["branch"] === "string") parts.push(result["branch"] as string);
        if (result["clean"] === true) {
          parts.push("clean");
        } else {
          const staged = Array.isArray(result["staged"]) ? result["staged"].length : 0;
          const unstaged = Array.isArray(result["unstaged"]) ? result["unstaged"].length : 0;
          const untracked = Array.isArray(result["untracked"]) ? result["untracked"].length : 0;
          const conflicted = Array.isArray(result["conflicted"]) ? result["conflicted"].length : 0;
          if (staged + unstaged > 0) parts.push(`${staged + unstaged} changed`);
          if (untracked > 0) parts.push(`${untracked} untracked`);
          if (conflicted > 0) parts.push(`${conflicted} conflicted`);
        }
        stats = parts.join(" · ");
      }
      break;
    }
    case "git.diff": {
      const shown = ["git diff"];
      if (args?.["staged"] === true) shown.push("--staged");
      if (typeof args?.["ref"] === "string" && args["ref"].length > 0) shown.push(clip(args["ref"] as string, 40));
      if (typeof args?.["path"] === "string" && args["path"].length > 0) shown.push(clip(args["path"] as string, 60));
      text = shown.join(" ");
      if (event.ok && result !== null && typeof result["diff"] === "string") {
        const diff = result["diff"] as string;
        if (diff.length === 0) {
          stats = "no changes";
        } else {
          const { added, removed } = countDiffLines(diff);
          stats = `+${added} −${removed}${result["truncated"] === true ? " (truncated)" : ""}`;
        }
      }
      break;
    }
    case "git.log": {
      const shown = ["git log"];
      if (typeof args?.["ref"] === "string" && args["ref"].length > 0) shown.push(clip(args["ref"] as string, 40));
      if (typeof args?.["path"] === "string" && args["path"].length > 0) shown.push(clip(args["path"] as string, 60));
      text = shown.join(" ");
      if (event.ok && result !== null && Array.isArray(result["commits"])) {
        const n = result["commits"].length;
        stats = `${n} commit${n === 1 ? "" : "s"}`;
      }
      break;
    }
    case "web.fetch": {
      const url = str(args, "url") ?? "?";
      text = `web fetch ${clip(url, 80)}`;
      if (event.ok && result !== null) {
        const parts: string[] = [];
        if (typeof result["status"] === "number") parts.push(`HTTP ${result["status"]}`);
        if (typeof result["text"] === "string") parts.push(`${result["text"].length} chars`);
        if (result["truncated"] === true) parts.push("truncated");
        stats = parts.join(" · ");
      }
      break;
    }
    case "ask.user": {
      const question = str(args, "question") ?? "";
      text = `ask ${firstLine(question, 80)}`;
      if (event.ok && result !== null) {
        const parts: string[] = [];
        const optionCount = Array.isArray(args?.["options"]) ? args["options"].length : 0;
        if (optionCount > 0) parts.push(`${optionCount} option${optionCount === 1 ? "" : "s"}`);
        const answer = str(result, "answer");
        if (answer !== undefined) parts.push(`answered: ${clip(answer, 60)}`);
        stats = parts.join(" · ");
      }
      break;
    }
    case "diagnostics.run": {
      text = "diagnostics";
      if (event.ok && result !== null) {
        const parts: string[] = [];
        const pm = str(result, "packageManager");
        if (pm !== undefined && pm.length > 0) parts.push(pm);
        const pkg = asRecord(result?.["package"]);
        const scripts = asRecord(pkg?.["scripts"]);
        if (scripts !== null) {
          const count = Object.keys(scripts).length;
          parts.push(`${count} script${count === 1 ? "" : "s"}`);
        }
        stats = parts.join(" · ");
      }
      break;
    }
    case "agent.run": {
      const prompt = str(args, "prompt") ?? "";
      text = `agent ${firstLine(prompt, 80)}`;
      if (event.ok && result !== null) {
        const parts: string[] = [];
        const requests = typeof result["requests"] === "number" ? (result["requests"] as number) : 0;
        const execs = typeof result["execCalls"] === "number" ? (result["execCalls"] as number) : 0;
        parts.push(`${requests} request${requests === 1 ? "" : "s"}`);
        parts.push(`${execs} exec${execs === 1 ? "" : "s"}`);
        const stopReason = str(result, "stopReason");
        if (stopReason !== undefined && stopReason !== "end_turn") parts.push(stopReason);
        stats = parts.join(" · ");
      }
      break;
    }
    default: {
      text = event.name;
      break;
    }
  }

  if (!event.ok) {
    // Failure and shell stats are already decided above; file tools just get the duration.
    const reason = event.error !== undefined && event.error.length > 0 ? firstLine(event.error, 120) : "";
    return { ok: false, text: reason.length > 0 ? `${text} — ${reason}` : text };
  }

  if (event.name === "fs.editFile") {
    const diff = diffLines(str(args, "oldString") ?? "", str(args, "newString") ?? "");
    if (diff.length > 0) {
      return { ok: true, text: event.ms >= 100 ? `${text} · ${formatDuration(event.ms)}` : text, diff };
    }
  }

  if (stats.length > 0) return { ok: true, text: `${text} · ${stats}` };
  if (event.ms >= 100) return { ok: true, text: `${text} · ${formatDuration(event.ms)}` };
  return { ok: true, text };
}
