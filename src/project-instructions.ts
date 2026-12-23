import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";

/** Looked up in the workspace root; the first one that exists and is not empty is used. */
export const PROJECT_FILE_NAMES: readonly string[] = ["AGENTS.md", "CLAUDE.md"];
export const MAX_PROJECT_CHARS = 16_000;
const MAX_FILE_BYTES = 1_000_000;
const CLOSE_TAG = "</project_instructions>";

export interface ProjectInstructions {
  /** What goes to the model: each source under a "From <label>:" line. */
  text: string;
  /** Human labels of the files used, global first. */
  sources: string[];
  /** Short content hash; changes whenever the text does. */
  hash: string;
  truncated: boolean;
  /** Characters of text taken up by the skill list, including its label. */
  catalogChars: number;
}

export interface LoadedProject {
  project: ProjectInstructions | null;
  /** Problems worth telling the user about (ignored files, truncation). */
  warnings: string[];
}

type ReadResult = { kind: "missing" } | { kind: "skip"; reason: string } | { kind: "ok"; text: string };

/**
 * Read one instructions file. A file inside the workspace is only used when it
 * really lives there: a link pointing outside is skipped, so a repository
 * cannot make freecode send an arbitrary file from your machine to the model.
 */
async function readInstructionFile(file: string, root: string | null): Promise<ReadResult> {
  let real: string;
  try {
    real = await fsp.realpath(file);
  } catch {
    return { kind: "missing" };
  }
  if (root !== null) {
    let realRoot = root;
    try {
      realRoot = await fsp.realpath(root);
    } catch {
      /* use the root as given */
    }
    const rel = path.relative(realRoot, real);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
      return { kind: "skip", reason: "it is a link that points outside the workspace" };
    }
  }
  try {
    const st = await fsp.stat(real);
    if (!st.isFile()) return { kind: "missing" };
    if (st.size > MAX_FILE_BYTES) return { kind: "skip", reason: "it is larger than 1 MB" };
    const raw = await fsp.readFile(real, "utf8");
    return { kind: "ok", text: raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim() };
  } catch {
    return { kind: "skip", reason: "it could not be read" };
  }
}

/**
 * Load the notes the user keeps for Claude: ~/.codemode/AGENTS.md (global) and
 * AGENTS.md or CLAUDE.md from the workspace root.
 */
export async function loadProjectInstructions(workspaceRoot: string, home: string, catalog = ""): Promise<LoadedProject> {
  const parts: Array<{ label: string; body: string }> = [];
  const warnings: string[] = [];

  const global = await readInstructionFile(path.join(home, "AGENTS.md"), null);
  if (global.kind === "ok" && global.text.length > 0) parts.push({ label: "your global AGENTS.md", body: global.text });
  else if (global.kind === "skip") warnings.push("Ignored your global AGENTS.md: " + global.reason + ".");

  for (const name of PROJECT_FILE_NAMES) {
    const found = await readInstructionFile(path.join(workspaceRoot, name), workspaceRoot);
    if (found.kind === "skip") {
      warnings.push("Ignored " + name + ": " + found.reason + ".");
      continue;
    }
    if (found.kind === "ok" && found.text.length > 0) {
      parts.push({ label: name, body: found.text });
      break;
    }
  }
  if (catalog.length > 0) parts.push({ label: "your skills", body: catalog });
  if (parts.length === 0) return { project: null, warnings };

  // The text is wrapped in a tag in the prompt; keep the file from closing it early.
  let text = parts
    .map((p) => "From " + p.label + ":\n" + p.body)
    .join("\n\n")
    .split(CLOSE_TAG)
    .join("</ project_instructions>");
  let truncated = false;
  if (text.length > MAX_PROJECT_CHARS) {
    const extra = text.length - MAX_PROJECT_CHARS;
    text = text.slice(0, MAX_PROJECT_CHARS) + "\n[truncated: " + extra + " more characters not shown]";
    truncated = true;
    warnings.push("Project instructions are longer than " + MAX_PROJECT_CHARS + " characters; the rest was cut off.");
  }
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 12);
  // The list is last; count what is left of it after any truncation, with the blank line before it.
  const at = catalog.length > 0 ? text.indexOf("From your skills:\n") : -1;
  const catalogChars = at < 0 ? 0 : text.length - Math.max(0, at - 2);
  return { project: { text, sources: parts.map((p) => p.label), hash, truncated, catalogChars }, warnings };
}

/** One line for the banner and /reload. */
export function describeProject(project: ProjectInstructions): string {
  // The skill list travels with the instructions but is reported on its own line.
  const files = project.sources.filter((s) => s !== "your skills");
  if (files.length === 0) return "skill list only";
  const chars = project.text.length - project.catalogChars;
  return files.join(" + ") + " (" + chars + " chars" + (project.truncated ? ", truncated" : "") + ")";
}

/** Sent ahead of the next user message when the project instructions changed mid-conversation. */
export function projectNotice(project: ProjectInstructions | null): string {
  if (project === null) {
    return "[freecode] The project instructions were removed. Ignore the project instructions from earlier in this conversation.";
  }
  return (
    "[freecode] The project instructions were updated and now read as follows. They replace the earlier version.\n" +
    "<project_instructions>\n" +
    project.text +
    "\n" +
    CLOSE_TAG
  );
}
