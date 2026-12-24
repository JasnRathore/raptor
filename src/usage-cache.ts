import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { WebUsage } from "./claude-web.js";
import { withConfigLock, type ConfigPaths } from "./config.js";

/**
 * Shared, disk-backed usage cache. Several desktop/CLI sessions for the same
 * claude.ai account otherwise poll the usage endpoint in parallel; this keeps a
 * short-lived copy per sessionKey (hashed), coalesces concurrent lookups inside
 * one process, and backs off after failures. Raw sessionKeys never hit disk.
 */

const USAGE_CACHE_FILE = "usage-cache.json";
export const ACCOUNT_USAGE_TTL_MS = 60_000;
const BACKOFF_BASE_MS = 30_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const ENTRY_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_FAILURES = 10;

export interface AccountUsageCacheEntry {
  usage: WebUsage | null;
  fetchedAt: number;
  failures: number;
  nextAllowedAt: number;
}

export interface AccountUsageResult {
  usage: WebUsage | null;
  /** True when served from cache, backoff, or another in-flight lookup without a new network call. */
  cached: boolean;
  /** True when this call performed the (successful or failed) network request. */
  fetched: boolean;
  error?: unknown;
}

/** Hash a sessionKey before storing usage cache entries so raw keys stay only in config.json. */
export function usageCacheKey(sessionKey: string): string {
  return createHash("sha256").update(sessionKey.trim()).digest("hex").slice(0, 24);
}

function cachePath(paths: ConfigPaths): string {
  return path.join(paths.home, USAGE_CACHE_FILE);
}

function isUsage(value: unknown): value is WebUsage {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return typeof obj["withinLimit"] === "boolean" && Array.isArray(obj["windows"]);
}

function parseEntry(raw: unknown, now: number): AccountUsageCacheEntry | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const usage = obj["usage"];
  if (usage !== null && !isUsage(usage)) return null;
  const fetchedAt = typeof obj["fetchedAt"] === "number" && Number.isFinite(obj["fetchedAt"]) ? obj["fetchedAt"] : 0;
  const failures = typeof obj["failures"] === "number" && Number.isFinite(obj["failures"]) ? Math.max(0, Math.floor(obj["failures"])) : 0;
  const nextAllowedAt =
    typeof obj["nextAllowedAt"] === "number" && Number.isFinite(obj["nextAllowedAt"]) ? obj["nextAllowedAt"] : 0;
  if (fetchedAt <= 0 && nextAllowedAt <= 0) return null;
  if (nextAllowedAt <= now && now - fetchedAt > ENTRY_MAX_AGE_MS) return null;
  return { usage: usage as WebUsage | null, fetchedAt, failures, nextAllowedAt };
}

async function readCache(paths: ConfigPaths, now: number): Promise<Record<string, AccountUsageCacheEntry>> {
  let raw: unknown;
  try {
    raw = JSON.parse(await fsp.readFile(cachePath(paths), "utf8"));
  } catch {
    return {};
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  const accounts = (raw as Record<string, unknown>)["accounts"];
  if (accounts === null || typeof accounts !== "object" || Array.isArray(accounts)) return {};
  const out: Record<string, AccountUsageCacheEntry> = {};
  for (const [hash, value] of Object.entries(accounts as Record<string, unknown>)) {
    if (!/^[0-9a-f]{24}$/.test(hash)) continue;
    const entry = parseEntry(value, now);
    if (entry !== null) out[hash] = entry;
  }
  return out;
}

async function writeCache(paths: ConfigPaths, entries: Record<string, AccountUsageCacheEntry>, now: number): Promise<void> {
  const accounts: Record<string, AccountUsageCacheEntry> = {};
  for (const [hash, entry] of Object.entries(entries)) {
    if (!/^[0-9a-f]{24}$/.test(hash)) continue;
    if (entry.nextAllowedAt <= now && now - entry.fetchedAt > ENTRY_MAX_AGE_MS) continue;
    accounts[hash] = entry;
  }
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });
  const target = cachePath(paths);
  const temp = `${target}.${process.pid}.${Date.now().toString(36)}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await fsp.writeFile(temp, JSON.stringify({ version: 1, accounts }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await fsp.rename(temp, target);
  } catch (err) {
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw err;
  }
}

async function updateCache(
  paths: ConfigPaths,
  hash: string,
  update: (previous: AccountUsageCacheEntry | undefined) => AccountUsageCacheEntry,
): Promise<void> {
  try {
    await withConfigLock(paths, async () => {
      const now = Date.now();
      const entries = await readCache(paths, now);
      entries[hash] = update(entries[hash]);
      await writeCache(paths, entries, now);
    });
  } catch {
    /* usage cache is best effort and must never break the request path */
  }
}

const inflight = new Map<string, Promise<AccountUsageResult>>();

/**
 * Fetch one account's usage through the shared cache. Fresh entries are reused
 * for `ttlMs`; failures back off exponentially while returning the last cached
 * usage (if any). Never throws: errors are reported on the result.
 */
export async function fetchAccountUsage(
  paths: ConfigPaths,
  sessionKey: string,
  fetcher: () => Promise<WebUsage | null>,
  opts: { ttlMs?: number; now?: number } = {},
): Promise<AccountUsageResult> {
  const key = sessionKey.trim();
  if (key.length === 0) {
    try {
      return { usage: await fetcher(), cached: false, fetched: true };
    } catch (error) {
      return { usage: null, cached: false, fetched: true, error };
    }
  }
  const hash = usageCacheKey(key);
  const flightKey = `${paths.home}\0${hash}`;
  const pending = inflight.get(flightKey);
  if (pending !== undefined) {
    const result = await pending;
    return { ...result, cached: true, fetched: false };
  }
  const now = opts.now ?? Date.now();
  const ttlMs = Math.max(0, opts.ttlMs ?? ACCOUNT_USAGE_TTL_MS);
  const run = (async (): Promise<AccountUsageResult> => {
    const cached = (await readCache(paths, now))[hash];
    if (cached !== undefined) {
      if (cached.fetchedAt > 0 && now - cached.fetchedAt < ttlMs) {
        return { usage: cached.usage, cached: true, fetched: false };
      }
      if (cached.nextAllowedAt > now) {
        return { usage: cached.usage, cached: true, fetched: false };
      }
    }
    const previousUsage = cached?.usage ?? null;
    try {
      const usage = await fetcher();
      const finishedAt = Date.now();
      await updateCache(paths, hash, () => ({ usage, fetchedAt: finishedAt, failures: 0, nextAllowedAt: 0 }));
      return { usage, cached: false, fetched: true };
    } catch (error) {
      const failedAt = Date.now();
      const priorFailures = cached?.failures ?? 0;
      await updateCache(paths, hash, (previous) => {
        const prevFailures = previous?.failures ?? priorFailures;
        const nextFailures = Math.min(MAX_FAILURES, prevFailures + 1);
        const nextDelay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (nextFailures - 1));
        return {
          usage: previous?.usage ?? previousUsage,
          fetchedAt: previous?.fetchedAt ?? 0,
          failures: nextFailures,
          nextAllowedAt: failedAt + nextDelay,
        };
      });
      return { usage: previousUsage, cached: false, fetched: true, error };
    }
  })();
  // Register synchronously, before this call yields to readCache, so another
  // caller in this process joins the same lookup instead of fetching twice.
  inflight.set(flightKey, run);
  try {
    return await run;
  } finally {
    if (inflight.get(flightKey) === run) inflight.delete(flightKey);
  }
}
