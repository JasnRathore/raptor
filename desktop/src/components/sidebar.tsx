import { ChevronRight, ChevronsUpDown, FolderPlus, KeyRound, LogIn, Plus, Search, Settings, Trash2, UserRound } from "lucide-react";
import { useState } from "react";
import { AddAccount, type AddMethod } from "@/components/add-account";
import { Combobox } from "@/components/combobox";
import { Button } from "@/components/ui/button";
import { ProjectIcon } from "@/components/project-icon";
import { SessionIcon } from "@/components/session-icon";
import { SessionRow } from "@/components/session-row";
import { UsageMeter, readCachedUsage } from "@/components/usage-meter";
import { cn } from "@/lib/utils";
import { folderKey, folderName, type Session, type Usage } from "@/bridge";
import { usageAccountKey, type AccountUsage, type State } from "@/state";

export type LiveInfo = { sessionId: string | null; busy: boolean; live: boolean; account?: string };

type Props = {
  renameSession: (id: string, title: string) => void; settleSession: (id: string, settled: boolean) => void; deleteSession: (id: string) => void;
  deleteProject: (path: string) => void;
  usage: Usage | null | undefined;
  usageAt?: number;
  usageByAccount: Record<string, AccountUsage>;
  state: State; selectedId?: string | null; cwd: string; mini: boolean; live: LiveInfo[];
  projects: string[]; newSession: (path: string) => void;
  openFolder: () => void; search: () => void; openSettings: () => void; settingsOpen?: boolean; command: (text: string) => void; open: (session: Session) => void;
};

/** Sessions by project folder: the open folder first, then by latest activity, then folders without any. */
function byProject(sessions: Session[], cwd: string, opened: string[]) {
  const here = folderKey(cwd);
  const groups = new Map<string, { path: string; sessions: Session[] }>(cwd ? [[here, { path: cwd, sessions: [] }]] : []);
  for (const s of sessions) {
    if (s.settled) continue;
    const key = folderKey(s.workspace);
    if (!groups.has(key)) groups.set(key, { path: s.workspace, sessions: [] });
    groups.get(key)!.sessions.push(s);
  }
  for (const path of opened) if (!groups.has(folderKey(path))) groups.set(folderKey(path), { path, sessions: [] });
  return [...groups];
}

/** Tree lines beside a session: a rounded elbow into the row, and the trunk going on unless it is the last. */
const branch = [
  "relative flow-root pl-3 [--tree:color-mix(in_oklab,var(--muted-foreground)_40%,var(--background))]",
  "before:absolute before:top-0 before:left-0 before:h-1/2 before:w-3 before:rounded-bl-[4px] before:border-b before:border-l before:border-(--tree)",
  "after:absolute after:inset-y-0 after:left-0 after:border-l after:border-(--tree) last:after:hidden",
  // The first one reaches up to the project row.
  "first:before:-top-1 first:before:h-[calc(50%+0.25rem)]",
].join(" ");

const initial = (text: string) => (text.match(/[\p{L}\p{N}]/u)?.[0] ?? "?").toUpperCase();

