import { RefreshCw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DiffLines, Fold } from "@/components/timeline";

export type Changes = { repository: boolean; status: string; patch: string };

export function Review({ changes, refresh, close }: { changes: Changes | null; refresh: () => void; close: () => void }) {
  const files = (changes?.patch ?? "").split(/^(?=diff --git )/m).filter(Boolean).map((part) => {
    const lines = part.replace(/\n$/, "").split("\n");
    const start = lines.findIndex((l) => l.startsWith("@@"));
    const body = lines.slice(start < 0 ? 1 : start);
    const count = (sign: string) => (start < 0 ? 0 : body.filter((l) => l.startsWith(sign)).length);
    return { name: lines[0]!.replace(/^diff --git a\/.* b\//, ""), body, stats: `+${count("+")} −${count("-")}` };
  });
  const added = (changes?.status ?? "").split("\n").filter((l) => l.startsWith("??"));
  return (
    <div className="flex h-full flex-col">
      <header data-tauri-drag-region className="flex h-11 shrink-0 items-center gap-1 border-b px-2 pr-[118px]">
        <h2 data-tauri-drag-region className="flex-1 pl-1 font-medium">Changes</h2>
        <Button variant="ghost" size="icon" className="size-7" title="Refresh" onClick={refresh}><RefreshCw /></Button>
        <Button variant="ghost" size="icon" className="size-7" title="Close review" onClick={close}><X /></Button>
        
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {changes && !changes.repository && <p className="text-muted-foreground">Not a git repository.</p>}
        {files.map((f) => <Fold key={f.name} title={`${f.name}  ${f.stats}`} open><DiffLines lines={f.body} /></Fold>)}
        {added.map((l) => <p key={l} className="text-add py-1 font-mono text-xs">new  {l.slice(3)}</p>)}
        {changes?.repository && !files.length && !added.length && <p className="text-muted-foreground">No changes.</p>}
      </div>
    </div>
  );
}
