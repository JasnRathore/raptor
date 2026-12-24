import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { envVar, isHermeticTest, isLoopbackUrl } from "./env.js";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeCookieInput, parseCookieHeader, sessionKeyOf } from "./claude-web.js";

export interface StoredConfig {
  /** Named accounts for /account switching: name to sessionKey. */
  accounts?: Record<string, string>;
  /** The account selected for the next run. */
  activeAccount?: string;
  /** Optional URL of the update manifest (`latest.json`). */
  updateUrl?: string;
}

export const ACCOUNT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,31}$/;
/** The old built-in pseudo-account name; real accounts may not use it. */
const RESERVED_ACCOUNT_NAME = "default";
/** Name used for the first saved account and for migrated top-level credentials. */
export const INITIAL_ACCOUNT_NAME = "main";

export function isReservedAccountName(name: string): boolean {
  return name.toLowerCase() === RESERVED_ACCOUNT_NAME;
}

/** True when `name` is a valid, non-reserved account name. */
export function isValidAccountName(name: string): boolean {
  return ACCOUNT_NAME_RE.test(name) && !isReservedAccountName(name);
}

function parseAccounts(raw: unknown): Record<string, string> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!ACCOUNT_NAME_RE.test(name) || isReservedAccountName(name) || typeof value !== "string") continue;
    const key = value.trim();
    if (key.length > 0) out[name] = key;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Pick a non-reserved account name based on `base` that is not already in `accounts`. */
