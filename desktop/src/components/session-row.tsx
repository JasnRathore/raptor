import { useState } from "react";
import { motion } from "motion/react";
import { LoaderCircle, Pencil, Square, Trash2 } from "lucide-react";
import { SessionIcon } from "@/components/session-icon";
import { cn } from "@/lib/utils";
import type { Session } from "@/bridge";

type Props = { session: Session; active: boolean; busy: boolean; live?: boolean; running?: boolean; open: () => void; stop?: () => void; rename: (title: string) => void; remove: () => void };

/** One session in the sidebar. Rename: the pencil or F2. Delete: the bin or the Delete key, then confirm. */
export function SessionRow({ session, active, busy, live, running, open, stop, rename, remove }: Props) {
  const [mode, setMode] = useState<"" | "rename" | "delete">("");
  const title = session.title || "Untitled session";
  const action = "hover:bg-background grid size-6 place-items-center rounded";

  if (mode === "rename") {
    const save = (value: string) => {
      setMode("");
      if (value.trim() && value.trim() !== session.title) rename(value.trim());
    };
    return (
      <input autoFocus defaultValue={session.title} aria-label="Session name" onFocus={(e) => e.currentTarget.select()}
        className="bg-background border-ring my-0.5 ml-8 w-[calc(100%-2rem)] rounded-md border px-2 py-1 outline-none"
        onBlur={(e) => save(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.currentTarget.blur();
          else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); e.currentTarget.value = session.title; e.currentTarget.blur(); }
        }} />
    );
  }

  if (mode === "delete") {
    return (
      <div role="group" aria-label={"Delete " + title + "?"} className="bg-accent flex items-center gap-1 rounded-md py-1 pr-1 pl-10"
        onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setMode(""); } }}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setMode(""); }}>
        <span className="min-w-0 flex-1 truncate" title={title}>Delete?</span>
        <button autoFocus className="hover:bg-background rounded px-2 py-0.5 text-xs" onClick={() => setMode("")}>Keep</button>
        <button className="bg-destructive rounded px-2 py-0.5 text-xs text-white" onClick={() => { setMode(""); remove(); }}>Delete</button>
      </div>
    );
  }

  return (
    <div className="group relative" onKeyDown={(e) => {
      if (e.key !== "F2" && e.key !== "Delete") return;
      e.preventDefault();
      if (busy) return;
      setMode(e.key === "F2" ? "rename" : "delete");
    }}>
      <button title={title} onClick={open}
        className={cn("text-muted-foreground group-hover:text-foreground relative block w-full rounded-md py-1.5 pr-14 pl-10 text-left", active && "text-foreground")}>
        {active && <motion.span layoutId="active-session" className="bg-accent absolute inset-0 rounded-md" transition={{ type: "spring", stiffness: 500, damping: 40 }} />}
        <span className="absolute top-1/2 left-2.5 grid size-5 -translate-y-1/2 place-items-center">
          {running ? (
            <LoaderCircle className="text-brand size-3.5 animate-spin" aria-label="Running" />
          ) : (
            <>
              <SessionIcon id={session.id} className="size-4" />
              {live && <span className="bg-add absolute -top-0.5 -right-0.5 size-2 rounded-full" aria-label="Open" />}
            </>
          )}
        </span>
        <span className="relative block truncate">{title}</span>
      </button>
      <div className="text-muted-foreground absolute top-1/2 right-1 flex -translate-y-1/2 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100">
        {live && stop && (
          <button className={action} title="Stop background session" aria-label={"Stop " + title} onClick={stop}><Square className="size-3 fill-current" /></button>
        )}
        {!busy && (
          <>
            <button className={action} title="Rename (F2)" aria-label={"Rename " + title} onClick={() => setMode("rename")}><Pencil className="size-3.5" /></button>
            <button className={action} title="Delete (Del)" aria-label={"Delete " + title} onClick={() => setMode("delete")}><Trash2 className="size-3.5" /></button>
          </>
        )}
      </div>
    </div>
  );
}
