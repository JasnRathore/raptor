import { promises as fsp } from "node:fs";
import path from "node:path";

export type RuleAction = "deny" | "ask" | "allow";
export type RuleTool = "read" | "write" | "shell";
export type RuleSource = "built-in" | "global" | "project";

export interface Rule {
  action: RuleAction;
  tool: RuleTool;
  pattern: string;
  source: RuleSource;
  /** For messages, e.g. "deny write(.env*)". */
  text: string;
}

export interface RuleSet {
  rules: Rule[];
}

export interface Verdict {
  action: RuleAction;
  rule: Rule;
}

export const RULES_FILE_NAME = "permissions.json";
export const PROJECT_RULES_PATH = ".raptor/permissions.json";
const LEGACY_PROJECT_RULES_PATH = ".codemode/permissions.json";
const MAX_RULES_PER_FILE = 200;
const MAX_PATTERN_CHARS = 300;
const MAX_FILE_BYTES = 100_000;

/** A repository's rules file must not be editable by the model without the user noticing. */
export const BUILT_IN_RULES: readonly Rule[] = [
  ...[PROJECT_RULES_PATH, LEGACY_PROJECT_RULES_PATH].map(
    (pattern): Rule => ({ action: "ask", tool: "write", pattern, source: "built-in", text: "ask write(" + pattern + ")" }),
  ),
];

const ACTIONS: readonly RuleAction[] = ["deny", "ask", "allow"];
const RULE_RE = /^\s*(read|write|shell)\s*\(([\s\S]*)\)\s*$/i;

export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function parseRule(entry: unknown, action: RuleAction, source: RuleSource): Rule | string {
  if (typeof entry !== "string") return "each rule must be a string like write(.env*)";
  const m = RULE_RE.exec(entry);
  if (m === null) return "expected tool(pattern), where tool is read, write or shell";
  const tool = (m[1] as string).toLowerCase() as RuleTool;
  let pattern = (m[2] as string).trim();
  if (pattern.length === 0) return "the pattern is empty";
  if (pattern.length > MAX_PATTERN_CHARS) return "the pattern is longer than " + MAX_PATTERN_CHARS + " characters";
  if (tool === "read" && action !== "deny") return "read rules can only deny";
  if (tool === "shell") {
    pattern = normalizeCommand(pattern);
  } else {
    pattern = pattern.replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/^\/+/, "").replace(/\/+$/, "");
    if (pattern.length === 0) return "the pattern is empty";
  }
  return { action, tool, pattern, source, text: action + " " + tool + "(" + pattern + ")" };
}

/**
 * Turn the contents of a rules file into rules. Bad entries are skipped with a
 * warning. Allow rules in a project file are ignored: a repository must not be
 * able to pre-approve commands for you.
 */
export function parseRuleLists(
  data: unknown,
  source: "global" | "project",
  label: string,
): { rules: Rule[]; warnings: string[] } {
  const rules: Rule[] = [];
  const warnings: string[] = [];
  if (data === null || typeof data !== "object" || Array.isArray(data)) {
    warnings.push("Ignored " + label + ': expected a JSON object like {"deny": ["write(.env*)"]}.');
    return { rules, warnings };
  }
  const obj = data as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ACTIONS.includes(key as RuleAction)) warnings.push('Ignored unknown key "' + key + '" in ' + label + ".");
  }
  for (const action of ACTIONS) {
    const list = obj[action];
    if (list === undefined) continue;
    if (!Array.isArray(list)) {
      warnings.push("Ignored " + action + " in " + label + ": it must be a list of rule strings.");
      continue;
    }
    for (const entry of list) {
      if (rules.length >= MAX_RULES_PER_FILE) {
        warnings.push("Ignored the rest of " + label + ": more than " + MAX_RULES_PER_FILE + " rules.");
        break;
      }
      const parsed = parseRule(entry, action, source);
      if (typeof parsed === "string") {
        warnings.push("Ignored rule " + JSON.stringify(entry) + " in " + label + ": " + parsed + ".");
        continue;
      }
      if (source === "project" && action === "allow") {
        warnings.push(
          "Ignored allow rule " + JSON.stringify(entry) + " in " + label + ": allow rules are only read from your global " + RULES_FILE_NAME + " in the raptor folder, never from a repository.",
        );
        continue;
      }
      rules.push(parsed);
    }
  }
  return { rules, warnings };
}

