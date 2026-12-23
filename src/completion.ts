/** Tab completion for the prompt: slash commands at the start, @file mentions anywhere. */
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { createFileIndex } from "./fileindex.js";
import { fuzzyRank } from "./fuzzy.js";

export interface Completion {
  /** The line with as much filled in as is unambiguous. */
  line: string;
  /** The choices, when there is more than one. */
  candidates: string[];
  /** Where the caret goes in line, when that is not its end. */
  cursor?: number;
  /** For @file mentions: each suggestion, best first, with the line that picking it gives. */
  choices?: Choice[];
}

export interface Choice {
  label: string;
  line: string;
  cursor: number;
}

/** cursor is the caret's index in line; the end when left out. */
export type Completer = (line: string, cursor?: number) => Completion | null;

const SKIP = new Set([".git", "node_modules"]);
const MAX_SHOWN = 20;

function commonPrefix(values: readonly string[]): string {
  let prefix = values[0] ?? "";
  for (const value of values) {
    while (!value.toLowerCase().startsWith(prefix.toLowerCase())) prefix = prefix.slice(0, -1);
  }
  return prefix;
}

/** Entries of one workspace directory whose name starts with what was typed. Never leaves the workspace. */
function fileMatches(root: string, typed: string): string[] {
  const slash = typed.lastIndexOf("/");
  const dir = slash >= 0 ? typed.slice(0, slash + 1) : "";
  const stem = typed.slice(slash + 1).toLowerCase();
  if (path.isAbsolute(dir) || dir.split("/").includes("..")) return [];
  try {
    return readdirSync(path.join(root, dir), { withFileTypes: true })
      .filter((e) => !SKIP.has(e.name) && e.name.toLowerCase().startsWith(stem) && (stem.startsWith(".") || !e.name.startsWith(".")))
      .map((e) => dir + e.name + (e.isDirectory() ? "/" : ""))
      .sort();
  } catch {
    return [];
  }
}

export function createCompleter(opts: { workspaceRoot: string; commands: () => Iterable<string> }): Completer {
  const index = createFileIndex(opts.workspaceRoot);

  /** Ranked suggestions, falling back to a plain folder listing for ignored and hidden paths. */
  const findFiles = (typed: string): string[] => {
    if (path.isAbsolute(typed) || typed.split("/").includes("..")) return [];
    const hidden = /(^|\/)\./;
    const entries = hidden.test(typed) ? index() : index().filter((entry) => !hidden.test(entry));
    // A folder that was typed in full lists its contents, not itself.
    const found = fuzzyRank(typed, entries, MAX_SHOWN + 1).filter(
      (entry) => entry !== typed && existsSync(path.join(opts.workspaceRoot, entry)),
    );
    return (found.length > 0 ? found : fileMatches(opts.workspaceRoot, typed)).slice(0, MAX_SHOWN);
  };

  return (line, cursor = line.length) => {
    const command = cursor === line.length ? /^\/([\w-]*)$/.exec(line) : null;
    if (command) {
      const stem = (command[1] as string).toLowerCase();
      const names = [...new Set(opts.commands())].filter((n) => n.startsWith(stem)).sort();
      if (names.length === 0) return null;
      if (names.length === 1) return { line: "/" + names[0] + " ", candidates: [] };
      return { line: "/" + commonPrefix(names), candidates: names.map((n) => "/" + n) };
    }
    const after = line.slice(cursor);
    if (after !== "" && !/^\s/.test(after)) return null;
    const mention = /(^|\s)@(?:"([^"\n]*)|([^\s"]*))$/.exec(line.slice(0, cursor));
    if (!mention) return null;
    const raw = (mention[2] ?? mention[3] ?? "").replace(/\\/g, "/");
    // A line range (#10-20) is not part of the name being looked up.
    const range = /#\d*(?:-\d*)?$/.exec(raw)?.[0] ?? "";
    const typed = raw.slice(0, raw.length - range.length);
    const matches = findFiles(typed);
    if (matches.length === 0) return null;
    const head = line.slice(0, mention.index) + mention[1] + "@";

    const fill = (value: string, finished: boolean): { line: string; cursor: number } => {
      const quoted = mention[2] !== undefined || /\s/.test(value);
      // A finished file gets its closing quote and a space; a directory or partial name stays open.
      const done = finished && !value.endsWith("/");
      const filled = head + (quoted ? '"' : "") + value + (done ? (quoted ? '"' : "") + range : "");
      const space = done && !/^\s/.test(after) ? " " : "";
      return { line: filled + space + after, cursor: filled.length + (done ? 1 : 0) };
    };

    const prefixed = matches.every((m) => m.toLowerCase().startsWith(typed.toLowerCase()));
    const value = matches.length === 1 ? (matches[0] as string) : prefixed ? commonPrefix(matches) : null;
    const filled = value === null ? { line, cursor } : fill(value, matches.length === 1);
    return {
      line: filled.line,
      candidates: matches.length > 1 ? matches : [],
      ...(after === "" ? {} : { cursor: Math.min(filled.cursor, filled.line.length) }),
      choices: matches.map((m) => ({ label: m, ...fill(m, true) })),
    };
  };
}
