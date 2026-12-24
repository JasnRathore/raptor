import { useEffect, useState } from "react";
import { Tooltip } from "radix-ui";
import { cn } from "@/lib/utils";
import type { Usage } from "@/bridge";

/** Keep the last report of each account (with its fetch time) to show while loading or if asking fails. */
export type CachedUsage = { usage: Usage; fetchedAt: number };

const STALE_AFTER_MS = 10 * 60 * 1000;

export function readCachedUsage(account: string): CachedUsage | null {
  try {
    const raw = JSON.parse(localStorage.getItem("usage:" + account) ?? "null") as unknown;
    if (raw === null || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    if (obj.usage && typeof obj.usage === "object" && typeof obj.fetchedAt === "number") {
      return { usage: obj.usage as Usage, fetchedAt: obj.fetchedAt };
    }
    // Backwards compatibility with older entries that stored raw Usage without a timestamp.
    return { usage: raw as Usage, fetchedAt: 0 };
  } catch {
    return null;
  }
}

function lastReport(account: string, usage: Usage | null | undefined, fetchedAt?: number): { usage: Usage; fetchedAt: number; cached: boolean } | null {
  if (usage) {
    const at = fetchedAt ?? Date.now();
    try {
      localStorage.setItem("usage:" + account, JSON.stringify({ usage, fetchedAt: at }));
    } catch {
      /* storage is optional */
    }
    return { usage, fetchedAt: at, cached: false };
  }
  const stored = readCachedUsage(account);
  return stored ? { ...stored, cached: true } : null;
}

const ageText = (at: number, now: number) => {
  if (at <= 0) return "cached";
  const minutes = Math.max(1, Math.floor((now - at) / 60000));
  if (minutes < 60) return "as of " + minutes + "m ago";
  if (minutes < 24 * 60) return "as of " + Math.floor(minutes / 60) + "h ago";
  return "as of " + new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

const resetText = (at: number, now: number) => {
  const minutes = Math.ceil((at - now) / 60000);
  if (minutes < 60) return "resets in " + minutes + "m";
  if (minutes < 24 * 60) return "resets in " + Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
  return "resets " + new Date(at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
};

function normalizeWindows(report: Usage | null | undefined, now: number) {
  const windows = (report?.windows ?? []).flatMap((w) => {
    if (w.utilizationPercent === undefined) return [];
    // A window that has reset since the report starts again from zero.
    const reset = w.resetsAtMs !== null && w.resetsAtMs <= now;
    const mainWindow = ["5h", "five_hour", "limit"].includes(w.key);
    const exhausted = !reset && report?.withinLimit === false && mainWindow;
    const rawPercent = reset ? 0 : Math.min(100, Math.round(w.utilizationPercent));
    return [{
      ...w,
      percent: exhausted ? 100 : rawPercent,
      resetsAtMs: reset ? null : w.resetsAtMs,
    }];
  });
  if (windows.length === 0 && report?.percent !== undefined) {
    const at = report.resetsAt ? Date.parse(report.resetsAt) : null;
    const reset = at !== null && at <= now;
    const exhausted = !reset && report.withinLimit === false;
    windows.push({
      key: "limit",
      label: "Usage limit",
      percent: reset ? 0 : exhausted ? 100 : Math.min(100, Math.round(report.percent)),
      resetsAtMs: reset ? null : at,
      utilizationPercent: report.percent,
    });
  }
  return windows;
}

/** Compact 5-hour and 7-day figures for the account picker. */
export function usageSummary(usage: Usage | null | undefined, now = Date.now()): { short: string; percent: number }[] {
  if (!usage) return [];
  const windows = normalizeWindows(usage, now);
  const five = windows.find((w) => ["5h", "five_hour", "limit"].includes(w.key));
  const week = windows.find((w) => ["7d", "seven_day"].includes(w.key));
  return [
    ...(five ? [{ short: "5h", percent: five.percent }] : []),
    ...(week ? [{ short: "7d", percent: week.percent }] : []),
  ];
}

export function UsageMeter({
  account,
  usage,
  fetchedAt,
  mini,
}: {
  account: string;
  usage: Usage | null | undefined;
  fetchedAt?: number;
  mini: boolean;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  const entry = lastReport(account, usage, fetchedAt);
  const report = entry?.usage ?? null;
  const isStale = entry !== null && (entry.cached || (entry.fetchedAt > 0 && now - entry.fetchedAt >= STALE_AFTER_MS));
  const windows = normalizeWindows(report, now);
  const color = (percent: number) => (percent >= 90 ? "bg-destructive" : "bg-brand");
  const describe = (w: (typeof windows)[number]) =>
    w.label + ": " + w.percent + "% used" + (w.resetsAtMs ? ", " + resetText(w.resetsAtMs, now) : "") + (isStale && entry ? " (" + ageText(entry.fetchedAt, now) + ")" : "");

  if (mini) {
    // Limits are keyed "5h" / "7d" or "five_hour" / "seven_day", depending on where the report came from.
    // "limit" is the single figure of a report without windows, which is the 5-hour one.
    const rings = [
      { short: "5h", name: "5-hour limit", main: windows.find((w) => ["5h", "five_hour", "limit"].includes(w.key)), extra: [] },
      { short: "7d", name: "7-day limit", main: windows.find((w) => ["7d", "seven_day"].includes(w.key)), extra: windows.filter((w) => /^(7d|seven_day)_/.test(w.key)) },
    ];
    return (
      <Tooltip.Provider delayDuration={0}>
        <div className="flex flex-col items-center gap-1 py-1">
          {rings.map(({ short, name, main, extra }) => {
            const lines = [main ? describe(main) : name + ": not reported yet", ...extra.map(describe)];
            return (
              <Tooltip.Root key={short}>
                <Tooltip.Trigger aria-label={lines.join(". ")} className="relative grid size-8 place-items-center rounded-full">
                  <svg viewBox="0 0 32 32" className="absolute inset-0 -rotate-90" aria-hidden="true">
                    <circle cx="16" cy="16" r="13.5" fill="none" strokeWidth="3" className="stroke-muted" />
                    {main && main.percent > 0 && (
                      <circle cx="16" cy="16" r="13.5" fill="none" strokeWidth="3" strokeLinecap="round" pathLength={100} strokeDasharray={main.percent + " 100"}
                        className={main.percent >= 90 ? "stroke-destructive" : "stroke-brand"} />
                    )}
                  </svg>
                  <span className="text-muted-foreground text-[9px] font-medium">{short}</span>
                </Tooltip.Trigger>
                <Tooltip.Portal>
                  <Tooltip.Content side="right" sideOffset={8} className="bg-popover text-popover-foreground z-50 rounded-md border px-2 py-1 text-xs shadow-md">
                    {lines.map((line) => <div key={line}>{line}</div>)}
                  </Tooltip.Content>
                </Tooltip.Portal>
              </Tooltip.Root>
            );
          })}
        </div>
      </Tooltip.Provider>
    );
  }

  return (
    <section aria-label={"Usage for " + account} className="flex flex-col gap-2 border-t px-2 pt-2 pb-1 text-xs">
      {windows.length === 0 && <p className="text-muted-foreground">No usage reported yet.</p>}
      {windows.map((w) => (
        <div key={w.key} className={cn("flex flex-col gap-1", isStale && "opacity-75")}>
          <div className="flex justify-between gap-2"><span className="truncate">{w.label}</span><span>{w.percent}%</span></div>
          <div role="meter" aria-label={describe(w)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={w.percent} className="bg-muted h-1.5 overflow-hidden rounded-full">
            <div className={cn("h-full rounded-full", color(w.percent))} style={{ width: w.percent + "%" }} />
          </div>
          {w.resetsAtMs !== null && <span className="text-muted-foreground">{resetText(w.resetsAtMs, now)}</span>}
        </div>
      ))}
      {isStale && entry && <span className="text-muted-foreground text-[11px]">{ageText(entry.fetchedAt, now)}</span>}
    </section>
  );
}
