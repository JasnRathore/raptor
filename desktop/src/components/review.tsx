import { ChevronRight, Folder, RefreshCw, X } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { DiffLines, Fold } from "@/components/timeline";
import { cn } from "@/lib/utils";

export type Changes = { repository: boolean; status: string; patch: string };

// Closed content is not mounted, so thousands of files stay cheap until a folder is opened.
function Group({ label, count, open, icon, className, children }: { label: string; count: number; open?: boolean; icon?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <Collapsible defaultOpen={open}>
      <CollapsibleTrigger className={cn("group hover:bg-muted flex w-full items-center gap-1.5 rounded-md px-1 py-1 text-left", className)}>
        <ChevronRight className="text-muted-foreground size-3.5 shrink-0 transition-transform group-data-[state=open]:rotate-90" />
        {icon}
        <span className="truncate" title={label}>{label}</span>
        <span className="text-muted-foreground text-xs">{count}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  );
}

/** Paths as folders; a folder holding only one other folder shares its row. */
function Tree({ paths, prefix = "", color }: { paths: string[]; prefix?: string; color: string }) {
  const folders = new Map<string, string[]>();
  const files: string[] = [];
  for (const path of paths) {
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0 || slash === rest.length - 1) files.push(rest);
    else {
      const name = rest.slice(0, slash + 1);
      const inside = folders.get(name);
      if (inside) inside.push(path);
      else folders.set(name, [path]);
    }
  }
  return (
    <>
      {[...folders].map(([name, inside]) => {
        let label = name;
        for (;;) {
          const rest = inside[0]!.slice(prefix.length + label.length);
          const next = rest.slice(0, rest.indexOf("/") + 1);
          if (!next || next === rest || !inside.every((p) => p.startsWith(prefix + label + next))) break;
          label += next;
        }
        return (
          <Group key={name} label={label.slice(0, -1)} count={inside.length} icon={<Folder className="text-muted-foreground size-3.5 shrink-0" />} className="text-xs">
            <div className="ml-2.5 border-l pl-2"><Tree paths={inside} prefix={prefix + label} color={color} /></div>
          </Group>
        );
      })}
      {files.map((name) => <div key={name} className={cn("truncate py-0.5 pl-6 font-mono text-xs", color)} title={prefix + name}>{name}</div>)}
    </>
  );
}

export function Review({ changes, refresh, close }: { changes: Changes | null; refresh: () => void; close: () => void }) {
  const files = (changes?.patch ?? "").split(/^(?=diff --git )/m).filter(Boolean).map((part) => {
    const lines = part.replace(/\n$/, "").split("\n");
    const start = lines.findIndex((l) => l.startsWith("@@"));
    const body = lines.slice(start < 0 ? 1 : start);
    const count = (sign: string) => (start < 0 ? 0 : body.filter((l) => l.startsWith(sign)).length);
    return { name: lines[0]!.replace(/^diff --git a\/.* b\//, ""), body, stats: `+${count("+")} −${count("-")}` };
  });
  // Porcelain lines are "XY path"; git quotes paths with unusual characters.
  const entries = (changes?.status ?? "").split("\n").filter((l) => l.length > 3).map((l) => ({ code: l.slice(0, 2), path: l.slice(3).replace(/^"|"$/g, "") }));
  const added = entries.filter((e) => e.code === "??").map((e) => e.path);
  const deleted = entries.filter((e) => e.code.includes("D")).map((e) => e.path);
  const changed = files.filter((f) => !deleted.includes(f.name));
  return (
    <div className="flex h-full flex-col">
      <header data-tauri-drag-region className="flex h-11 shrink-0 items-center gap-1 border-b px-2 pr-[118px]">
        <h2 data-tauri-drag-region className="flex-1 pl-1 font-medium">Changes</h2>
        <Button variant="ghost" size="icon" className="size-7" title="Refresh" onClick={refresh}><RefreshCw /></Button>
        <Button variant="ghost" size="icon" className="size-7" title="Close review" onClick={close}><X /></Button>
        
      </header>
      <div className="min-h-0 flex-1 overflow-auto p-3">
        {changes && !changes.repository && <p className="text-muted-foreground">Not a git repository.</p>}
        {changed.length > 0 && (
          <Group label="Changed" count={changed.length} open>
            <div className="pl-2">{changed.map((f) => <Fold key={f.name} title={`${f.name}  ${f.stats}`} open={changed.length <= 10}><DiffLines lines={f.body} /></Fold>)}</div>
          </Group>
        )}
        {added.length > 0 && <Group label="New" count={added.length} open><div className="pl-2"><Tree paths={added} color="text-add" /></div></Group>}
        {deleted.length > 0 && <Group label="Deleted" count={deleted.length}><div className="pl-2"><Tree paths={deleted} color="text-destructive" /></div></Group>}
        {changes?.repository && !changed.length && !added.length && !deleted.length && <p className="text-muted-foreground">No changes.</p>}
      </div>
    </div>
  );
}
