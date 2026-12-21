import { promises as fsp } from "node:fs";
import path from "node:path";
import { glob as tinyGlob } from "tinyglobby";
import { planEdit, resolveRealInWorkspace, writeFileAtomic } from "./fsutil.js";
import { ToolError, type ToolNamespace, type ToolSpec } from "./types.js";
import {
  asObject,
  errorMessage,
  getOptionalBoolean,
  getOptionalPositiveInt,
  getOptionalString,
  getString,
} from "./validate.js";

export const DEFAULT_IGNORES = ["**/node_modules/**", "**/.git/**"];

const READ_DEFAULT_LINES = 400;
const READ_MAX_LINES = 4_000;
const READ_MAX_CHARS = 100_000;
const LIST_DIR_MAX_ENTRIES = 500;
const GLOB_DEFAULT_LIMIT = 200;
const GLOB_MAX_LIMIT = 2_000;
const GREP_DEFAULT_LIMIT = 100;
const GREP_MAX_LIMIT = 1_000;
const GREP_MAX_FILE_BYTES = 1_000_000;
const GREP_MAX_LINE_CHARS = 300;

export function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

function toGlobPattern(p: string): string {
  return p.replace(/\\/g, "/");
}

function relPath(root: string, abs: string): string {
  const rel = path.relative(root, abs);
  return rel === "" ? "." : toPosix(rel);
}

function isErrno(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === code;
}

/**
 * Resolve a model-supplied path against the workspace root and refuse anything
 * that escapes it (`..`, absolute paths on another drive, symlink-free check is
 * lexical only).
 */
export function resolveInWorkspace(root: string, input: string, tool: string): string {
  if (input.includes("\0")) throw new ToolError(`${tool}: path contains a NUL byte`);
  const abs = path.resolve(root, input);
  const rel = path.relative(root, abs);
  if (rel === "") return abs;
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new ToolError(`${tool}: path "${input}" is outside the workspace`);
  }
  return abs;
}

/**
 * Resolve a path inside the workspace and follow links: returns the real path
 * when it stays inside the real workspace root, or null when it escapes or
 * cannot be resolved (a broken link, for example).
 */
async function realInsideWorkspace(root: string, abs: string, cache: { realRoot?: string }): Promise<string | null> {
  try {
    if (cache.realRoot === undefined) cache.realRoot = await fsp.realpath(root);
    const real = await fsp.realpath(abs);
    const rel = path.relative(cache.realRoot, real);
    if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return null;
    return real;
  } catch {
    return null;
  }
}

function assertGlobPattern(pattern: string, tool: string): string {
  const normalized = toGlobPattern(pattern);
  if (
    normalized.length === 0 ||
    path.isAbsolute(pattern) ||
    normalized.startsWith("/") ||
    normalized.split("/").includes("..")
  ) {
    throw new ToolError(
      `${tool}: pattern must be relative to the workspace, without ".." or a leading slash: ${pattern}`,
    );
  }
  return normalized;
}

async function readFileImpl(root: string, args: unknown) {
  const tool = "fs.readFile";
  const o = asObject(args, tool);
  const input = getString(o, "path", tool);
  const lexical = resolveInWorkspace(root, input, tool);
  const abs = await resolveRealInWorkspace(root, lexical, tool, input);
  const offset = getOptionalPositiveInt(o, "offset", tool) ?? 1;
  const limit = Math.min(getOptionalPositiveInt(o, "limit", tool) ?? READ_DEFAULT_LINES, READ_MAX_LINES);

  let stat;
  try {
    stat = await fsp.stat(abs);
  } catch (err) {
    if (isErrno(err, "ENOENT")) throw new ToolError(`${tool}: file not found: ${input}`);
    throw new ToolError(`${tool}: ${errorMessage(err)}`);
  }
  if (stat.isDirectory()) {
    throw new ToolError(`${tool}: "${input}" is a directory; use tools.fs.listDir or tools.fs.glob`);
  }

  let raw: string;
  try {
    raw = await fsp.readFile(abs, "utf8");
  } catch (err) {
    throw new ToolError(`${tool}: ${errorMessage(err)}`);
  }

  const lines = raw.length === 0 ? [] : raw.split(/\r?\n/);
  const endsWithNewline = lines.length > 0 && lines[lines.length - 1] === "";
  if (endsWithNewline) lines.pop();
  const totalLines = lines.length;
  const startIdx = Math.min(Math.max(0, offset - 1), totalLines);
  const slice = lines.slice(startIdx, startIdx + limit);

  let content = slice.join("\n");
  // Reading through the end of the file preserves its trailing newline, so
  // readFile -> writeFile round-trips exactly.
  if (endsWithNewline && slice.length > 0 && startIdx + slice.length === totalLines) {
    content += "\n";
  }
  let truncated = startIdx + slice.length < totalLines;
  if (content.length > READ_MAX_CHARS) {
    content = content.slice(0, READ_MAX_CHARS);
    truncated = true;
  }

  return {
    path: relPath(root, lexical),
    content,
    startLine: slice.length > 0 ? startIdx + 1 : offset,
    endLine: slice.length > 0 ? startIdx + slice.length : offset,
    totalLines,
    truncated,
  };
}

