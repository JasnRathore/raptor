import { spawn } from "node:child_process";
import path from "node:path";
import { resolveInWorkspace, toPosix } from "./fs.js";
import { scrubbedEnv } from "./shell.js";
import { ToolError, type ToolNamespace, type ToolSpec } from "./types.js";
import {
  asObject,
  errorMessage,
  getOptionalBoolean,
  getOptionalPositiveInt,
  getOptionalString,
} from "./validate.js";

const GIT_TIMEOUT_MS = 30_000;
const MAX_STATUS_ENTRIES = 2_000;
const MAX_STATUS_CHARS = 2_000_000;
const MAX_LOG_CHARS = 1_000_000;
const MAX_DIFF_CHARS = 60_000;
const DEFAULT_LOG_LIMIT = 10;
const MAX_LOG_LIMIT = 50;
const MAX_CONTEXT_LINES = 20;

export interface GitStatusEntry {
  path: string;
  status: string;
  origPath?: string;
}

export interface GitStatus {
  branch: string | null;
  detached: boolean;
  commit: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: GitStatusEntry[];
  unstaged: GitStatusEntry[];
  untracked: string[];
  conflicted: GitStatusEntry[];
  clean: boolean;
  truncated: boolean;
}

export interface GitLogEntry {
  hash: string;
  author: string;
  date: string;
  subject: string;
}

interface GitResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
}

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function gitErrorText(stderr: string, stdout: string): string {
  const raw = stripAnsi(stderr.trim().length > 0 ? stderr : stdout).trim();
  const first = raw.split(/\r?\n/).find((l) => l.trim().length > 0) ?? raw;
  const clipped = first.length > 400 ? first.slice(0, 400) + "\u2026" : first;
  return clipped || "git failed";
}

function runGit(
  root: string,
  args: string[],
  opts: { maxChars?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<GitResult> {
  const maxChars = opts.maxChars ?? 2_000_000;
  const timeoutMs = opts.timeoutMs ?? GIT_TIMEOUT_MS;
  if (opts.signal?.aborted) {
    return Promise.resolve({ exitCode: null, stdout: "", stderr: "", truncated: false, timedOut: false, aborted: true });
  }
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      ...scrubbedEnv(),
      GIT_PAGER: "cat",
      PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    };
    let child;
    try {
      child = spawn("git", ["--no-pager", "-C", root, "-c", "core.quotepath=false", "-c", "color.ui=false", ...args], {
        cwd: root,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ exitCode: null, stdout: "", stderr: errorMessage(err), truncated: false, timedOut: false, aborted: false });
      return;
    }

    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const settle = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, stdout, stderr, truncated, timedOut, aborted });
    };
    const onAbort = () => {
      if (settled) return;
      aborted = true;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      // Do not hang forever if a child ignores the signal.
      const fallback = setTimeout(() => settle(null), 2_000);
      fallback.unref();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      const fallback = setTimeout(() => settle(null), 2_000);
      fallback.unref();
    }, timeoutMs);

    const append = (chunk: Buffer, stream: "stdout" | "stderr") => {
      const text = chunk.toString("utf8");
      if (stream === "stdout") {
        if (stdout.length + text.length > maxChars) truncated = true;
        if (stdout.length < maxChars) stdout = (stdout + text).slice(0, maxChars);
      } else {
        if (stderr.length < 20_000) stderr = (stderr + text).slice(0, 20_000);
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => append(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => append(chunk, "stderr"));
    child.on("error", (err) => {
      stderr = `${stderr}${stderr ? "\n" : ""}${err.message}`;
      settle(null);
    });
    child.on("close", (code) => settle(code));
  });
}

async function runGitChecked(
  tool: string,
  root: string,
  args: string[],
  opts: { maxChars?: number; signal?: AbortSignal } = {},
): Promise<GitResult & { stdout: string }> {
  const result = await runGit(root, args, opts);
  if (result.aborted) throw new ToolError(`${tool}: interrupted`);
  if (result.timedOut) throw new ToolError(`${tool}: git command timed out`);
  if (result.exitCode !== 0) throw new ToolError(`${tool}: ${gitErrorText(result.stderr, result.stdout)}`);
  return result as GitResult & { stdout: string };
}

function checkRef(ref: string | undefined, tool: string): string | undefined {
  if (ref === undefined) return undefined;
  if (ref.startsWith("-")) throw new ToolError(`${tool}: "ref" must not start with "-": ${ref}`);
  if (ref.includes("\0") || /[\r\n]/.test(ref)) throw new ToolError(`${tool}: "ref" contains invalid characters`);
  return ref;
}

/** Git pathspec for a workspace path, forced literal so names starting with ":" are not pathspec magic. */
function gitPathSpec(root: string, input: string, tool: string): string {
  const abs = resolveInWorkspace(root, input, tool);
  const rel = path.relative(root, abs);
  if (rel === "") throw new ToolError(`${tool}: "path" must name a file or directory inside the workspace`);
  return `:(literal)${toPosix(rel)}`;
}

