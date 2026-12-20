import type { WriteRequest } from "./approval.js";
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
  return "[codemode] Permission mode changed to " + mode + ". " + RULES[mode];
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
  /** Asked for file changes in "ask" mode. */
  approveWrite: (request: WriteRequest) => Promise<boolean>;
}

/**
 * Wrap the runtime tools so the current mode is enforced on every call, at
 * call time (the mode can change between turns). Shell approval itself stays
 * in the shell approver; this only blocks shell in plan mode.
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
        if (mode === "ask" && isWrite) {
          const request = describeWrite(full, args);
          const ok = await opts.approveWrite(request);
          if (!ok) {
            throw new ToolError(full + " was denied by the user (permission mode: ask). Continue without it or explain what you need.");
          }
        }
        return fn(args);
      };
    }
    wrapped[namespace] = group;
  }
  return wrapped;
}