export function uniqueAccountName(accounts: Record<string, string>, base = INITIAL_ACCOUNT_NAME): string {
  const taken = new Set(Object.keys(accounts).map((name) => name.toLowerCase()));
  const cleanBase = isValidAccountName(base) ? base : INITIAL_ACCOUNT_NAME;
  if (!taken.has(cleanBase.toLowerCase())) return cleanBase;
  for (let n = 2; ; n++) {
    const candidate = `${cleanBase}-${n}`;
    if (candidate.length > 32) throw new Error("Account names use letters, digits, '.', '_' or '-' (max 32 characters).");
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

export interface ConfigPaths {
  home: string;
  file: string;
  /** Persistent per-installation browser-ish identity (not tied to any sessionKey). */
  identityFile: string;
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
  let home: string;
  if (override !== undefined && override.length > 0) home = path.resolve(override);
  else if (isHermeticTest(env)) home = path.join(os.tmpdir(), "raptor-hermetic-" + process.pid);
  else home = defaultHome(userHome);
  return {
    home,
    file: path.join(home, "config.json"),
    identityFile: path.join(home, "install-id.json"),
    historyFile: path.join(home, "history"),
  };
}

/**
 * Pick the credential to use. Environment variables win over the saved active
 * account; when both CLAUDE_COOKIE and CLAUDE_SESSION_KEY are set their cookies
 * are merged (so CF cookies from the browser can accompany a fresh sessionKey).
 * Returns null when no sessionKey is available.
 */
export function resolveCookie(env: NodeJS.ProcessEnv, stored: StoredConfig | null): ResolvedCredential | null {
  const envJar = new Map<string, string>();
  // Hermetic runs only trust loopback base URLs; never let an automated run
  // pick up a real live session key from the environment.
  const allowEnvCredentials = !isHermeticTest(env) || isLoopbackUrl(env.CLAUDE_BASE_URL);
  const envCookie = allowEnvCredentials ? (env.CLAUDE_COOKIE?.trim() ?? "") : "";
  const envSession = allowEnvCredentials ? (env.CLAUDE_SESSION_KEY?.trim() ?? "") : "";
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

  const active = stored?.activeAccount;
  if (typeof active === "string" && stored?.accounts !== undefined && Object.hasOwn(stored.accounts, active)) {
    const key = stored.accounts[active]!.trim();
    if (key.length > 0) return { cookie: "sessionKey=" + key, source: "config", sessionKey: key };
  }
  return null;
}

function parseStored(raw: string): StoredConfig | null {
  try {
    const json: unknown = JSON.parse(raw);
    if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
    const normalized = normalizeConfigRaw(json as Record<string, unknown>);
    const out: StoredConfig = {};
    const accounts = parseAccounts(normalized["accounts"]);
    if (accounts !== null) out.accounts = accounts;
    const active = normalized["activeAccount"];
    if (typeof active === "string" && accounts !== null && Object.hasOwn(accounts, active)) out.activeAccount = active;
    const updateUrl = normalized["updateUrl"];
    if (typeof updateUrl === "string" && updateUrl.trim().length > 0) out.updateUrl = updateUrl.trim();
    return out.accounts !== undefined || out.updateUrl !== undefined ? out : null;
  } catch {
    return null;
  }
}

/**
 * Convert legacy config shapes into named accounts only:
 * - top-level `sessionKey` / `cookie` become a named account (preserving it),
 * - an old `accounts.default` entry becomes a real account name,
 * - `activeAccount: "default"` and other stale references point at that account.
 * Unknown top-level fields are kept so newer settings are not lost.
 */
function normalizeConfigRaw(raw: Record<string, unknown>): Record<string, unknown> {
  const entries: Array<[string, string]> = [];
  const rawAccounts = raw["accounts"];
  if (rawAccounts !== null && typeof rawAccounts === "object" && !Array.isArray(rawAccounts)) {
    for (const [name, value] of Object.entries(rawAccounts as Record<string, unknown>)) {
      if (!ACCOUNT_NAME_RE.test(name) || typeof value !== "string") continue;
      const key = keyOfStoredValue(value);
      if (key.length > 0) entries.push([name, key]);
    }
  }

  const accounts: Record<string, string> = {};
  for (const [name, key] of entries) {
    if (!isReservedAccountName(name)) accounts[name] = key;
  }
  let oldDefaultName: string | undefined;
  for (const [name, key] of entries) {
    if (!isReservedAccountName(name)) continue;
    const target = uniqueAccountName(accounts);
    accounts[target] = key;
    oldDefaultName ??= target;
  }

  const legacyKey = keyOfStoredValue(raw["sessionKey"]) || keyOfStoredValue(raw["cookie"]);
  let migratedName: string | undefined;
  if (legacyKey.length > 0) {
    if (oldDefaultName !== undefined && accounts[oldDefaultName] === legacyKey) {
      migratedName = oldDefaultName;
    } else {
      const same = Object.entries(accounts).find(([, key]) => key === legacyKey);
      if (same !== undefined) {
        migratedName = same[0];
      } else {
        migratedName = uniqueAccountName(accounts);
        accounts[migratedName] = legacyKey;
      }
    }
  }

  const defaultTarget = oldDefaultName ?? migratedName;
  const rawActive = raw["activeAccount"];
  let active: string | undefined;
  if (typeof rawActive === "string") {
    const trimmed = rawActive.trim();
    if (isReservedAccountName(trimmed)) active = defaultTarget;
    else if (Object.hasOwn(accounts, trimmed)) active = trimmed;
    else active = migratedName;
  } else if (migratedName !== undefined) {
    active = migratedName;
  }
  if (active !== undefined && !Object.hasOwn(accounts, active)) active = undefined;

  const next: Record<string, unknown> = { ...raw };
  delete next["sessionKey"];
  delete next["cookie"];
  if (Object.keys(accounts).length > 0) next["accounts"] = accounts;
  else delete next["accounts"];
  if (active !== undefined) next["activeAccount"] = active;
  else delete next["activeAccount"];
  return next;
}

/** Read `config.json`. Missing or unreadable files are treated as "no config". */
export async function loadConfig(paths: ConfigPaths): Promise<StoredConfig | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(paths.file, "utf8");
  } catch {
    return null;
  }
  // Persist a legacy top-level sessionKey / default-account shape as named
  // accounts on first read, so the old shape disappears from disk too.
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const normalized = normalizeConfigRaw(obj);
      if (JSON.stringify(normalized) !== JSON.stringify(obj)) {
        await withConfigLock(paths, async () => {
          const current = await readRawConfigUnlocked(paths);
          const currentNormalized = normalizeConfigRaw(current);
          if (JSON.stringify(currentNormalized) !== JSON.stringify(current)) {
            await writeRawConfig(paths, currentNormalized);
          }
        }).catch(() => {});
      }
    }
  } catch {
    /* malformed JSON is handled by parseStored below */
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

async function readRawConfigUnlocked(paths: ConfigPaths): Promise<Record<string, unknown>> {
  try {
    const json: unknown = JSON.parse(await fsp.readFile(paths.file, "utf8"));
    return json !== null && typeof json === "object" && !Array.isArray(json) ? (json as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

async function readRawConfig(paths: ConfigPaths): Promise<Record<string, unknown>> {
  return normalizeConfigRaw(await readRawConfigUnlocked(paths));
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

async function writeTextAtomic(paths: ConfigPaths, file: string, body: string): Promise<void> {
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  // Write a sibling temp file and rename it over the target so a reader in
  // another parallel session never observes a half-written file.
  const temp = `${file}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fsp.writeFile(temp, body, { encoding: "utf8", mode: 0o600 });
    try {
      await fsp.chmod(temp, 0o600);
    } catch {
      /* best effort (Windows ignores POSIX modes) */
    }
    try {
      await fsp.rename(temp, file);
    } catch {
      // Windows can refuse to replace a file another process is reading.
      await fsp.writeFile(file, body, { encoding: "utf8", mode: 0o600 });
      await fsp.rm(temp, { force: true }).catch(() => {});
    }
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
  try {
    await fsp.chmod(file, 0o600);
  } catch {
    /* best effort (Windows ignores POSIX modes) */
  }
}

async function writeRawConfig(paths: ConfigPaths, value: Record<string, unknown>): Promise<void> {
  await writeTextAtomic(paths, paths.file, `${JSON.stringify(value, null, 2)}\n`);
}

function keyOfStoredValue(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "";
  return sessionKeyOf(normalizeCookieInput(trimmed));
}

function accountKeyOfRaw(raw: Record<string, unknown>, name: string): string {
  return parseAccounts(raw["accounts"])?.[name] ?? "";
}

function withAccountKey(raw: Record<string, unknown>, name: string, key: string): Record<string, unknown> {
  const accounts = parseAccounts(raw["accounts"]) ?? {};
  accounts[name] = key;
  const next: Record<string, unknown> = { ...raw, accounts };
  const active = raw["activeAccount"];
  if (typeof active === "string" && Object.hasOwn(accounts, active)) next.activeAccount = active;
  else delete next.activeAccount;
  return next;
}

export interface ConditionalSaveResult {
  /** True when this call wrote the new key. */
  saved: boolean;
  /** Key stored for the slot after the call. */
  currentKey: string;
  /** True when a different, newer key was already saved and nothing was overwritten. */
  conflict: boolean;
}

/** Save (or replace) a named account's sessionKey. */
export async function saveAccount(paths: ConfigPaths, name: string, cookie: string): Promise<void> {
  if (!isValidAccountName(name)) throw new Error("Account names use letters, digits, '.', '_' or '-' (max 32 characters, not \"default\").");
  const key = sessionKeyOf(normalizeCookieInput(cookie));
  if (key.length === 0) throw new Error("There is no sessionKey to save.");
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    await writeRawConfig(paths, withAccountKey(raw, name, key));
  });
}

/** Save a rotated named-account sessionKey only while that slot still holds `expectedKey` (or is empty). */
export async function saveAccountIfCurrent(
  paths: ConfigPaths,
  name: string,
  cookie: string,
  expectedKey: string,
): Promise<ConditionalSaveResult> {
  if (!isValidAccountName(name)) throw new Error("Account names use letters, digits, '.', '_' or '-' (max 32 characters, not \"default\").");
  const key = sessionKeyOf(normalizeCookieInput(cookie));
  if (key.length === 0) throw new Error("There is no sessionKey to save.");
  return withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const current = accountKeyOfRaw(raw, name);
    if (current === key) return { saved: false, currentKey: current, conflict: false };
    if (current.length > 0 && current !== expectedKey) {
      return { saved: false, currentKey: current, conflict: true };
    }
    await writeRawConfig(paths, withAccountKey(raw, name, key));
    return { saved: true, currentKey: key, conflict: false };
  });
}

/** Forget a named account. Returns true when it existed. */
export async function removeAccount(paths: ConfigPaths, name: string): Promise<boolean> {
  return withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const accounts = parseAccounts(raw["accounts"]);
    if (accounts === null || accounts[name] === undefined) return false;
    delete accounts[name];
    const next: Record<string, unknown> = { ...raw };
    if (Object.keys(accounts).length > 0) next.accounts = accounts;
    else delete next.accounts;
    const active = raw["activeAccount"];
    if (typeof active === "string" && Object.hasOwn(accounts, active)) next.activeAccount = active;
    else delete next.activeAccount;
    await writeRawConfig(paths, next);
    return true;
  });
}

/** Save or clear the update manifest URL without disturbing accounts or rotated keys. */
export async function saveUpdateUrl(paths: ConfigPaths, url: string | null): Promise<void> {
  await withConfigLock(paths, async () => {
    const raw = await readRawConfig(paths);
    const next: Record<string, unknown> = { ...raw };
    if (url === null || url.trim().length === 0) delete next.updateUrl;
    else next.updateUrl = url.trim();
    await writeRawConfig(paths, next);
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

export interface InstallIdentity {
  anonymousId: string;
  deviceId: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ANONYMOUS_ID_RE = /^claudeai\.v1\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function parseIdentity(raw: unknown): InstallIdentity | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const deviceId = typeof obj["deviceId"] === "string" ? obj["deviceId"].trim() : "";
  const anonymousId = typeof obj["anonymousId"] === "string" ? obj["anonymousId"].trim() : "";
  if (!UUID_RE.test(deviceId) || !ANONYMOUS_ID_RE.test(anonymousId)) return null;
  return { anonymousId, deviceId };
}

function freshIdentity(): InstallIdentity {
  return {
    anonymousId: `claudeai.v1.${randomUUID()}`,
    deviceId: randomUUID(),
  };
}

/**
 * Stable per-installation browser-ish IDs sent to claude.ai. Kept in their own
 * file (not derived from a rotating sessionKey) so every session and account
 * rotation looks like the same installation.
 */
export async function loadOrCreateInstallIdentity(paths: ConfigPaths): Promise<InstallIdentity> {
  try {
    const existing = parseIdentity(JSON.parse(await fsp.readFile(paths.identityFile, "utf8")) as unknown);
    if (existing !== null) return existing;
  } catch {
    /* missing or corrupt: create one below */
  }
  let chosen = freshIdentity();
  try {
    await withConfigLock(paths, async () => {
      try {
        const existing = parseIdentity(JSON.parse(await fsp.readFile(paths.identityFile, "utf8")) as unknown);
        if (existing !== null) {
          chosen = existing;
          return;
        }
      } catch {
        /* still missing: write this process's new identity */
      }
      await writeTextAtomic(paths, paths.identityFile, `${JSON.stringify(chosen, null, 2)}\n`);
    });
  } catch {
    /* best effort: keep the in-memory identity for this run */
  }
  return chosen;
}