async function writeFileImpl(root: string, args: unknown) {
  const tool = "fs.writeFile";
  const o = asObject(args, tool);
  const input = getString(o, "path", tool);
  const content = getString(o, "content", tool, { allowEmpty: true });
  const lexical = resolveInWorkspace(root, input, tool);
  const abs = await resolveRealInWorkspace(root, lexical, tool, input);

  let existed = false;
  try {
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) throw new ToolError(`${tool}: "${input}" is a directory`);
    existed = true;
  } catch (err) {
    if (err instanceof ToolError) throw err;
    if (!isErrno(err, "ENOENT")) throw new ToolError(`${tool}: ${errorMessage(err)}`);
  }

  try {
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await writeFileAtomic(abs, content);
  } catch (err) {
    throw new ToolError(`${tool}: ${errorMessage(err)}`);
  }

  return { path: relPath(root, lexical), bytes: Buffer.byteLength(content, "utf8"), created: !existed };
}

async function editFileImpl(root: string, args: unknown) {
  const tool = "fs.editFile";
  const o = asObject(args, tool);
  const input = getString(o, "path", tool);
  const oldString = getString(o, "oldString", tool);
  const newString = getString(o, "newString", tool, { allowEmpty: true });
  const replaceAll = getOptionalBoolean(o, "replaceAll", tool) ?? false;
  const lexical = resolveInWorkspace(root, input, tool);
  const abs = await resolveRealInWorkspace(root, lexical, tool, input);

  let raw: string;
  try {
    raw = await fsp.readFile(abs, "utf8");
  } catch (err) {
    if (isErrno(err, "ENOENT")) throw new ToolError(`${tool}: file not found: ${input}`);
    if (isErrno(err, "EISDIR")) throw new ToolError(`${tool}: "${input}" is a directory`);
    throw new ToolError(`${tool}: ${errorMessage(err)}`);
  }

  const plan = planEdit(raw, oldString, newString, replaceAll);
  const count = plan.count;
  if (count === 0) {
    throw new ToolError(
      `${tool}: oldString was not found in ${input}. Read the file again and copy the exact text (including whitespace and line endings).`,
    );
  }
  if (count > 1 && !replaceAll) {
    throw new ToolError(
      `${tool}: oldString matches ${count} times in ${input}. Add more surrounding context to make it unique, or set replaceAll: true.`,
    );
  }

  const next = plan.next;
  try {
    await writeFileAtomic(abs, next);
  } catch (err) {
    throw new ToolError(`${tool}: ${errorMessage(err)}`);
  }

  return { path: relPath(root, lexical), replacements: replaceAll ? count : 1 };
}

interface DirEntry {
  name: string;
  type: "file" | "directory" | "other";
  size?: number;
}

async function listDirImpl(root: string, args: unknown) {
  const tool = "fs.listDir";
  const o = asObject(args, tool);
  const input = getOptionalString(o, "path", tool) ?? ".";
  const lexical = resolveInWorkspace(root, input, tool);
  const abs = await resolveRealInWorkspace(root, lexical, tool, input);

  let dirents;
  try {
    dirents = await fsp.readdir(abs, { withFileTypes: true });
  } catch (err) {
    if (isErrno(err, "ENOENT")) throw new ToolError(`${tool}: directory not found: ${input}`);
    if (isErrno(err, "ENOTDIR")) throw new ToolError(`${tool}: "${input}" is not a directory`);
    throw new ToolError(`${tool}: ${errorMessage(err)}`);
  }

  const entries: DirEntry[] = await Promise.all(
    dirents.map(async (d) => {
      const type: DirEntry["type"] = d.isDirectory() ? "directory" : d.isFile() ? "file" : "other";
      if (type !== "file") return { name: d.name, type };
      try {
        const stat = await fsp.stat(path.join(abs, d.name));
        return { name: d.name, type, size: stat.size };
      } catch {
        return { name: d.name, type };
      }
    }),
  );

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === "directory" ? -1 : b.type === "directory" ? 1 : 0;
    return a.name.localeCompare(b.name);
  });

  return {
    path: relPath(root, lexical),
    entries: entries.slice(0, LIST_DIR_MAX_ENTRIES),
    total: entries.length,
    truncated: entries.length > LIST_DIR_MAX_ENTRIES,
  };
}

