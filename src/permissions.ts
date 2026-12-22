import { promises as fsp } from "node:fs";
import path from "node:path";
import type { ApprovalDecision, WriteRequest } from "./approval.js";
import { evaluatePath, evaluateShell, type RuleSet, type Verdict } from "./rules.js";
import { resolveRealInWorkspace } from "./tools/fsutil.js";
import { ToolError, type RuntimeTools } from "./tools/types.js";

/**
 * plan: read-only. ask: every file change and shell command needs approval.
 * edit: file changes are applied, shell commands need approval (the default).
 * auto: nothing is asked.
 */
export type PermissionMode = "plan" | "ask" | "edit" | "auto";

export const MODE_NAMES: readonly PermissionMode[] = ["plan", "ask", "edit", "auto"];

const ALIASES = new Map<string, PermissionMode>([
  ["plan", "plan"],
  ["read-only", "plan"],
  ["readonly", "plan"],
  ["ask", "ask"],
  ["edit", "edit"],
  ["default", "edit"],
  ["auto", "auto"],
]);

export function parseMode(input: string): PermissionMode | null {
  return ALIASES.get(input.trim().toLowerCase()) ?? null;
}

const RULES: Record<PermissionMode, string> = {
  plan: "Read-only. You can read, search and list files, but fs.writeFile, fs.editFile and shell.run are disabled and will fail. Investigate, then propose a concrete plan; do not try to change anything.",
  ask: "Every file write or edit and every shell command needs the user's approval, and they may deny it. If something is denied, continue without it or explain what you need.",
  edit: "File edits are applied directly; shell commands need the user's approval.",
  auto: "File edits and shell commands run without asking. Be careful with destructive commands.",
};

/** One-line rule for a mode, for /mode output. */
export function modeRule(mode: PermissionMode): string {
  return RULES[mode];
}

/** For the injected instructions of a new conversation. */
export function describeMode(mode: PermissionMode): string {
  return "Permission mode: " + mode + ". " + RULES[mode];
}

/** Sent ahead of the next user message when the mode changes mid-conversation. */
export function modeNotice(mode: PermissionMode): string {
  return "[freecode] Permission mode changed to " + mode + ". " + RULES[mode];
}

const WRITE_TOOLS = new Set(["fs.writeFile", "fs.editFile"]);
const SHELL_TOOL = "shell.run";
const PREVIEW_LINES = 10;
const CONTENT_PREVIEW_LINES = 6;
const LINE_CLIP = 160;