/** Parse `git status --porcelain=v2 --branch -z` output. */
export function parseStatusPorcelainV2(output: string): GitStatus {
  let branch: string | null = null;
  let detached = false;
  let commit: string | null = null;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const staged: GitStatusEntry[] = [];
  const unstaged: GitStatusEntry[] = [];
  const untracked: string[] = [];
  const conflicted: GitStatusEntry[] = [];
  let truncated = false;
  let count = 0;

  const add = (list: Array<GitStatusEntry | string>, entry: GitStatusEntry | string, kind: "path" | "entry"): boolean => {
    if (count >= MAX_STATUS_ENTRIES) {
      truncated = true;
      return false;
    }
    count++;
    list.push(entry);
    return true;
  };

  const tokens = output.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const rec = tokens[i] ?? "";
    if (rec.length === 0) continue;
    if (rec.startsWith("# ")) {
      const head = rec.slice(2);
      if (head.startsWith("branch.oid ")) {
        const value = head.slice("branch.oid ".length).trim();
        commit = value === "(initial)" ? null : value;
      } else if (head.startsWith("branch.head ")) {
        const value = head.slice("branch.head ".length).trim();
        if (value === "(detached)") {
          detached = true;
          branch = null;
        } else {
          branch = value;
        }
      } else if (head.startsWith("branch.upstream ")) {
        upstream = head.slice("branch.upstream ".length).trim();
      } else if (head.startsWith("branch.ab ")) {
        const m = /^\+(\d+) -(\d+)$/.exec(head.slice("branch.ab ".length).trim());
        if (m !== null) {
          ahead = Number(m[1]);
          behind = Number(m[2]);
        }
      }
      continue;
    }
    if (rec.startsWith("? ")) {
      add(untracked, rec.slice(2), "path");
      continue;
    }
    if (rec.startsWith("1 ")) {
      // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
      const parts = rec.split(" ");
      const xy = parts[1] ?? "..";
      const file = parts.slice(8).join(" ");
      const x = xy.charAt(0);
      const y = xy.charAt(1);
      if (x !== "." && x !== " ") add(staged, { path: file, status: x }, "entry");
      if (y !== "." && y !== " ") add(unstaged, { path: file, status: y }, "entry");
      continue;
    }
    if (rec.startsWith("2 ")) {
      // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0
      const parts = rec.split(" ");
      const xy = parts[1] ?? "..";
      const file = parts.slice(9).join(" ");
      const origPath = tokens[i + 1] ?? "";
      i++;
      const x = xy.charAt(0);
      const y = xy.charAt(1);
      if (x !== "." && x !== " ") add(staged, { path: file, status: x, ...(origPath ? { origPath } : {}) }, "entry");
      if (y !== "." && y !== " ") add(unstaged, { path: file, status: y, ...(origPath ? { origPath } : {}) }, "entry");
      continue;
    }
    if (rec.startsWith("u ")) {
      // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
      const parts = rec.split(" ");
      const xy = parts[1] ?? "UU";
      const file = parts.slice(10).join(" ");
      add(conflicted, { path: file, status: xy }, "entry");
      continue;
    }
  }

  const clean = staged.length === 0 && unstaged.length === 0 && untracked.length === 0 && conflicted.length === 0;
  return { branch, detached, commit, upstream, ahead, behind, staged, unstaged, untracked, conflicted, clean, truncated };
}

async function statusImpl(root: string, args: unknown, getSignal?: () => AbortSignal | undefined) {
  const tool = "git.status";
  asObject(args, tool);
  const result = await runGitChecked(
    tool,
    root,
    ["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"],
    { maxChars: MAX_STATUS_CHARS, ...(getSignal?.() ? { signal: getSignal() } : {}) },
  );
  const status = parseStatusPorcelainV2(result.stdout);
  if (result.truncated) status.truncated = true;
  return status;
}

async function diffImpl(root: string, args: unknown, getSignal?: () => AbortSignal | undefined) {
  const tool = "git.diff";
  const o = asObject(args, tool);
  const rawPath = getOptionalString(o, "path", tool);
  const staged = getOptionalBoolean(o, "staged", tool) ?? false;
  const ref = checkRef(getOptionalString(o, "ref", tool), tool);
  const rawContext = o["contextLines"];
  let contextLines = 3;
  if (rawContext !== undefined && rawContext !== null) {
    if (
      typeof rawContext !== "number" ||
      !Number.isInteger(rawContext) ||
      rawContext < 0 ||
      rawContext > MAX_CONTEXT_LINES
    ) {
      throw new ToolError(`${tool}: "contextLines" must be an integer from 0 to ${MAX_CONTEXT_LINES}`);
    }
    contextLines = rawContext;
  }

  const gitArgs = ["diff", "--no-color", "--no-ext-diff", "--no-textconv", `-U${contextLines}`];
  if (staged) gitArgs.push("--cached");
  gitArgs.push("--end-of-options");
  if (ref !== undefined) gitArgs.push(ref);
  gitArgs.push("--");
  if (rawPath !== undefined) gitArgs.push(gitPathSpec(root, rawPath, tool));

  const result = await runGitChecked(tool, root, gitArgs, {
    maxChars: MAX_DIFF_CHARS,
    ...(getSignal?.() ? { signal: getSignal() } : {}),
  });
  return { diff: result.stdout, truncated: result.truncated };
}

