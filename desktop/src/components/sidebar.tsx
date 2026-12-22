import { ChevronsUpDown, FolderPlus, KeyRound, LogIn, Plus, Search, Trash2 } from "lucide-react";
import { useState } from "react";
import { AddAccount, type AddMethod } from "@/components/add-account";
import { Combobox } from "@/components/combobox";
import { Button } from "@/components/ui/button";
import { ProjectIcon } from "@/components/project-icon";
import { SessionRow } from "@/components/session-row";
import { UsageMeter } from "@/components/usage-meter";
import { cn } from "@/lib/utils";
import { folderKey, folderName, type Session, type Usage } from "@/bridge";
import type { State } from "@/state";

export type LiveInfo = { sessionId: string | null; busy: boolean; live: boolean };

type Props = {
  renameSession: (id: string, title: string) => void; deleteSession: (id: string) => void;
  deleteProject: (path: string) => void;
  usage: Usage | null | undefined;
  state: State; selectedId?: string | null; cwd: string; mini: boolean; live: LiveInfo[];
  projects: string[]; newSession: (path: string) => void;
  openFolder: () => void; search: () => void; command: (text: string) => void; open: (session: Session) => void;
};

/** Sessions by project folder: the open folder first, then by latest activity, then folders without any. */
function byProject(sessions: Session[], cwd: string, opened: string[]) {
  const here = folderKey(cwd);
  const groups = new Map<string, { path: string; sessions: Session[] }>(cwd ? [[here, { path: cwd, sessions: [] }]] : []);
  for (const s of sessions) {
    const key = folderKey(s.workspace);
    if (!groups.has(key)) groups.set(key, { path: s.workspace, sessions: [] });
    groups.get(key)!.sessions.push(s);
  }
  for (const path of opened) if (!groups.has(folderKey(path))) groups.set(folderKey(path), { path, sessions: [] });
  return [...groups];
}

