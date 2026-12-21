import { promises as fsp } from "node:fs";
import path from "node:path";
import { ToolError } from "./types.js";
import { errorMessage } from "./validate.js";

const CRLF = "\r\n";

function isErrno(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === code;
}

/** Number of non-overlapping occurrences of needle in haystack (0 for an empty needle). */
export function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count++;
    from = at + needle.length;
  }
}

export interface EditPlan {
  /** How many times oldString matched (0 when it was not found). */
  count: number;
  /** The file content after the edit (the original content when count is 0). */
  next: string;
}

/**
 * Plan an exact-text edit. The model writes "\n" but files on Windows often
 * use "\r\n", so when the exact text is not found and the file uses CRLF
 * throughout (or the model sent CRLF for an LF file), the match is retried
 * with line endings normalised. A CRLF file is written back with CRLF.
 * Files with mixed line endings are only ever matched exactly.
 */
export function planEdit(raw: string, oldString: string, newString: string, replaceAll: boolean): EditPlan {
  let count = countOccurrences(raw, oldString);
  let haystack = raw;
  let search = oldString;
  let replacement = newString;
  let restoreCrlf = false;

  if (count === 0) {
    const crlfOnly = raw.includes(CRLF) && !raw.split(CRLF).join("").includes("\n");
    const oldLf = oldString.split(CRLF).join("\n");
    if (crlfOnly || oldLf !== oldString) {
      const normalised = crlfOnly ? raw.split(CRLF).join("\n") : raw;
      const n = countOccurrences(normalised, oldLf);
      if (n > 0) {
        count = n;
        haystack = normalised;
        search = oldLf;
        replacement = newString.split(CRLF).join("\n");
        restoreCrlf = crlfOnly;
      }
    }
  }

  if (count === 0) return { count: 0, next: raw };

  let next: string;
  if (replaceAll) {
    next = haystack.split(search).join(replacement);
  } else {
    // Slicing (not String.replace) keeps "$&" and "$1" in the replacement literal.
    const at = haystack.indexOf(search);
    next = haystack.slice(0, at) + replacement + haystack.slice(at + search.length);
  }
  if (restoreCrlf) next = next.split("\n").join(CRLF);
  return { count, next };
}

/**
 * Write a file by writing a temporary sibling and renaming it over the target,
 * so an interrupt cannot leave a half-written file. Falls back to an in-place
 * write when the rename is refused (for example a file another program holds
 * open on Windows).
 */
export async function writeFileAtomic(target: string, content: string | Uint8Array): Promise<void> {
  const dir = path.dirname(target);
  const tmp = path.join(dir, "." + path.basename(target) + "." + process.pid + "." + Date.now().toString(36) + ".tmp");
  let mode: number | undefined;
  try {
    mode = (await fsp.stat(target)).mode & 0o777;
  } catch {
    /* new file */
  }
  try {
    await fsp.writeFile(tmp, content, "utf8");
    if (mode !== undefined) await fsp.chmod(tmp, mode).catch(() => undefined);
    await fsp.rename(tmp, target);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    if (isErrno(err, "EPERM") || isErrno(err, "EBUSY") || isErrno(err, "EACCES") || isErrno(err, "EXDEV")) {
      await fsp.writeFile(target, content, "utf8");
      return;
    }
    throw err;
  }
}

/**
 * Like the lexical workspace check, but follows symlinks and junctions: the
 * real location of the path (or of its deepest existing ancestor) must stay
 * inside the real workspace root. Returns the real absolute path to operate on.
 */
export async function resolveRealInWorkspace(root: string, abs: string, tool: string, input: string): Promise<string> {
  let realRoot: string;
  try {
    realRoot = await fsp.realpath(root);
  } catch {
    return abs;
  }
  let probe = abs;
  for (;;) {
    try {
      const real = await fsp.realpath(probe);
      const tail = path.relative(probe, abs);
      const full = tail === "" ? real : path.join(real, tail);
      const rel = path.relative(realRoot, full);
      if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
        throw new ToolError(tool + ': path "' + input + '" resolves outside the workspace (symlink or junction)');
      }
      return full;
    } catch (err) {
      if (err instanceof ToolError) throw err;
      if (!isErrno(err, "ENOENT") && !isErrno(err, "ENOTDIR")) throw new ToolError(tool + ": " + errorMessage(err));
      let isLink = false;
      try {
        isLink = (await fsp.lstat(probe)).isSymbolicLink();
      } catch {
        /* nothing at this level */
      }
      if (isLink) throw new ToolError(tool + ': "' + input + '" goes through a broken symlink');
      const parent = path.dirname(probe);
      if (parent === probe) return abs;
      probe = parent;
    }
  }
}