export function Sidebar({ renameSession, settleSession, deleteSession, deleteProject, usage, usageAt, usageByAccount, state, selectedId, cwd, mini, live, projects: opened, newSession, openFolder, search, openSettings, settingsOpen, command, open }: Props) {
  const { catalog } = state;
  const selected = selectedId !== undefined ? selectedId : catalog?.sessionId;
  const accounts = catalog?.accounts ?? [];
  const allSessions = catalog?.sessions ?? [];
  const projects = byProject(allSessions, cwd, opened);
  const settledSessions = allSessions.filter((s) => s.settled);
  const liveOf = (id: string) => live.find((l) => l.sessionId === id && l.live);
  const useAccount = (a: string) => a !== catalog?.account && command("/account use " + a);

  const [adding, setAdding] = useState<AddMethod | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);

  const account = (trigger: string, label: React.ReactNode, wrapper?: string) => (
    <>
      <Combobox label="Account" value={catalog?.account ?? ""}
        options={accounts.map((a) => ({ id: a, name: a, usage: usageByAccount[a]?.usage ?? readCachedUsage(a)?.usage ?? null }))}
        onChange={useAccount} className={trigger} wrapperClassName={wrapper}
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
        <Button variant={settingsOpen ? "secondary" : "ghost"} size="icon" className="size-8" title="Settings" aria-label="Settings" onClick={openSettings}><Settings /></Button>
        {addProject}
        <nav className="flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto">
          {projects.map(([key, project]) => (
            <div key={key} role="group" aria-label={folderName(project.path)} className="flex w-full flex-col items-center gap-1 border-t pt-1">
              <button title={"New session in " + project.path} aria-label={"New session in " + folderName(project.path)} onClick={() => newSession(project.path)}>
                <ProjectIcon path={project.path} className="size-8" />
              </button>
              {project.sessions.map((s) => (
                <button key={s.id} title={s.title || "Untitled session"} aria-label={s.title || "Untitled session"} onClick={() => open(s)}
                  className={cn("hover:bg-accent relative grid size-7 shrink-0 place-items-center rounded-lg border", s.id === selected ? "bg-accent border-ring" : "border-transparent")}>
                  <SessionIcon id={s.id} className="size-4" />
                  {liveOf(s.id) && <span className={cn("absolute -top-0.5 -right-0.5 size-2 rounded-full", liveOf(s.id)?.busy ? "bg-brand animate-pulse" : "bg-add")} />}
                </button>
              ))}
            </div>
          ))}
        </nav>
        {catalog && <UsageMeter account={usageAccountKey(catalog.account)} usage={usage} fetchedAt={usageAt} mini />}
        {account("text-muted-foreground hover:text-foreground size-8 p-0", <UserRound className="size-4" />)}
      </div>
    );
  }

  return (
    <div className="flex h-full w-64 flex-col gap-1 p-2">
      <Button variant="ghost" className="text-muted-foreground justify-start" onClick={search}><Search />Search<kbd className="ml-auto font-mono text-[11px]">Ctrl K</kbd></Button>
      <Button variant={settingsOpen ? "secondary" : "ghost"} className={cn("justify-start", !settingsOpen && "text-muted-foreground")} onClick={openSettings}><Settings />Settings</Button>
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
              {/* A trunk under the project icon, with a rounded branch into each session. */}
              <div className="ml-5">
                {project.sessions.map((s) => {
                  const info = liveOf(s.id);
                  const differs = Boolean(info?.account && catalog?.account && info.account !== catalog.account);
                  return (
                    <div key={s.id} className={branch}>
                      <SessionRow session={s} active={s.id === selected} live={Boolean(info)} running={Boolean(info?.busy)} account={info?.account} showAccount={differs} open={() => open(s)}
                        rename={(title) => renameSession(s.id, title)} remove={() => deleteSession(s.id)} settle={() => settleSession(s.id, true)} />
                    </div>
                  );
                })}
              </div>
            </details>
            <div className="absolute top-0.5 right-1 flex items-center gap-0.5">
              <Button variant="ghost" size="icon" className="text-muted-foreground hover:text-destructive size-7" title={"Delete project " + folderName(project.path)} aria-label={"Delete project " + folderName(project.path)}
                onClick={() => setDeleting(key)}><Trash2 /></Button>
              <Button variant="ghost" size="icon" className="size-7" title={"New session in " + folderName(project.path)} aria-label={"New session in " + folderName(project.path)}
                onClick={() => newSession(project.path)}><Plus /></Button>
            </div>
          </div>
        ))}
        {settledSessions.length > 0 && (
          <details className="group mt-2">
            <summary className="hover:bg-accent flex cursor-pointer list-none items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-3.5 shrink-0 transition-transform group-open:rotate-90" />
              <span>Settled</span>
              <span className="bg-muted ml-auto rounded px-1.5 py-0.5 text-[10px] font-normal">{settledSessions.length}</span>
            </summary>
            <div className="mt-0.5 flex flex-col">
              {settledSessions.map((s) => {
                const info = liveOf(s.id);
                const differs = Boolean(info?.account && catalog?.account && info.account !== catalog.account);
                return (
                  <SessionRow key={s.id} session={s} active={s.id === selected} live={Boolean(info)} running={Boolean(info?.busy)} account={info?.account} showAccount={differs} settled project={folderName(s.workspace)} open={() => open(s)}
                    rename={(title) => renameSession(s.id, title)} remove={() => deleteSession(s.id)} settle={() => settleSession(s.id, false)} />
                );
              })}
            </div>
          </details>
        )}
      </nav>
      {catalog && <UsageMeter account={usageAccountKey(catalog.account)} usage={usage} fetchedAt={usageAt} mini={false} />}
      {account("w-full justify-between border", <><span className="truncate">{catalog?.account || "Environment"}</span><ChevronsUpDown className="size-3.5 shrink-0 opacity-50" /></>)}
    </div>
  );
}