const initial = (text: string) => (text.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();

export function Sidebar({ renameSession, deleteSession, deleteProject, usage, state, selectedId, cwd, mini, live, projects: opened, newSession, openFolder, search, command, open }: Props) {
  const { catalog, busy } = state;
  const selected = selectedId !== undefined ? selectedId : catalog?.sessionId;
  const accounts = catalog?.accounts ?? [];
  const projects = byProject(catalog?.sessions ?? [], cwd, opened);
  const liveOf = (id: string) => live.find((l) => l.sessionId === id && l.live);
  const useAccount = (a: string) => a !== catalog?.account && command("/account use " + a);

  const [adding, setAdding] = useState<AddMethod | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const account = (trigger: string, label: React.ReactNode, wrapper?: string) => (
    <>
      <Combobox label="Account" value={catalog?.account ?? ""} options={accounts.map((a) => ({ id: a, name: a }))}
        disabled={busy} onChange={useAccount} className={trigger} wrapperClassName={wrapper}
        actions={[
          { label: "Sign in with browser", icon: <LogIn />, run: () => setAdding("login") },
          { label: "Add with sessionKey", icon: <KeyRound />, run: () => setAdding("add") },
        ]}>
        {label}
      </Combobox>
      <AddAccount method={adding} close={() => setAdding(null)} command={command} />
    </>
  );
  const addProject = (
    <Button variant="ghost" size="icon" className="size-7" title="Add project" aria-label="Add project" onClick={openFolder}><FolderPlus /></Button>
  );

  if (mini) {
    return (
      <div className="flex h-full w-14 flex-col items-center gap-1 px-2 py-2">
        <Button variant="ghost" size="icon" className="size-8" title="Search (Ctrl K)" aria-label="Search" onClick={search}><Search /></Button>
        {addProject}
        <nav className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto">
          {projects.map(([key, project]) => (
            <div key={key} role="group" aria-label={folderName(project.path)} className="flex w-full flex-col items-center gap-1 border-t pt-1">
              <button title={"New session in " + project.path} aria-label={"New session in " + folderName(project.path)} onClick={() => newSession(project.path)}>
                <ProjectIcon path={project.path} className="size-8" />
              </button>
              {project.sessions.map((s) => (
                <button key={s.id} title={s.title || "Untitled session"} aria-label={s.title || "Untitled session"} onClick={() => open(s)}
                  className={cn("hover:bg-accent relative grid size-7 shrink-0 place-items-center rounded-lg border text-xs font-medium", s.id === selected ? "bg-accent border-ring" : "text-muted-foreground")}>
                  {initial(s.title)}
                  {liveOf(s.id) && <span className={cn("absolute -top-0.5 -right-0.5 size-2 rounded-full", liveOf(s.id)?.busy ? "bg-brand animate-pulse" : "bg-add")} />}
                </button>
              ))}
            </div>
          ))}
        </nav>
        {catalog && <UsageMeter account={catalog.account} usage={usage} mini />}
        {account("size-8 rounded-full border p-0", <span className="text-xs font-medium">{initial(catalog?.account ?? "")}</span>)}
      </div>
    );
  }

  return (
    <div className="flex h-full w-64 flex-col gap-1 p-2">
      <Button variant="ghost" className="text-muted-foreground justify-start" onClick={search}><Search />Search<kbd className="ml-auto font-mono text-[11px]">Ctrl K</kbd></Button>
      <div className="flex items-center justify-between pl-2">
        <h2 className="text-muted-foreground text-xs font-medium">Projects</h2>
        {addProject}
      </div>
      <nav className="min-h-0 flex-1 overflow-y-auto">
        {projects.map(([key, project]) => deleting === key ? (
          <div key={key} role="group" aria-label={"Delete " + folderName(project.path) + "?"}
            className="bg-accent my-0.5 flex items-center gap-1 rounded-md py-1 pr-1 pl-2"
            onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setDeleting(null); } }}
            onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setDeleting(null); }}>
            <span className="min-w-0 flex-1 truncate text-xs" title={project.path}>Delete project?</span>
            <button autoFocus className="hover:bg-background rounded px-2 py-0.5 text-xs" onClick={() => setDeleting(null)}>Keep</button>
            <button className="bg-destructive rounded px-2 py-0.5 text-xs text-white" onClick={() => { setDeleting(null); deleteProject(project.path); }}>Delete</button>
          </div>
        ) : (
          <div key={key} className="relative">
            <details open>
              <summary className="hover:bg-accent flex cursor-pointer list-none items-center gap-2 rounded-md py-1 pr-16 pl-2 text-xs font-medium" title={project.path}>
                <ProjectIcon path={project.path} className="size-6 shrink-0" />
                <span className="truncate">{folderName(project.path)}</span>
              </summary>
              {project.sessions.map((s) => (
                <SessionRow key={s.id} session={s} active={s.id === selected} busy={busy} live={Boolean(liveOf(s.id))} running={Boolean(liveOf(s.id)?.busy)} open={() => open(s)}
                  rename={(title) => renameSession(s.id, title)} remove={() => deleteSession(s.id)} />
              ))}
            </details>
            <div className="absolute top-0.5 right-1 flex items-center gap-0.5">
              <Button variant="ghost" size="icon" className="text-muted-foreground hover:text-destructive size-7" title={"Delete project " + folderName(project.path)} aria-label={"Delete project " + folderName(project.path)}
                onClick={() => setDeleting(key)}><Trash2 /></Button>
              <Button variant="ghost" size="icon" className="size-7" title={"New session in " + folderName(project.path)} aria-label={"New session in " + folderName(project.path)}
                onClick={() => newSession(project.path)}><Plus /></Button>
            </div>
          </div>
        ))}
      </nav>
      {catalog && <UsageMeter account={catalog.account} usage={usage} mini={false} />}
      {account("w-full justify-between border", <><span className="truncate">{catalog?.account ?? "Account"}</span><ChevronsUpDown className="size-3.5 shrink-0 opacity-50" /></>)}
    </div>
  );
}