type FileRead = { kind: "missing" } | { kind: "error"; message: string } | { kind: "ok"; data: unknown };

async function readRulesFile(file: string): Promise<FileRead> {
  let size: number;
  try {
    const st = await fsp.stat(file);
    if (!st.isFile()) return { kind: "missing" };
    size = st.size;
  } catch {
    return { kind: "missing" };
  }
  if (size > MAX_FILE_BYTES) return { kind: "error", message: "it is larger than 100 KB" };
  try {
    const raw = await fsp.readFile(file, "utf8");
    return { kind: "ok", data: JSON.parse(raw.replace(/^\uFEFF/, "")) as unknown };
  } catch (err) {
    return { kind: "error", message: "invalid JSON (" + (err instanceof Error ? err.message : String(err)) + ")" };
  }
}

export interface LoadedRules {
  rules: RuleSet;
  warnings: string[];
  /** Files that were found and read. */
  files: string[];
}

/** Built-in rules, then ~/.raptor/permissions.json, then <workspace>/.raptor/permissions.json. */
export async function loadRules(workspaceRoot: string, home: string): Promise<LoadedRules> {
  const rules: Rule[] = [...BUILT_IN_RULES];
  const warnings: string[] = [];
  const files: string[] = [];
  const sources: Array<{ file: string; source: "global" | "project"; label: string }> = [
    { file: path.join(home, RULES_FILE_NAME), source: "global", label: "your global " + RULES_FILE_NAME },
    { file: path.join(workspaceRoot, LEGACY_PROJECT_RULES_PATH), source: "project", label: LEGACY_PROJECT_RULES_PATH },
    { file: path.join(workspaceRoot, PROJECT_RULES_PATH), source: "project", label: PROJECT_RULES_PATH },
  ];
  for (const s of sources) {
    const read = await readRulesFile(s.file);
    if (read.kind === "missing") continue;
    if (read.kind === "error") {
      warnings.push("Could not read " + s.label + ": " + read.message + ". No rules were loaded from it.");
      continue;
    }
    files.push(s.file);
    const parsed = parseRuleLists(read.data, s.source, s.label);
    rules.push(...parsed.rules);
    warnings.push(...parsed.warnings);
  }
  return { rules: { rules }, warnings, files };
}

// ----------------------------------------------------------------- matching

const regexCache = new Map<string, RegExp>();
const REGEX_SPECIAL = ".+^$(){}|[]\\/";

function compileGlob(pattern: string, kind: "path" | "command"): RegExp {
  const ci = process.platform === "win32";
  const key = kind + (ci ? "i" : "s") + pattern;
  const hit = regexCache.get(key);
  if (hit !== undefined) return hit;
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] as string;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (kind === "path" && pattern[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += "[\\s\\S]*";
        }
      } else {
        re += kind === "command" ? "[\\s\\S]*" : "[^/]*";
      }
    } else if (ch === "?") {
      re += kind === "command" ? "[\\s\\S]" : "[^/]";
    } else {
      re += REGEX_SPECIAL.includes(ch) ? "\\" + ch : ch;
    }
  }
  const rx = new RegExp("^" + re + "$", ci ? "i" : "");
  regexCache.set(key, rx);
  return rx;
}

/**
 * Does a rule pattern match a workspace-relative POSIX path? A pattern without
 * a slash matches any path segment (".env*", "node_modules"); a pattern with a
 * slash matches the path from the workspace root, or any directory prefix of it.
 * * stays within one segment; ** crosses directories.
 */
