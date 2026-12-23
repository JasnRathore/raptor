import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { ClaudeWebClient, ClaudeWebError, describeWebError, normalizeCookieInput, sessionKeyOf } from "./claude-web.js";
import {
  ACCOUNT_NAME_RE,
  loadConfig,
  saveAccount,
  saveConfigCookie,
  withConfigLock,
  type ConfigPaths,
} from "./config.js";

export interface ExportedAccountsBundle {
  version: 1;
  exportedAt: string;
  activeAccount: string | null;
  accounts: Record<string, string>;
  defaultSessionKey?: string;
}

export interface ImportAccountsResult {
  imported: number;
  updated: number;
  skipped: number;
  invalid: string[];
  importedDefault: boolean;
  accounts: string[];
}

/** Build a portable JSON snapshot of saved accounts (and optionally the default sessionKey). */
export async function exportAccountsBundle(
  paths: ConfigPaths,
  opts: { includeDefault?: boolean } = {},
): Promise<ExportedAccountsBundle> {
  const cfg = await loadConfig(paths);
  const accounts: Record<string, string> = {};
  for (const [name, key] of Object.entries(cfg?.accounts ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (ACCOUNT_NAME_RE.test(name) && name.toLowerCase() !== "default" && key.trim().length > 0) {
      accounts[name] = key.trim();
    }
  }
  const defaultKey = (cfg?.sessionKey ?? "").trim();
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    activeAccount: cfg?.activeAccount ?? null,
    accounts,
    ...(opts.includeDefault === true && defaultKey.length > 0 ? { defaultSessionKey: defaultKey } : {}),
  };
}

/** Validate and import accounts from an exported bundle (or plain `{ accounts }` / `{ name: key }` object). */
export async function importAccountsBundle(
  paths: ConfigPaths,
  input: unknown,
  opts: { overwrite?: boolean; includeDefault?: boolean } = {},
): Promise<ImportAccountsResult> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("Expected a JSON object containing accounts.");
  }
  const obj = input as Record<string, unknown>;
  const rawAccounts =
    obj.accounts !== null && typeof obj.accounts === "object" && !Array.isArray(obj.accounts)
      ? (obj.accounts as Record<string, unknown>)
      : obj;

  const existing = await loadConfig(paths);
  const existingAccounts = existing?.accounts ?? {};
  const overwrite = opts.overwrite !== false;
  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const invalid: string[] = [];

  for (const [name, rawVal] of Object.entries(rawAccounts)) {
    if (rawAccounts === obj && (name === "version" || name === "exportedAt" || name === "activeAccount" || name === "defaultSessionKey")) {
      continue;
    }
    if (!ACCOUNT_NAME_RE.test(name) || name.toLowerCase() === "default") {
      invalid.push(name);
      continue;
    }
    if (typeof rawVal !== "string") {
      invalid.push(name);
      continue;
    }
    const key = sessionKeyOf(normalizeCookieInput(rawVal.trim()));
    if (key.length === 0) {
      invalid.push(name);
      continue;
    }
    const has = Object.hasOwn(existingAccounts, name);
    if (has && !overwrite) {
      skipped += 1;
      continue;
    }
    await saveAccount(paths, name, key);
    if (has) updated += 1;
    else imported += 1;
  }

  let importedDefault = false;
  if (opts.includeDefault === true && typeof obj.defaultSessionKey === "string") {
    const defaultKey = sessionKeyOf(normalizeCookieInput(obj.defaultSessionKey.trim()));
    if (defaultKey.length > 0 && (overwrite || !(existing?.sessionKey ?? "").trim())) {
      await saveConfigCookie(paths, defaultKey);
      importedDefault = true;
    }
  }

  const after = await loadConfig(paths);
  return {
    imported,
    updated,
    skipped,
    invalid,
    importedDefault,
    accounts: ["default", ...Object.keys(after?.accounts ?? {}).sort((a, b) => a.localeCompare(b))],
  };
}