async function logImpl(root: string, args: unknown, getSignal?: () => AbortSignal | undefined) {
  const tool = "git.log";
  const o = asObject(args, tool);
  const rawLimit = getOptionalPositiveInt(o, "limit", tool);
  const limit = Math.min(rawLimit ?? DEFAULT_LOG_LIMIT, MAX_LOG_LIMIT);
  const rawPath = getOptionalString(o, "path", tool);
  const ref = checkRef(getOptionalString(o, "ref", tool), tool);

  const gitArgs = ["log", "--no-color", "--format=%H%x1f%an%x1f%aI%x1f%s%x00", "-n", String(limit)];
  if (ref !== undefined) gitArgs.push("--end-of-options", ref);
  gitArgs.push("--");
  if (rawPath !== undefined) gitArgs.push(gitPathSpec(root, rawPath, tool));

  const result = await runGit(root, gitArgs, {
    maxChars: MAX_LOG_CHARS,
    ...(getSignal?.() ? { signal: getSignal() } : {}),
  });
  if (result.aborted) throw new ToolError(`${tool}: interrupted`);
  if (result.timedOut) throw new ToolError(`${tool}: git command timed out`);
  if (result.exitCode !== 0) {
    const message = gitErrorText(result.stderr, result.stdout);
    // An unborn branch (fresh `git init`, no commits) is not an error for log.
    if (ref === undefined && /does not have any commits yet|bad default revision 'HEAD'/.test(message)) {
      return { commits: [] as GitLogEntry[] };
    }
    throw new ToolError(`${tool}: ${message}`);
  }

  const commits: GitLogEntry[] = [];
  for (const record of result.stdout.split("\0")) {
    const text = record.replace(/^\r?\n/, "");
    if (text.length === 0) continue;
    const parts = text.split("\x1f");
    if (parts.length < 4) continue;
    const hash = parts[0] ?? "";
    const author = parts[1] ?? "";
    const date = parts[2] ?? "";
    const subject = parts.slice(3).join("\x1f");
    if (hash.length > 0) commits.push({ hash, author, date, subject });
  }
  return { commits };
}

export function createGitNamespace(opts: {
  workspaceRoot: string;
  /** Signal for the current turn, so an interrupt stops a running git command. */
  getSignal?: () => AbortSignal | undefined;
}): ToolNamespace {
  const tools: ToolSpec[] = [
    {
      name: "status",
      description:
        "Read-only git status for the repository containing the workspace. Returns branch, commit, upstream and ahead/behind counts, plus staged, unstaged, untracked and conflicted paths. clean is true when there is nothing to report. Throws when the workspace is not in a git repository.",
      signature:
        "function status(): Promise<{ branch: string | null; detached: boolean; commit: string | null; upstream: string | null; ahead: number; behind: number; staged: Array<{ path: string; status: string; origPath?: string }>; unstaged: Array<{ path: string; status: string; origPath?: string }>; untracked: string[]; conflicted: Array<{ path: string; status: string }>; clean: boolean; truncated: boolean }>;",
      run: (args) => statusImpl(opts.workspaceRoot, args, opts.getSignal),
    },
    {
      name: "diff",
      description:
        "Read-only git diff (no colors, no external diff/textconv). By default compares the working tree with the index (unstaged changes). staged: true compares the index with HEAD (or ref). ref compares ref with the working tree (or with the index when staged is true). Optionally limit to a workspace path and set context lines (0-20, default 3). Output is capped at about 60,000 characters; truncated is true when cut.",
      signature:
        "function diff(args?: { path?: string; staged?: boolean; ref?: string; contextLines?: number }): Promise<{ diff: string; truncated: boolean }>;",
      run: (args) => diffImpl(opts.workspaceRoot, args, opts.getSignal),
    },
    {
      name: "log",
      description:
        "Read-only git log (most recent first) with hash, author, ISO date and subject. limit defaults to 10 (max 50). Optionally filter by workspace path or start from ref. Returns an empty list in a repository with no commits yet.",
      signature:
        "function log(args?: { limit?: number; path?: string; ref?: string }): Promise<{ commits: Array<{ hash: string; author: string; date: string; subject: string }> }>;",
      run: (args) => logImpl(opts.workspaceRoot, args, opts.getSignal),
    },
  ];
  return { name: "git", tools };
}