export function matchesPath(pattern: string, relPath: string): boolean {
  const segs = relPath.split("/").filter((s) => s.length > 0);
  if (segs.length === 0) return false;
  const rx = compileGlob(pattern, "path");
  if (!pattern.includes("/")) return segs.some((s) => rx.test(s));
  for (let n = 1; n <= segs.length; n++) {
    if (rx.test(segs.slice(0, n).join("/"))) return true;
  }
  return false;
}

/** Match a whole shell command against a pattern where * matches anything. */
export function matchesCommand(pattern: string, command: string): boolean {
  return compileGlob(pattern, "command").test(command);
}

const CONTROL_RE = /[;&|<>\n\r^%\u0060]|\$\(/;
const SEGMENT_SPLIT_RE = /[;&|<>()\n\r\u0060]/;

/** True when a command chains, pipes, redirects or substitutes, so one pattern cannot vouch for all of it. */
export function hasShellControl(command: string): boolean {
  return CONTROL_RE.test(command);
}

function commandSegments(command: string): string[] {
  const parts = [normalizeCommand(command), ...command.split(SEGMENT_SPLIT_RE).map(normalizeCommand)];
  return [...new Set(parts.filter((p) => p.length > 0))];
}

/**
 * Deny beats ask beats allow. Deny and ask match any path variant (the path as
 * written and where a link really leads); allow must match all of them.
 */
export function evaluatePath(set: RuleSet, tool: "read" | "write", relPaths: string[]): Verdict | null {
  const paths = relPaths.filter((p) => p.length > 0);
  if (paths.length === 0) return null;
  const rules = set.rules.filter((r) => r.tool === tool);
  for (const action of ["deny", "ask"] as const) {
    for (const rule of rules) {
      if (rule.action === action && paths.some((p) => matchesPath(rule.pattern, p))) return { action, rule };
    }
  }
  for (const rule of rules) {
    if (rule.action === "allow" && paths.every((p) => matchesPath(rule.pattern, p))) return { action: "allow", rule };
  }
  return null;
}

/**
 * Deny and ask rules match the whole command or any part of a chained one.
 * Allow rules only match a plain command with no chaining, piping, redirection
 * or substitution, so "npm test*" cannot vouch for "npm test; rm -rf /".
 */
export function evaluateShell(set: RuleSet, command: string): Verdict | null {
  const full = normalizeCommand(command);
  if (full.length === 0) return null;
  const segments = commandSegments(command);
  const rules = set.rules.filter((r) => r.tool === "shell");
  for (const action of ["deny", "ask"] as const) {
    for (const rule of rules) {
      if (rule.action === action && segments.some((s) => matchesCommand(rule.pattern, s))) return { action, rule };
    }
  }
  if (!hasShellControl(command)) {
    for (const rule of rules) {
      if (rule.action === "allow" && matchesCommand(rule.pattern, full)) return { action: "allow", rule };
    }
  }
  return null;
}

/** Lines for /rules. */
export function formatRules(set: RuleSet, files: string[]): string[] {
  const lines = ["Permission rules (deny beats ask beats allow; a deny applies in every mode, even auto and -y):"];
  const label = (r: Rule): string => r.tool + "(" + r.pattern + ")";
  const width = Math.max(...set.rules.map((r) => label(r).length));
  for (const action of ACTIONS) {
    for (const rule of set.rules.filter((r) => r.action === action)) {
      lines.push("  " + action.padEnd(6) + label(rule).padEnd(width) + "  " + rule.source);
    }
  }
  if (set.rules.every((r) => r.source === "built-in")) {
    lines.push("  (no rules of your own yet: add deny, ask and allow lists to ~/.raptor/" + RULES_FILE_NAME + " or " + PROJECT_RULES_PATH + ")");
  }
  lines.push("Read from: " + (files.length > 0 ? files.join(", ") : "no rules files"));
  lines.push(
    "Rules cover the file tools and the text of shell commands. A shell command can do things a file rule never sees, so these are guardrails, not a sandbox. Allow rules are only read from the global file and never match commands that chain, pipe or redirect.",
  );
  return lines;
}