export interface AccountCheckWindow {
  key: string;
  label: string;
  utilizationPercent?: number;
  resetsAtMs: number | null;
}

export interface AccountCheckResult {
  name: string;
  status: "valid" | "invalid" | "missing" | "error";
  email?: string;
  plan?: string;
  usagePercent?: number | null;
  withinLimit?: boolean;
  resetsAt?: string | null;
  windows?: AccountCheckWindow[];
  error?: string;
  checkedAt: number;
}

/** Verify one account's sessionKey against claude.ai and read its current usage when valid. */
export async function checkAccountStatus(
  paths: ConfigPaths,
  name: string,
  cookie: string | null,
  opts: { baseUrl?: string; timeoutMs?: number; isDefault?: boolean } = {},
): Promise<AccountCheckResult> {
  const checkedAt = Date.now();
  const normalized = cookie ? normalizeCookieInput(cookie) : "";
  const originalKey = normalized ? sessionKeyOf(normalized) : "";
  if (originalKey.length === 0) {
    return { name, status: "missing", error: "No sessionKey saved.", checkedAt };
  }

  let rotatedHeader: string | null = null;
  const probe = new ClaudeWebClient({
    cookie: normalized,
    ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
    onCookieChange: (header) => {
      const nextKey = sessionKeyOf(header);
      if (nextKey.length > 0 && nextKey !== originalKey) rotatedHeader = header;
    },
  });

  const timeoutMs = opts.timeoutMs ?? 12_000;
  try {
    await probe.warmUp();
    const info = await probe.getAccount(AbortSignal.timeout(timeoutMs));
    let usagePercent: number | null = null;
    let withinLimit: boolean | undefined;
    let resetsAt: string | null = null;
    let windows: AccountCheckWindow[] = [];
    try {
      const usage = await probe.getUsage(info.orgId, AbortSignal.timeout(timeoutMs));
      if (usage !== null) {
        usagePercent = typeof usage.percent === "number" ? Math.round(usage.percent) : null;
        withinLimit = usage.withinLimit;
        resetsAt = usage.resetsAt;
        windows = usage.windows.map((w) => ({
          key: w.key,
          label: w.label,
          ...(w.utilizationPercent !== undefined ? { utilizationPercent: w.utilizationPercent } : {}),
          resetsAtMs: w.resetsAtMs,
        }));
        if (!usage.withinLimit && usage.resetsAt) {
          const ms = Date.parse(usage.resetsAt);
          if (!Number.isNaN(ms) && ms > checkedAt) await recordAccountCooldown(paths, originalKey, ms, checkedAt);
        } else if (usage.withinLimit) {
          await clearAccountCooldown(paths, originalKey, checkedAt);
        }
      }
    } catch {
      /* usage lookup is optional; the sessionKey itself is still valid */
    }
    if (rotatedHeader !== null) {
      try {
        if (opts.isDefault) await saveConfigCookie(paths, rotatedHeader);
        else await saveAccount(paths, name, rotatedHeader);
      } catch {
        /* best effort rotation persistence */
      }
    }
    return {
      name,
      status: "valid",
      email: info.email,
      plan: info.plan,
      usagePercent,
      ...(withinLimit !== undefined ? { withinLimit } : {}),
      resetsAt,
      windows,
      checkedAt,
    };
  } catch (err) {
    if (err instanceof ClaudeWebError && err.kind === "auth") {
      return {
        name,
        status: "invalid",
        error: err.message || "Session key expired or rejected.",
        checkedAt,
      };
    }
    return {
      name,
      status: "error",
      error: describeWebError(err).split("\n")[0] ?? (err instanceof Error ? err.message : String(err)),
      checkedAt,
    };
  }
}

const COOLDOWNS_FILE = "account-limits.json";