async function globFiles(
  root: string,
  patterns: string[],
  ignore: string[],
): Promise<string[]> {
  const matches = await tinyGlob(patterns, {
    cwd: root,
    ignore,
    onlyFiles: true,
    dot: false,
    expandDirectories: false,
    absolute: false,
    followSymbolicLinks: false,
  });
  // tinyglobby already returns relative POSIX paths; normalize and de-duplicate.
  return [...new Set(matches.map(toPosix))].sort();
}

async function globImpl(root: string, args: unknown) {
  const tool = "fs.glob";
  const o = asObject(args, tool);

  const rawPattern = o["pattern"];
  let patterns: string[];
  if (typeof rawPattern === "string" && rawPattern.length > 0) {
    patterns = [assertGlobPattern(rawPattern, tool)];
  } else if (
    Array.isArray(rawPattern) &&
    rawPattern.length > 0 &&
    rawPattern.every((p) => typeof p === "string" && p.length > 0)
  ) {
    patterns = (rawPattern as string[]).map((p) => assertGlobPattern(p, tool));
  } else {
    throw new ToolError(`${tool}: "pattern" must be a non-empty string or a non-empty array of strings`);
  }

  const ignore = [...DEFAULT_IGNORES];
  const extraIgnore = o["ignore"];
  if (extraIgnore !== undefined) {
    if (!Array.isArray(extraIgnore) || !extraIgnore.every((p) => typeof p === "string")) {
      throw new ToolError(`${tool}: "ignore" must be an array of glob strings when provided`);
    }
    ignore.push(...(extraIgnore as string[]).map((p) => assertGlobPattern(p, tool)));
  }

  const limit = Math.min(getOptionalPositiveInt(o, "limit", tool) ?? GLOB_DEFAULT_LIMIT, GLOB_MAX_LIMIT);
  let matches: string[];
  try {
    matches = await globFiles(root, patterns, ignore);
  } catch (err) {
    throw new ToolError(`${tool}: ${errorMessage(err)}`);
  }

  // Drop matches that are (or go through) symlinks escaping the workspace.
  const cache: { realRoot?: string } = {};
  const valid: string[] = [];
  const CHUNK = 64;
  for (let i = 0; i < matches.length; i += CHUNK) {
    const chunk = matches.slice(i, i + CHUNK);
    const realPaths = await Promise.all(chunk.map((file) => realInsideWorkspace(root, path.join(root, file), cache)));
    realPaths.forEach((real, idx) => {
      if (real !== null) valid.push(chunk[idx]!);
    });
  }

  return {
    files: valid.slice(0, limit),
    total: valid.length,
    truncated: valid.length > limit,
  };
}

