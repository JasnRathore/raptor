/** Tab completion for the prompt: slash commands at the start, @file mentions anywhere. */
import { readdirSync } from "node:fs";
import path from "node:path";

export interface Completion {
  /** The line with as much filled in as is unambiguous. */
  line: string;
  /** The choices, when there is more than one. */
  candidates: string[];
}

export type Completer = (line: string) => Completion | null;

const SKIP = new Set([".git", "node_modules"]);
const MAX_SHOWN = 30;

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

/** Files whose path contains what was typed, for when nothing starts with it. */
function searchFiles(root: string, typed: string): string[] {
  const needle = typed.toLowerCase();
  const found: string[] = [];
  const pending = [""];
  for (let seen = 0; pending.length > 0 && seen < 3000 && found.length < MAX_SHOWN; ) {
    const dir = pending.shift() as string;
    try {
      for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        seen++;
        if (SKIP.has(e.name) || e.name.startsWith(".")) continue;
        const rel = dir + e.name;
        if (e.isDirectory()) pending.push(rel + "/");
        else if (rel.toLowerCase().includes(needle)) found.push(rel);
      }
    } catch {
      // unreadable folder
    }
  }
  return found.sort();
}

export function createCompleter(opts: { workspaceRoot: string; commands: () => Iterable<string> }): Completer {
  return (line) => {
    const command = /^\/([\w-]*)$/.exec(line);
    if (command) {
      const stem = (command[1] as string).toLowerCase();
      const names = [...new Set(opts.commands())].filter((n) => n.startsWith(stem)).sort();
      if (names.length === 0) return null;
      if (names.length === 1) return { line: `/${names[0]} `, candidates: [] };
      return { line: "/" + commonPrefix(names), candidates: names.map((n) => "/" + n) };
    }
    const mention = /(^|\s)@(?:"([^"]*)|([^\s"]*))$/.exec(line);
    if (!mention) return null;
    const typed = (mention[2] ?? mention[3] ?? "").replace(/\\/g, "/");
    let matches = fileMatches(opts.workspaceRoot, typed);
    const searched = matches.length === 0 && typed.length >= 2;
    if (searched) matches = searchFiles(opts.workspaceRoot, typed);
    if (matches.length === 0) return null;
    const head = line.slice(0, mention.index) + mention[1] + "@";
    // Search hits need not share a start with what was typed, so keep it until one is left.
    const value = matches.length === 1 ? (matches[0] as string) : searched ? typed : commonPrefix(matches);
    const quoted = mention[2] !== undefined || /\s/.test(value);
    // A finished file gets its closing quote and a space; a directory or partial name stays open.
    const done = matches.length === 1 && !value.endsWith("/");
    const filled = quoted ? `"${value}${done ? '" ' : ""}` : value + (done ? " " : "");
    const shown = matches.slice(0, MAX_SHOWN);
    if (matches.length > MAX_SHOWN) shown.push(`… +${matches.length - MAX_SHOWN} more`);
    return { line: head + filled, candidates: matches.length > 1 ? shown : [] };
  };
}
