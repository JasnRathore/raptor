import { promises as fsp } from "node:fs";
import path from "node:path";

/**
 * Markdown slash commands.
 *
 * Users keep prompt templates in `.raptor/commands/<name>.md` (project) or
 * `~/.raptor/commands/<name>.md` (global). Typing `/name args` in the REPL
 * expands the template and sends it as a normal user message. A template can
 * use `$ARGUMENTS` (all arguments) and `$1`..`$9` (positional arguments); if it
 * has neither, non-empty arguments are appended at the end. An optional
 * frontmatter block sets `description` and `argument-hint`.
 */

export const BUILTIN_COMMAND_NAMES: readonly string[] = [
  "exit",
  "quit",
  "help",
  "usage",
  "new",
  "clear",
  "continue",
  "model",
  "models",
  "diff",
  "logout",
  "account",
  "rules",
  "undo",
  "redo",
  "rewind",
  "compact",
  "context",
  "reload",
  "mode",
  "thinking",
  "effort",
  "sessions",
  "resume",
  "commands",
  "skills",
];

/** Template bodies longer than this are cut off. */
export const MAX_COMMAND_CHARS = 20_000;
const MAX_COMMAND_FILE_BYTES = 64 * 1024;
const NAME_RE = /^[a-z][a-z0-9_-]*$/i;

export interface CustomCommand {
  /** Command name without the leading slash, lower-cased. */
  name: string;
  description: string;
  /** Usage hint such as `<file> [focus]`, from frontmatter `argument-hint`. */
  argumentHint: string;
  /** The prompt template (frontmatter stripped). */
  template: string;
  source: "global" | "project";
  /** Absolute path of the markdown file. */
  file: string;
  truncated: boolean;
}

export interface LoadedCommands {
  /** Sorted by name; a project command overrides a global one with the same name. */
  commands: CustomCommand[];
  warnings: string[];
  /** Markdown command files that were loaded. */
  files: string[];
  /** Existing directories that were searched. */
  dirs: string[];
}

interface ParsedMarkdown {
  description: string;
  argumentHint: string;
  template: string;
}

function stripQuotes(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return value.slice(1, -1);
  }
  return value;
}

/** Split a markdown command file into frontmatter fields and the prompt body. */
export function parseCommandFile(raw: string): ParsedMarkdown {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const meta: Record<string, string> = {};
  let body = text;
  if (lines[0]?.trim() === "---") {
    let end = -1;
    for (let i = 1; i < lines.length; i++) {
      const trimmed = lines[i]!.trim();
      if (trimmed === "---" || trimmed === "...") {
        end = i;
        break;
      }
    }
    if (end !== -1) {
      for (let i = 1; i < end; i++) {
        const match = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(lines[i]!.trim());
        if (match === null) continue;
        let value = (match[2] ?? "").trim();
        // YAML block scalars (`>-`, `|`): the value is the indented lines that follow.
        if (/^[>|][+-]?$/.test(value)) {
          const block: string[] = [];
          while (i + 1 < end && /^(\s|$)/.test(lines[i + 1]!)) block.push(lines[++i]!.trim());
          value = block.join(" ").trim();
        }
        meta[(match[1] ?? "").toLowerCase()] = stripQuotes(value);
      }
      body = lines.slice(end + 1).join("\n");
    }
  }
  const template = body.trim();
  let description = (meta["description"] ?? "").trim();
  if (description.length === 0) {
    const first = body
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && line !== "---" && line !== "..." && !line.startsWith("#"));
    if (first !== undefined) description = first;
  }
  if (description.length > 200) description = description.slice(0, 197) + "...";
  return {
    description,
    argumentHint: (meta["argument-hint"] ?? meta["argument_hint"] ?? "").trim(),
    template,
  };
}

/**
 * Load custom commands from the global directory first, then the project
 * directory. Never throws: unreadable or invalid files become warnings.
 */