async function grepImpl(root: string, args: unknown) {
  const tool = "fs.grep";
  const o = asObject(args, tool);
  const pattern = getString(o, "pattern", tool);
  const include = getOptionalString(o, "include", tool);
  const input = getOptionalString(o, "path", tool) ?? ".";
  const maxResults = Math.min(getOptionalPositiveInt(o, "maxResults", tool) ?? GREP_DEFAULT_LIMIT, GREP_MAX_LIMIT);
  const ignoreCase = getOptionalBoolean(o, "ignoreCase", tool) ?? false;

  let regex: RegExp;
  try {
    regex = new RegExp(pattern, ignoreCase ? "i" : "");
  } catch (err) {
    throw new ToolError(`${tool}: invalid regular expression: ${errorMessage(err)}`);
  }

  const targetAbs = resolveInWorkspace(root, input, tool);
  const targetReal = await resolveRealInWorkspace(root, targetAbs, tool, input);
  let targetStat;
  try {
    targetStat = await fsp.stat(targetReal);
  } catch (err) {
    if (isErrno(err, "ENOENT")) throw new ToolError(`${tool}: path not found: ${input}`);
    throw new ToolError(`${tool}: ${errorMessage(err)}`);
  }

  let files: string[];
  let singleReal: string | null = null;
  try {
    if (targetStat.isFile()) {
      files = [relPath(root, targetAbs)];
      singleReal = targetReal;
    } else if (targetStat.isDirectory()) {
      const dirRel = relPath(root, targetAbs);
      const prefix = dirRel === "." ? "" : `${dirRel}/`;
      const patterns = include ? [assertGlobPattern(include, tool)] : [`${prefix}**/*`];
      const found = await globFiles(root, patterns, DEFAULT_IGNORES);
      // When `include` is given alongside a directory, keep only files under that directory.
      files = found.filter((f) => prefix === "" || f === dirRel || f.startsWith(prefix));
    } else {
      throw new ToolError(`${tool}: "${input}" is neither a file nor a directory`);
    }
  } catch (err) {
    if (err instanceof ToolError) throw err;
    throw new ToolError(`${tool}: ${errorMessage(err)}`);
  }

  const matches: Array<{ file: string; line: number; text: string }> = [];
  let limitReached = false;
  const realCache: { realRoot?: string } = {};

  outer: for (const file of files) {
    const abs = path.join(root, file);
    const real = singleReal ?? (await realInsideWorkspace(root, abs, realCache));
    if (real === null) continue; // symlink (or path through one) that escapes the workspace
    let stat;
    try {
      stat = await fsp.stat(real);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > GREP_MAX_FILE_BYTES) continue;

    let buf: Buffer;
    try {
      buf = await fsp.readFile(real);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue; // binary file

    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? "";
      if (!regex.test(line)) continue;
      const text = line.trim();
      matches.push({
        file,
        line: i + 1,
        text: text.length > GREP_MAX_LINE_CHARS ? `${text.slice(0, GREP_MAX_LINE_CHARS)}…` : text,
      });
      if (matches.length >= maxResults) {
        limitReached = true;
        break outer;
      }
    }
  }

  return { matches, truncated: limitReached };
}

export function createFsNamespace(workspaceRoot: string): ToolNamespace {
  const tools: ToolSpec[] = [
    {
      name: "readFile",
      description:
        "Read a UTF-8 text file. offset is the 1-based first line (default 1); limit is the number of lines (default 400, max 4000). Returns content plus line info; truncated is true when more lines or characters exist.",
      signature:
        "function readFile(args: { path: string; offset?: number; limit?: number }): Promise<{ path: string; content: string; startLine: number; endLine: number; totalLines: number; truncated: boolean }>;",
      run: (args) => readFileImpl(workspaceRoot, args),
    },
    {
      name: "writeFile",
      description:
        "Create or overwrite a file with UTF-8 text. Parent directories are created automatically. created is false when an existing file was overwritten.",
      signature:
        "function writeFile(args: { path: string; content: string }): Promise<{ path: string; bytes: number; created: boolean }>;",
      run: (args) => writeFileImpl(workspaceRoot, args),
    },
    {
      name: "editFile",
      description:
        "Replace an exact substring in an existing file. oldString must match exactly once unless replaceAll is true. Fails with a clear error when oldString is missing or ambiguous, so read the file first.",
      signature:
        "function editFile(args: { path: string; oldString: string; newString: string; replaceAll?: boolean }): Promise<{ path: string; replacements: number }>;",
      run: (args) => editFileImpl(workspaceRoot, args),
    },
    {
      name: "listDir",
      description:
        "List entries in a directory (default: workspace root). Directories come first. Paths are relative to the workspace root; use \".\" for the root.",
      signature:
        "function listDir(args?: { path?: string }): Promise<{ path: string; entries: Array<{ name: string; type: \"file\" | \"directory\" | \"other\"; size?: number }>; total: number; truncated: boolean }>;",
      run: (args) => listDirImpl(workspaceRoot, args),
    },
    {
      name: "glob",
      description:
        "Find files by glob pattern, e.g. \"src/**/*.ts\". node_modules and .git are ignored by default; pass ignore globs to exclude more. Returns workspace-relative POSIX paths, sorted.",
      signature:
        "function glob(args: { pattern: string | string[]; ignore?: string[]; limit?: number }): Promise<{ files: string[]; total: number; truncated: boolean }>;",
      run: (args) => globImpl(workspaceRoot, args),
    },
    {
      name: "grep",
      description:
        "Search file contents with a JavaScript regular expression. Returns matching lines (trimmed, max 300 chars) with file and 1-based line number. Restrict with include (a glob relative to the workspace root, e.g. \"src/**/*.ts\") and/or path (a file or directory). Skips binary files and files over 1 MB.",
      signature:
        "function grep(args: { pattern: string; include?: string; path?: string; maxResults?: number; ignoreCase?: boolean }): Promise<{ matches: Array<{ file: string; line: number; text: string }>; truncated: boolean }>;",
      run: (args) => grepImpl(workspaceRoot, args),
    },
  ];

  return { name: "fs", tools };
}
