/**
 * The workspace file list behind @file suggestions. Inside a git repository it
 * comes from git, so ignored files stay out; elsewhere the folder is walked.
 * The list is cached and refreshed at most every ten seconds.
 */
import { execFile, execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";

const REFRESH_MS = 10_000;
const MAX_ENTRIES = 100_000;
const MAX_WALKED = 20_000;
const GIT_ARGS = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
const GIT_OPTIONS = { encoding: "utf8" as const, maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 5000 };

/** Files plus every directory that holds one (directories end in "/"). */
function withDirectories(files: readonly string[]): string[] {
  const entries = new Set<string>();
  for (const file of files.slice(0, MAX_ENTRIES)) {
    for (let at = file.indexOf("/"); at >= 0; at = file.indexOf("/", at + 1)) entries.add(file.slice(0, at + 1));
    entries.add(file);
  }
  return [...entries];
}

function walk(root: string): string[] {
  const found: string[] = [];
  const pending = [""];
  for (let next = 0; next < pending.length && found.length < MAX_WALKED; next++) {
    const dir = pending[next] as string;
    try {
      for (const e of readdirSync(path.join(root, dir), { withFileTypes: true })) {
        if (e.name === "node_modules" || e.name.startsWith(".")) continue;
        if (e.isDirectory()) pending.push(dir + e.name + "/");
        found.push(dir + e.name + (e.isDirectory() ? "/" : ""));
      }
    } catch {
      // unreadable folder
    }
  }
  return found;
}

const parse = (output: string): string[] => withDirectories(output.split("\0").filter(Boolean));

export function createFileIndex(root: string): () => readonly string[] {
  let entries: string[] | null = null;
  let git = true;
  let loadedAt = 0;
  let refreshing = false;
  return () => {
    if (entries !== null && (refreshing || Date.now() - loadedAt < REFRESH_MS)) return entries;
    if (entries !== null && git) {
      // Serve the old list and swap the new one in when git is done.
      refreshing = true;
      execFile("git", GIT_ARGS, { ...GIT_OPTIONS, cwd: root }, (error, stdout) => {
        refreshing = false;
        loadedAt = Date.now();
        if (!error) entries = parse(stdout);
      });
      return entries;
    }
    try {
      entries = parse(execFileSync("git", GIT_ARGS, { ...GIT_OPTIONS, cwd: root, stdio: ["ignore", "pipe", "ignore"] }));
      git = true;
    } catch {
      entries = walk(root);
      git = false;
    }
    loadedAt = Date.now();
    return entries;
  };
}
