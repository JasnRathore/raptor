import { useEffect, useState } from "react";
import { Tooltip } from "radix-ui";
import { cn } from "@/lib/utils";
import type { Usage } from "@/bridge";

/** Keep the last report of each account, to show while a new one loads or if asking fails. */
function lastReport(account: string, usage: Usage | null | undefined): Usage | null {
  try {
    const key = "usage:" + account;
    if (usage) localStorage.setItem(key, JSON.stringify(usage));
    return usage ?? JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return usage ?? null;
  }
}

const resetText = (at: number, now: number) => {
  const minutes = Math.ceil((at - now) / 60000);
  if (minutes < 60) return "resets in " + minutes + "m";
  if (minutes < 24 * 60) return "resets in " + Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
  return "resets " + new Date(at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
};

export function UsageMeter({ account, usage, mini }: { account: string; usage: Usage | null | undefined; mini: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30000);
    return () => clearInterval(timer);
  }, []);
  const report = lastReport(account, usage);
  const windows = (report?.windows ?? []).flatMap((w) => {
    if (w.utilizationPercent === undefined) return [];
    // A window that has reset since the report starts again from zero.
    const reset = w.resetsAtMs !== null && w.resetsAtMs <= now;
    return [{ ...w, percent: reset ? 0 : Math.min(100, Math.round(w.utilizationPercent)), resetsAtMs: reset ? null : w.resetsAtMs }];
  });
  if (windows.length === 0 && report?.percent !== undefined) {
    const at = report.resetsAt ? Date.parse(report.resetsAt) : null;
    const reset = at !== null && at <= now;
    windows.push({ key: "limit", label: "Usage limit", percent: reset ? 0 : Math.min(100, Math.round(report.percent)), resetsAtMs: reset ? null : at, utilizationPercent: report.percent });
  }
  const color = (percent: number) => (percent >= 90 ? "bg-destructive" : "bg-brand");
  const describe = (w: (typeof windows)[number]) => w.label + ": " + w.percent + "% used" + (w.resetsAtMs ? ", " + resetText(w.resetsAtMs, now) : "");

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
        <div key={w.key} className="flex flex-col gap-1">
          <div className="flex justify-between gap-2"><span className="truncate">{w.label}</span><span>{w.percent}%</span></div>
          <div role="meter" aria-label={describe(w)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={w.percent} className="bg-muted h-1.5 overflow-hidden rounded-full">
            <div className={cn("h-full rounded-full", color(w.percent))} style={{ width: w.percent + "%" }} />
          </div>
          {w.resetsAtMs !== null && <span className="text-muted-foreground">{resetText(w.resetsAtMs, now)}</span>}
        </div>
      ))}
    </section>
  );
}
