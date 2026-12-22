import { ClaudeWebError, type WebUsage } from "./claude-web.js";

/** Longest wait for a usage limit that freecode sits out by itself; longer resets are only reported. */
export const MAX_LIMIT_WAIT_MS = 6 * 60 * 60 * 1000;

/**
 * When the usage limit behind `err` resets (epoch ms), or null when claude.ai
 * did not say: from Retry-After, a `resetsAt` in the error body, or the
 * exhausted windows of the last usage report.
 */
export function limitResetAt(err: unknown, usage: WebUsage | null, now = Date.now()): number | null {
  if (!(err instanceof ClaudeWebError) || err.kind !== "rate_limit") return null;
  if (err.retryAfterMs !== undefined) return now + err.retryAfterMs;
  const stated = /resets_?at\\*"?\s*:\s*(\d{10})\b/i.exec(`${err.message} ${err.detail ?? ""}`);
  if (stated !== null) return Number(stated[1]) * 1000;
  const exhausted = (usage?.windows ?? [])
    .filter((w) => (w.utilizationPercent ?? 0) >= 100 || w.status === "exceeded_limit")
    .flatMap((w) => (w.resetsAtMs !== null && w.resetsAtMs > now ? [w.resetsAtMs] : []));
  return exhausted.length > 0 ? Math.max(...exhausted) : null;
}