export async function loadCustomCommands(workspaceRoot: string, home: string): Promise<LoadedCommands> {
  const warnings: string[] = [];
  const files: string[] = [];
  const dirs: string[] = [];
  const byName = new Map<string, CustomCommand>();
  const builtin = new Set(BUILTIN_COMMAND_NAMES);

  const sources: Array<{ dir: string; source: "global" | "project"; label: string }> = [
    { dir: path.join(home, "commands"), source: "global", label: "your global commands" },
    { dir: path.join(workspaceRoot, ".codemode", "commands"), source: "project", label: ".codemode/commands" },
    { dir: path.join(workspaceRoot, ".raptor", "commands"), source: "project", label: ".raptor/commands" },
  ];

  for (const { dir, source, label } of sources) {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        warnings.push("Could not read " + label + " (" + dir + "): " + (err instanceof Error ? err.message : String(err)));
      }
      continue;
    }
    dirs.push(dir);
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const lower = entry.name.toLowerCase();
      if (!lower.endsWith(".md")) continue;
      if (source === "project" && entry.isSymbolicLink()) {
        warnings.push("Ignored linked command file " + label + "/" + entry.name + ": command files must be real files in the workspace.");
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const file = path.join(dir, entry.name);
      const name = lower.slice(0, -3);
      if (!NAME_RE.test(name)) {
        warnings.push('Ignored command file "' + entry.name + '": command names must start with a letter and use only letters, digits, "-" and "_".');
        continue;
      }
      if (builtin.has(name)) {
        warnings.push('Ignored custom command "/' + name + '" from ' + file + ": it would shadow a built-in command.");
        continue;
      }
      let raw: string;
      try {
        const stat = await fsp.stat(file);
        if (!stat.isFile()) {
          warnings.push('Ignored command file "' + file + '": not a regular file.');
          continue;
        }
        if (stat.size > MAX_COMMAND_FILE_BYTES) {
          warnings.push("Ignored custom command \"/" + name + '" from ' + file + ": it is larger than 64 KB.");
          continue;
        }
        raw = await fsp.readFile(file, "utf8");
      } catch (err) {
        warnings.push("Could not read command file " + file + ": " + (err instanceof Error ? err.message : String(err)));
        continue;
      }
      const parsed = parseCommandFile(raw);
      if (parsed.template.length === 0) {
        warnings.push('Ignored custom command "/' + name + '" from ' + file + ": it has no prompt text.");
        continue;
      }
      let template = parsed.template;
      let truncated = false;
      if (template.length > MAX_COMMAND_CHARS) {
        template = template.slice(0, MAX_COMMAND_CHARS) + "\n[truncated]";
        truncated = true;
        warnings.push('Custom command "/' + name + '" is longer than ' + MAX_COMMAND_CHARS + " characters; the rest was cut off.");
      }
      const existing = byName.get(name);
      if (existing !== undefined) files.splice(files.indexOf(existing.file), 1);
      byName.set(name, {
        name,
        description: parsed.description,
        argumentHint: parsed.argumentHint,
        template,
        source,
        file,
        truncated,
      });
      files.push(file);
    }
  }

  return {
    commands: [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)),
    warnings,
    files,
    dirs,
  };
}

/** Split a command argument string into shell-like tokens, honouring single and double quotes. */
export function splitCommandArguments(input: string): string[] {
  const args: string[] = [];
  let current = "";
  let started = false;
  let quote: '"' | "'" | null = null;
  for (const ch of input) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        args.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += ch;
    started = true;
  }
  if (started) args.push(current);
  return args;
}

const PLACEHOLDER_RE = /\$ARGUMENTS\b|\$([1-9])/g;

/** Expand a custom command template with the arguments typed after its name. */
export function expandCustomCommand(command: CustomCommand, argString: string): string {
  const full = argString.trim();
  const args = splitCommandArguments(full);
  let usedPlaceholder = false;
  const expanded = command.template.replace(PLACEHOLDER_RE, (_match, digit: string | undefined) => {
    if (digit === undefined) {
      usedPlaceholder = true;
      return full;
    }
    const index = Number(digit);
    // Positional placeholders with no matching argument stay as typed, so
    // "$5" in a template is not eaten when fewer than five arguments are given.
    if (index > args.length) return _match;
    usedPlaceholder = true;
    return args[index - 1] ?? "";
  });
  if (!usedPlaceholder && full.length > 0) return expanded + "\n\n" + full;
  return expanded;
}

/** One line for /commands. */
export function formatCustomCommand(command: CustomCommand): string {
  const usage = "/" + command.name + (command.argumentHint.length > 0 ? " " + command.argumentHint : "");
  const source = command.source === "project" ? "project" : "global";
  const description = command.description.length > 0 ? "  " + command.description : "";
  return "  " + usage.padEnd(24) + description + "  [" + source + "]";
}
