import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeCookieInput, parseCookieHeader, sessionKeyOf } from "./claude-web.js";

export interface StoredConfig {
  /** Saved claude.ai `sessionKey` cookie value (the shape codemode writes). */
  sessionKey?: string;
  /** Alternative: a full Cookie header. */
  cookie?: string;
}

export interface ConfigPaths {
  home: string;
  file: string;
  /** Persistent REPL history (one JSON-encoded entry per line). */
  historyFile: string;
}

export type CredentialSource = "env:CLAUDE_SESSION_KEY" | "env:CLAUDE_COOKIE" | "config" | "login";

export interface ResolvedCredential {
  /** Normalized Cookie header. */
  cookie: string;
  source: CredentialSource;
  sessionKey: string;
}

function headerOf(jar: Map<string, string>): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

function mergeCookie(jar: Map<string, string>, raw: string): void {
  if (raw.trim().length === 0) return;
  for (const [name, value] of parseCookieHeader(normalizeCookieInput(raw))) jar.set(name, value);
}

/** Where codemode keeps its config. `CODEMODE_HOME` overrides `~/.codemode`. */
export function getConfigPaths(env: NodeJS.ProcessEnv = process.env): ConfigPaths {
  const override = env.CODEMODE_HOME?.trim();
  const home = override && override.length > 0 ? path.resolve(override) : path.join(os.homedir(), ".codemode");
  return { home, file: path.join(home, "config.json"), historyFile: path.join(home, "history") };
}

/**
 * Pick the credential to use. Environment variables win over the saved config;
 * when both CLAUDE_COOKIE and CLAUDE_SESSION_KEY are set their cookies are merged
 * (so CF cookies from the browser can accompany a fresh sessionKey). Returns
 * null when no sessionKey is available.
 */
export function resolveCookie(env: NodeJS.ProcessEnv, stored: StoredConfig | null): ResolvedCredential | null {
  const envJar = new Map<string, string>();
  const envCookie = env.CLAUDE_COOKIE?.trim() ?? "";
  const envSession = env.CLAUDE_SESSION_KEY?.trim() ?? "";
  mergeCookie(envJar, envCookie);
  mergeCookie(envJar, envSession);
  const envKey = envJar.get("sessionKey") ?? "";
  if (envKey.length > 0) {
    return {
      cookie: headerOf(envJar),
      source: envSession.length > 0 ? "env:CLAUDE_SESSION_KEY" : "env:CLAUDE_COOKIE",
      sessionKey: envKey,
    };
  }

  if (stored !== null) {
    const jar = new Map<string, string>();
    if (typeof stored.cookie === "string") mergeCookie(jar, stored.cookie);
    if (typeof stored.sessionKey === "string") mergeCookie(jar, stored.sessionKey);
    const key = jar.get("sessionKey") ?? "";
    if (key.length > 0) {
      // Put sessionKey first for readability of logs/errors.
      jar.delete("sessionKey");
      const ordered = new Map<string, string>([["sessionKey", key], ...jar]);
      return { cookie: headerOf(ordered), source: "config", sessionKey: key };
    }
  }
  return null;
}

function parseStored(raw: string): StoredConfig | null {
  try {
    const json: unknown = JSON.parse(raw);
    if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
    const obj = json as Record<string, unknown>;
    const out: StoredConfig = {};
    const sessionKey = typeof obj["sessionKey"] === "string" ? obj["sessionKey"].trim() : "";
    const cookie = typeof obj["cookie"] === "string" ? obj["cookie"].trim() : "";
    if (sessionKey.length > 0) out.sessionKey = sessionKey;
    if (cookie.length > 0) out.cookie = cookie;
    return out.sessionKey !== undefined || out.cookie !== undefined ? out : null;
  } catch {
    return null;
  }
}

/** Read `config.json`. Missing or unreadable files are treated as "no config". */
export async function loadConfig(paths: ConfigPaths): Promise<StoredConfig | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(paths.file, "utf8");
  } catch {
    return null;
  }
  return parseStored(raw);
}

/** Delete the saved session file. Returns true when a file was removed. */
export async function clearConfig(paths: ConfigPaths): Promise<boolean> {
  try {
    await fsp.unlink(paths.file);
    return true;
  } catch (err) {
    if (typeof err === "object" && err !== null && (err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

const HISTORY_LIMIT = 500;

/**
 * Read persistent REPL history (oldest first). Each line of the file is one
 * JSON-encoded entry, so multi-line entries survive a round-trip. Missing or
 * corrupt files simply yield fewer (or no) entries.
 */
export async function loadHistory(paths: ConfigPaths, limit = HISTORY_LIMIT): Promise<string[]> {
  let raw: string;
  try {
    raw = await fsp.readFile(paths.historyFile, "utf8");
  } catch {
    return [];
  }
  const entries: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === "string" && parsed.length > 0) entries.push(parsed);
    } catch {
      // Tolerate a plain-text history file (one entry per line).
      entries.push(line);
    }
  }
  return entries.slice(-limit);
}

/** Save REPL history (oldest first), keeping only the newest entries. */
export async function saveHistory(paths: ConfigPaths, entries: string[], limit = HISTORY_LIMIT): Promise<void> {
  const kept = entries.filter((entry) => entry.length > 0).slice(-limit);
  if (kept.length === 0) return;
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  const body = `${kept.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
  await fsp.writeFile(paths.historyFile, body, { encoding: "utf8", mode: 0o600 });
  try {
    await fsp.chmod(paths.historyFile, 0o600);
  } catch {
    /* best effort (Windows ignores POSIX modes) */
  }
}

/** Save the sessionKey found in `cookie` to `config.json` (mode 0600). */
export async function saveConfigCookie(paths: ConfigPaths, cookie: string): Promise<void> {
  const key = sessionKeyOf(normalizeCookieInput(cookie));
  if (key.length === 0) throw new Error("There is no sessionKey to save.");
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  await fsp.writeFile(paths.file, `${JSON.stringify({ sessionKey: key }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  try {
    await fsp.chmod(paths.file, 0o600);
  } catch {
    /* best effort (Windows ignores POSIX modes) */
  }
}