/** Hash a sessionKey before saving it to the cooldown cache so raw cookies stay only in config.json. */
export function accountKeyHash(sessionKey: string): string {
  return createHash("sha256").update(sessionKey.trim()).digest("hex").slice(0, 24);
}

/** Shared status line for undelivered exec results kept across turns. */
export function formatPendingExecNotice(count: number): string {
  return `${count} exec result${count === 1 ? "" : "s"} kept - send any message or /continue to hand ${count === 1 ? "it" : "them"} back to Claude.`;
}

function cooldownsPath(paths: ConfigPaths): string {
  return path.join(paths.home, COOLDOWNS_FILE);
}

function pruneCooldowns(raw: unknown, now: number): Record<string, number> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [hash, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof hash !== "string" || !/^[0-9a-f]{24}$/.test(hash)) continue;
    if (typeof value === "number" && Number.isFinite(value) && value > now) out[hash] = value;
  }
  return out;
}

async function readCooldownsRaw(paths: ConfigPaths, now: number): Promise<Record<string, number>> {
  try {
    const raw = JSON.parse(await fsp.readFile(cooldownsPath(paths), "utf8")) as unknown;
    return pruneCooldowns(raw, now);
  } catch {
    return {};
  }
}

async function writeCooldownsAtomic(paths: ConfigPaths, data: Record<string, number>): Promise<void> {
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  const target = cooldownsPath(paths);
  const temp = `${target}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fsp.writeFile(temp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await fsp.rename(temp, target);
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

/** Load active (non-expired) rate-limit reset timestamps keyed by hashed sessionKey. */
export async function loadAccountCooldowns(paths: ConfigPaths, now = Date.now()): Promise<Record<string, number>> {
  return readCooldownsRaw(paths, now);
}

/** Record when a rate-limited account resets so parallel sessions can skip it immediately. */
export async function recordAccountCooldown(
  paths: ConfigPaths,
  sessionKey: string,
  resetsAtMs: number,
  now = Date.now(),
): Promise<void> {
  if (sessionKey.trim().length === 0 || !Number.isFinite(resetsAtMs) || resetsAtMs <= now) return;
  const hash = accountKeyHash(sessionKey);
  try {
    await withConfigLock(paths, async () => {
      const current = await readCooldownsRaw(paths, now);
      if (current[hash] === resetsAtMs) return;
      current[hash] = resetsAtMs;
      await writeCooldownsAtomic(paths, current);
    });
  } catch {
    /* cooldown cache is best effort */
  }
}

/** Clear any saved cooldown for an account once a request succeeds on it. */
export async function clearAccountCooldown(paths: ConfigPaths, sessionKey: string, now = Date.now()): Promise<void> {
  if (sessionKey.trim().length === 0) return;
  const hash = accountKeyHash(sessionKey);
  try {
    const existing = await readCooldownsRaw(paths, now);
    if (!Object.hasOwn(existing, hash)) return;
    await withConfigLock(paths, async () => {
      const current = await readCooldownsRaw(paths, now);
      if (!Object.hasOwn(current, hash)) return;
      delete current[hash];
      await writeCooldownsAtomic(paths, current);
    });
  } catch {
    /* cooldown cache is best effort */
  }
}

/** Split candidate accounts into immediately usable ones and ones still cooling down. */
export function partitionCooldownCandidates<T extends { key: string }>(
  candidates: readonly T[],
  cooldowns: Record<string, number>,
  now = Date.now(),
): { ready: T[]; cooling: Array<T & { resetsAtMs: number }> } {
  const ready: T[] = [];
  const cooling: Array<T & { resetsAtMs: number }> = [];
  for (const entry of candidates) {
    const resetsAtMs = cooldowns[accountKeyHash(entry.key)];
    if (resetsAtMs !== undefined && resetsAtMs > now) {
      cooling.push({ ...entry, resetsAtMs });
    } else {
      ready.push(entry);
    }
  }
  return { ready, cooling };
}