function clipLines(text: string, prefix: string, max: number): string[] {
  const lines = text.replace(/\r/g, "").split("\n");
  const shown = lines.slice(0, max).map((l) => prefix + (l.length > LINE_CLIP ? l.slice(0, LINE_CLIP) + "\u2026" : l));
  if (lines.length > max) shown.push(prefix + "\u2026 (" + (lines.length - max) + " more lines)");
  return shown;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function denialAdvice(decision: ApprovalDecision): string {
  return typeof decision === "string"
    ? "The user said: " + decision
    : "Continue without it or explain what you need.";
}

/** What to show the user before approving a file change. Tolerates malformed arguments. */
export function describeWrite(tool: string, args: unknown): WriteRequest {
  const o = (args !== null && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const path = typeof o["path"] === "string" && o["path"].length > 0 ? o["path"] : "(unknown path)";
  if (tool === "fs.editFile") {
    const preview: string[] = [];
    if (o["replaceAll"] === true) preview.push("(replaces every occurrence)");
    preview.push(...clipLines(asString(o["oldString"]), "- ", PREVIEW_LINES));
    preview.push(...clipLines(asString(o["newString"]), "+ ", PREVIEW_LINES));
    return { tool, path, preview };
  }
  const content = asString(o["content"]);
  const lineCount = content.length === 0 ? 0 : content.split("\n").length;
  return {
    tool,
    path,
    preview: [
      "creates or overwrites the file: " + lineCount + " lines, " + Buffer.byteLength(content, "utf8") + " bytes",
      ...clipLines(content, "+ ", CONTENT_PREVIEW_LINES),
    ],
  };
}

export interface PermissionOptions {
  getMode: () => PermissionMode;
  /** Asked for file changes in "ask" mode, and for any file change an ask rule matches. */
  approveWrite: (request: WriteRequest) => Promise<ApprovalDecision>;
  /** Workspace root, needed to apply path rules. */
  workspaceRoot?: string;
  /** Current rules; read on every call so /rules reload takes effect at once. */
  getRules?: () => RuleSet;
}

function argString(args: unknown, key: string, fallback: string): string {
  if (args !== null && typeof args === "object") {
    const v = (args as Record<string, unknown>)[key];
    if (typeof v === "string") return v;
  }
  return fallback;
}

/** The workspace-relative POSIX paths a tool argument refers to: as written, and where a link really leads. */
async function subjectPaths(root: string, input: string, tool: string): Promise<string[]> {
  if (input.length === 0 || input.includes("\0")) return [];
  const out = new Set<string>();
  const addRelativeTo = (base: string, abs: string): void => {
    const rel = path.relative(base, abs);
    if (rel === "" || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return;
    out.add(rel.split(path.sep).join("/"));
  };
  const lexical = path.resolve(root, input);
  addRelativeTo(root, lexical);
  try {
    const realRoot = await fsp.realpath(root);
    addRelativeTo(realRoot, await resolveRealInWorkspace(root, lexical, tool, input));
  } catch {
    /* outside the workspace or unreadable: the tool reports that itself */
  }
  return [...out];
}

function blocked(tool: string, verdict: Verdict): ToolError {
  return new ToolError(
    tool + ' was blocked by your permission rule "' + verdict.rule.text + '" (' + verdict.rule.source + "). Do not try again; tell the user or take another approach.",
  );
}

/** Remove results a read rule forbids (grep and glob hits, directory entries) and say how many were hidden. */
function filterResult(tool: string, result: unknown, rules: RuleSet): unknown {
  if (result === null || typeof result !== "object") return result;
  const r = result as Record<string, unknown>;
  const denied = (rel: string): boolean => evaluatePath(rules, "read", [rel])?.action === "deny";
  if (tool === "fs.glob" && Array.isArray(r["files"])) {
    const kept = r["files"].filter((f) => typeof f !== "string" || !denied(f));
    const hidden = r["files"].length - kept.length;
    return hidden > 0 ? { ...r, files: kept, hiddenByRules: hidden } : result;
  }
  if (tool === "fs.grep" && Array.isArray(r["matches"])) {
    const kept = r["matches"].filter((m) => {
      const file = m !== null && typeof m === "object" ? (m as Record<string, unknown>)["file"] : undefined;
      return typeof file !== "string" || !denied(file);
    });
    const hidden = r["matches"].length - kept.length;
    return hidden > 0 ? { ...r, matches: kept, hiddenByRules: hidden } : result;
  }
  if (tool === "fs.listDir" && Array.isArray(r["entries"])) {
    const base = typeof r["path"] === "string" && r["path"] !== "." ? r["path"] + "/" : "";
    const kept = r["entries"].filter((e) => {
      const name = e !== null && typeof e === "object" ? (e as Record<string, unknown>)["name"] : undefined;
      return typeof name !== "string" || !denied(base + name);
    });
    const hidden = r["entries"].length - kept.length;
    return hidden > 0 ? { ...r, entries: kept, hiddenByRules: hidden } : result;
  }
  if (tool === "diagnostics.run") {
    let hidden = 0;
    const filterPaths = (value: unknown): unknown => {
      if (!Array.isArray(value)) return value;
      return value.filter((item) => {
        if (typeof item === "string" && denied(item)) {
          hidden++;
          return false;
        }
        return true;
      });
    };
    const lockfiles = filterPaths(r["lockfiles"]);
    const configFiles = filterPaths(r["configFiles"]);
    const instructionsFiles = filterPaths(r["instructionsFiles"]);
    let pkg = r["package"];
    let packageManager = r["packageManager"];
    let suggestedCommands = r["suggestedCommands"];
    if (denied("package.json")) {
      if (pkg !== null && pkg !== undefined) hidden++;
      pkg = null;
      suggestedCommands = {};
      const managers: Record<string, string> = {
        "bun.lockb": "bun",
        "bun.lock": "bun",
        "pnpm-lock.yaml": "pnpm",
        "yarn.lock": "yarn",
        "package-lock.json": "npm",
      };
      const first = Array.isArray(lockfiles) && typeof lockfiles[0] === "string" ? lockfiles[0] : null;
      packageManager = first !== null ? (managers[first] ?? null) : null;
    }
    if (hidden === 0) return result;
    return {
      ...r,
      lockfiles,
      configFiles,
      instructionsFiles,
      package: pkg,
      packageManager,
      suggestedCommands,
      hiddenByRules: hidden,
    };
  }
  if (tool === "git.status") {
    let hidden = 0;
    const filterList = (value: unknown): unknown => {
      if (!Array.isArray(value)) return value;
      return value.filter((item) => {
        const p =
          typeof item === "string"
            ? item
            : item !== null && typeof item === "object"
              ? (item as Record<string, unknown>)["path"]
              : undefined;
        if (typeof p === "string" && denied(p)) {
          hidden++;
          return false;
        }
        return true;
      });
    };
    const staged = filterList(r["staged"]);
    const unstaged = filterList(r["unstaged"]);
    const untracked = filterList(r["untracked"]);
    const conflicted = filterList(r["conflicted"]);
    if (hidden === 0) return result;
    const clean = [staged, unstaged, untracked, conflicted].every((l) => !Array.isArray(l) || l.length === 0);
    return { ...r, staged, unstaged, untracked, conflicted, clean, hiddenByRules: hidden };
  }
  return result;
}

/**
 * Wrap the runtime tools so the current mode and rules are enforced on every
 * call, at call time (both can change between turns). Order: plan mode, then
 * deny rules (every mode), then ask rules (always prompt), then the mode. Shell
 * approval itself stays in the shell approver, which also consults the rules.
 */
export function applyPermissions(tools: RuntimeTools, opts: PermissionOptions): RuntimeTools {
  const wrapped: RuntimeTools = {};
  for (const [namespace, fns] of Object.entries(tools)) {
    const group: Record<string, (args?: unknown) => Promise<unknown>> = {};
    for (const [name, fn] of Object.entries(fns)) {
      const full = namespace + "." + name;
      group[name] = async (args?: unknown) => {
        const mode = opts.getMode();
        const isWrite = WRITE_TOOLS.has(full);
        if (mode === "plan" && (isWrite || full === SHELL_TOOL)) {
          throw new ToolError(
            full + ' is disabled: permission mode is "plan" (read-only). Describe the change you would make instead of making it; the user can switch modes with /mode.',
          );
        }

        const rules = opts.getRules?.() ?? null;
        const root = opts.workspaceRoot;
        let writeVerdict: Verdict | null = null;
        if (rules !== null) {
          if ((full === "fs.readFile" || full === "fs.listDir") && root !== undefined) {
            const subject = await subjectPaths(root, argString(args, "path", full === "fs.listDir" ? "." : ""), full);
            const verdict = evaluatePath(rules, "read", subject);
            if (verdict?.action === "deny") throw blocked(full, verdict);
          } else if (isWrite && root !== undefined) {
            writeVerdict = evaluatePath(rules, "write", await subjectPaths(root, argString(args, "path", ""), full));
            if (writeVerdict?.action === "deny") throw blocked(full, writeVerdict);
          } else if ((full === "git.diff" || full === "git.log") && root !== undefined) {
            const pathArg = argString(args, "path", "");
            if (pathArg.length > 0) {
              const verdict = evaluatePath(rules, "read", await subjectPaths(root, pathArg, full));
              if (verdict?.action === "deny") throw blocked(full, verdict);
            }
          } else if (full === SHELL_TOOL) {
            const verdict = evaluateShell(rules, argString(args, "command", ""));
            if (verdict?.action === "deny") throw blocked(full, verdict);
          }
        }

        if (isWrite) {
          if (writeVerdict?.action === "ask") {
            const request = describeWrite(full, args);
            request.preview.unshift("(your rule: " + writeVerdict.rule.text + ")");
            request.forced = true;
            const decision = await opts.approveWrite(request);
            if (decision !== true) {
              throw new ToolError(
                full + " was denied by the user (your rule " + writeVerdict.rule.text + "). " + denialAdvice(decision),
              );
            }
          } else if (mode === "ask" && writeVerdict?.action !== "allow") {
            const decision = await opts.approveWrite(describeWrite(full, args));
            if (decision !== true) {
              throw new ToolError(full + " was denied by the user (permission mode: ask). " + denialAdvice(decision));
            }
          }
        }

        const result = await fn(args);
        return rules !== null ? filterResult(full, result, rules) : result;
      };
    }
    wrapped[namespace] = group;
  }
  return wrapped;
}
