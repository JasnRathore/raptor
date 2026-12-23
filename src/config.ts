import { existsSync } from "node:fs";
import { envVar } from "./env.js";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeCookieInput, parseCookieHeader, sessionKeyOf } from "./claude-web.js";

export interface StoredConfig {
  /** Saved claude.ai `sessionKey` cookie value (the shape raptor writes). */
  sessionKey?: string;
  /** Alternative: a full Cookie header. */
  cookie?: string;
  /** Named accounts for /account switching: name to sessionKey. */
  activeAccount?: string;
  accounts?: Record<string, string>;
}

export const ACCOUNT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;

function parseAccounts(raw: unknown): Record<string, string> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!ACCOUNT_NAME_RE.test(name) || typeof value !== "string") continue;
    const key = value.trim();
    if (key.length > 0) out[name] = key;
  }
  return Object.keys(out).length > 0 ? out : null;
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

/** ~/.raptor, or an existing ~/.codemode while there is no ~/.raptor yet. */
function defaultHome(userHome: string): string {
  const current = path.join(userHome, ".raptor");
  const legacy = path.join(userHome, ".codemode");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

/** Where raptor keeps its config. `RAPTOR_HOME` overrides `~/.raptor`. */
export function getConfigPaths(env: NodeJS.ProcessEnv = process.env, userHome: string = os.homedir()): ConfigPaths {
  const override = envVar(env, "HOME")?.trim();
  const home = override && override.length > 0 ? path.resolve(override) : defaultHome(userHome);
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
    const accounts = parseAccounts(obj["accounts"]);
    if (accounts !== null) out.accounts = accounts;
    const active = obj["activeAccount"];
    if (typeof active === "string" && accounts && Object.hasOwn(accounts, active)) out.activeAccount = active;
    return out.sessionKey !== undefined || out.cookie !== undefined || out.accounts !== undefined ? out : null;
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

async function readRawConfig(paths: ConfigPaths): Promise<Record<string, unknown>> {
  try {
    const json: unknown = JSON.parse(await fsp.readFile(paths.file, "utf8"));
    return json !== null && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const CONFIG_LOCK_RETRY_MS = 15;
const CONFIG_LOCK_TIMEOUT_MS = 15_000;
const CONFIG_LOCK_STALE_MS = 60_000;

/**
 * Serialize config changes across processes (parallel desktop sessions share
 * one config.json). The lock is an exclusively created sibling file; a stale
 * one left by a crashed process is cleared after a minute.
 */
export async function withConfigLock<T>(paths: ConfigPaths, fn: () => Promise<T>): Promise<T> {
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  const lockFile = `${paths.file}.lock`;
  const started = Date.now();
  for (;;) {
    let handle: Awaited<ReturnType<typeof fsp.open>>;
    try {
      handle = await fsp.open(lockFile, "wx", 0o600);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Windows reports EPERM, not EEXIST, while a released lock is still being deleted.
      const deleting = code === "EPERM" && process.platform === "win32";
      if (code !== "EEXIST" && !deleting) throw err;
      // Checked before the stat so that a lasting EPERM (no lock file to stat) still ends.
      if (Date.now() - started > CONFIG_LOCK_TIMEOUT_MS) {
        if (deleting) throw err;
        throw new Error(`Timed out waiting for ${lockFile}.`);
      }
      try {
        const info = await fsp.stat(lockFile);
        if (Date.now() - info.mtimeMs > CONFIG_LOCK_STALE_MS) {
          await fsp.rm(lockFile, { force: true }).catch(() => {});
          continue;
        }
      } catch {
        // Released between our open and stat: retry after the usual short wait.
      }
      await new Promise((resolve) => setTimeout(resolve, CONFIG_LOCK_RETRY_MS + Math.random() * 20));
      continue;
    }
    try {
      await handle.writeFile(`${process.pid}\n${Date.now()}\n`, "utf8").catch(() => {});
      return await fn();
    } finally {
      await handle.close().catch(() => {});
      await fsp.rm(lockFile, { force: true }).catch(() => {});
    }
  }
}

async function writeRawConfig(paths: ConfigPaths, value: Record<string, unknown>): Promise<void> {
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  const body = `${JSON.stringify(value, null, 2)}\n`;
  // Write a sibling temp file and rename it over config.json so a reader in
  // another parallel session never observes a half-written file.
  const temp = `${paths.file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fsp.writeFile(temp, body, { encoding: "utf8", mode: 0o600 });
    try {
      await fsp.chmod(temp, 0o600);
    } catch {
      /* best effort (Windows ignores POSIX modes) */
    }
    try {
      await fsp.rename(temp, paths.file);
    } catch {
      // Windows can refuse to replace a file another process is reading.
      await fsp.writeFile(paths.file, body, { encoding: "utf8", mode: 0o600 });
      await fsp.rm(temp, { force: true }).catch(() => {});
    }
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
  try {
    await fsp.chmod(paths.file, 0o600);
  } catch {
    /* best effort (Windows ignores POSIX modes) */
  }
}

/** Save the sessionKey found in `cookie` to `config.json` (mode 0600). Saved accounts are kept. */
export async function saveConfigCookie(paths: ConfigPaths, cookie: string): Promise<void> {
  const key = sessionKeyOf(normalizeCookieInput(cookie));
  if (key.length === 0) throw new Error("There is no sessionKey to save.");
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const accounts = parseAccounts(raw["accounts"]);
    await writeRawConfig(paths, { activeAccount: raw["activeAccount"], sessionKey: key, ...(accounts !== null ? { accounts } : {}) });
  });
}

/** Save (or replace) a named account's sessionKey without touching the default session. */
export async function saveAccount(paths: ConfigPaths, name: string, cookie: string): Promise<void> {
  if (!ACCOUNT_NAME_RE.test(name)) throw new Error("Account names use letters, digits, '.', '_' or '-' (max 32 characters).");
  const key = sessionKeyOf(normalizeCookieInput(cookie));
  if (key.length === 0) throw new Error("There is no sessionKey to save.");
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const accounts = parseAccounts(raw["accounts"]) ?? {};
    accounts[name] = key;
    const sessionKey = typeof raw["sessionKey"] === "string" ? raw["sessionKey"] : "";
    await writeRawConfig(paths, { activeAccount: raw["activeAccount"], ...(sessionKey.length > 0 ? { sessionKey } : {}), accounts });
  });
}

/** Forget a named account. Returns true when it existed. */
export async function removeAccount(paths: ConfigPaths, name: string): Promise<boolean> {
  return withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const accounts = parseAccounts(raw["accounts"]);
    if (accounts === null || accounts[name] === undefined) return false;
    delete accounts[name];
    const sessionKey = typeof raw["sessionKey"] === "string" ? raw["sessionKey"] : "";
    const next: Record<string, unknown> = { ...(sessionKey.length > 0 ? { sessionKey } : {}) };
    if (raw["activeAccount"] !== name) next["activeAccount"] = raw["activeAccount"];
    if (Object.keys(accounts).length > 0) next["accounts"] = accounts;
    await writeRawConfig(paths, next);
    return true;
  });
}

export async function saveActiveAccount(paths: ConfigPaths, name: string | null): Promise<void> {
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    if (name === null) {
      if (!Object.hasOwn(raw, "activeAccount")) return;
      delete raw["activeAccount"];
    } else {
      if (!Object.hasOwn(parseAccounts(raw["accounts"]) ?? {}, name)) return;
      raw["activeAccount"] = name;
    }
    await writeRawConfig(paths, raw);
  });
}
