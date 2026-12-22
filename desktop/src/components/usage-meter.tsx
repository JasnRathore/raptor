import { useEffect, useState } from "react";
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
    const top = windows.reduce<(typeof windows)[number] | undefined>((a, b) => (a && a.percent >= b.percent ? a : b), undefined);
    return (
      <div className="flex w-8 flex-col items-center gap-0.5 text-[10px]" title={windows.map(describe).join("\n") || "No usage reported yet"}>
        <span className="text-muted-foreground">{top ? top.percent + "%" : "–"}</span>
        <div className="bg-muted h-1 w-full overflow-hidden rounded-full"><div className={cn("h-full", color(top?.percent ?? 0))} style={{ width: (top?.percent ?? 0) + "%" }} /></div>
      </div>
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
