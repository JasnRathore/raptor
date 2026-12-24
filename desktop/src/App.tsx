import { ArrowDown, ArrowLeft, Cpu, FileDiff, FolderOpen, Gauge, KeyRound, LoaderCircle, LogIn, PanelLeft, Plus, Settings, Shield, SquareSlash, User } from "lucide-react";
import { AnimatePresence, motion, MotionConfig } from "motion/react";
import { useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { AddAccount, type AddMethod } from "@/components/add-account";
import { Composer } from "@/components/composer";
import { dismiss, PromptCard } from "@/components/prompt-card";
import { Review } from "@/components/review";
import { SettingsView } from "@/components/settings-view";
import { Sidebar, type LiveInfo } from "@/components/sidebar";
import { TimelineItem } from "@/components/timeline";
import { usageSummary, readCachedUsage } from "@/components/usage-meter";
import { WindowControls } from "@/components/title-bar";
import { ResizeHandle } from "@/components/resize-handle";
import { folderKey, folderName, tauri, type BridgeEvent, type DaemonSessionList, type Session, type Transcript } from "@/bridge";
import { initial, initialStore, reduceStore, usageAccountKey } from "@/state";

// A session with nothing but the startup pills has not been used yet.
const unused = (items: { kind: string }[]) => items.every((item) => item.kind === "loaded");

// These fill the composer so the wording can be changed before sending.
const STARTERS = [
  ["Explain how this project works", "Explain how this project is laid out and how the main parts fit together."],
  ["Review my uncommitted changes", "Review my uncommitted changes and point out bugs or risky spots."],
  ["Run the tests and fix failures", "Run the tests, then fix whatever fails."],
];

// Projects stay listed even before they have a session.
const savedProjects = (): string[] => {
  try { return JSON.parse(localStorage.getItem("projects") ?? "[]"); } catch { return []; }
};

// Deleted projects stay hidden until opened again; their files and saved sessions stay on disk.
const savedHiddenProjects = (): string[] => {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem("hiddenProjects") ?? "[]");
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string").map(folderKey) : [];
  } catch { return []; }
};

// localStorage only remembers the last folder; the app works without it.
const remember = (value?: string) => {
  try { if (value === undefined) return localStorage.getItem("folder"); localStorage.setItem("folder", value); } catch {}
  return null;
};

export function App() {
  const [store, dispatch] = useReducer(reduceStore, initialStore);
  const activeKey = store.active;
  const active = activeKey !== null ? store.sessions[activeKey] : undefined;
  const state = active?.state ?? { ...initial, busy: false };
  const cwd = active?.cwd ?? "";
  // Keep the sidebar's lists stable while a preview loads or a bridge starts: fall back to the last catalog.
  const sidebarCatalog = state.catalog ?? store.lastCatalog;
  const selectedId = state.catalog?.sessionId ?? active?.savedId ?? null;
  const activeLive = Boolean(active?.live && !active.state.ended);
  const [projects, setProjects] = useState(savedProjects);
  const [hiddenProjects, setHiddenProjects] = useState(savedHiddenProjects);
  const [sidebar, setSidebar] = useState(true);
  const [review, setReview] = useState(false);
  const [palette, setPalette] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [reopenLast, setReopenLast] = useState(() => { try { return localStorage.getItem("reopenLast") !== "0"; } catch { return true; } });
  const [startMinimized, setStartMinimized] = useState(() => { try { return localStorage.getItem("startMinimized") === "1"; } catch { return false; } });
  const [adding, setAdding] = useState<AddMethod | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const started = useRef<Promise<void> | null>(null);
  const nextKey = useRef(0);
  const waking = useRef(new Set<number>()); // previews attaching a bridge; sends wait for its first catalog
  const pendingSends = useRef(new Map<number, object[]>());
  const transcriptWaiters = useRef(new Map<number, { key: number; helper: number }>());
  const nextRequest = useRef(1000);
  const changesWaiters = useRef(new Map<number, number>()); // request id → previewed session waiting for its diff
  const rpcWaiters = useRef(new Map<number, { helper: number; resolve: (value: unknown) => void; reject: (err: Error) => void }>());
  const liveKeys = useRef<number[]>([]);
  liveKeys.current = Object.values(store.sessions)
    .filter((s) => s.live && !s.attaching && !s.state.ended)
    .map((s) => s.key);
  const storeRef = useRef(store);
  storeRef.current = store;

  const postTo = (key: number, message: object) => {
    void tauri().core.invoke("send", { session: key, line: JSON.stringify(message) })
      .catch((e) => dispatch({ type: "bridge", key, event: { type: "note", level: "error", text: String(e) } }));
  };
  const liveBridge = (): number | null => {
    const current = storeRef.current;
    const activeNow = current.active !== null ? current.sessions[current.active] : undefined;
    if (activeNow?.live && !activeNow.state.ended) return current.active;
    const found = Object.values(current.sessions).find((s) => s.live && !s.state.ended);
    return found ? found.key : null;
  };
  // Previews have no process: the first message or command resumes a bridge for them.
  const wake = (key: number, message?: object): boolean => {
    const session = storeRef.current.sessions[key];
    if (!session || session.live || session.state.ended || !session.savedId) return false;
    if (message) {
      const queued = pendingSends.current.get(key) ?? [];
      pendingSends.current.set(key, [...queued, message]);
    }
    if (waking.current.has(key)) return true;
    waking.current.add(key);
    dispatch({ type: "attach", key });
    void spawn(key, session.cwd, session.savedId, false);
    return true;
  };
  const sendTo = (key: number, message: object) => {
    const session = storeRef.current.sessions[key];
    const { type } = message as { type?: string };
    if (session && !session.live && !session.state.ended) {
      if (type === "interrupt" || type === "focus") return;
      wake(key, message);
      return;
    }
    if (waking.current.has(key)) {
      const queued = pendingSends.current.get(key) ?? [];
      pendingSends.current.set(key, [...queued, message]);
      return;
    }
    postTo(key, message);
  };
  const send = (message: object) => { if (activeKey !== null) sendTo(activeKey, message); };
  // From the home screen, account and model commands go to the background bridge.
  const command = (text: string) => {
    const key = activeKey ?? liveBridge();
    if (key !== null) sendTo(key, { type: "submit", text, silent: true });
  };
  const bridgeRequest = <T,>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
    const helper = liveBridge();
    if (helper === null) return Promise.reject(new Error("No running session is available."));
    const id = ++nextRequest.current;
    return new Promise<T>((resolve, reject) => {
      rpcWaiters.current.set(id, { helper, resolve: (value) => resolve(value as T), reject });
      postTo(helper, { type: "request", id, method, params });
    });
  };
  const updateReopenLast = (value: boolean) => {
    setReopenLast(value);
    try { localStorage.setItem("reopenLast", value ? "1" : "0"); } catch {}
  };
  const updateStartMinimized = (value: boolean) => {
    setStartMinimized(value);
    try { localStorage.setItem("startMinimized", value ? "1" : "0"); } catch {}
  };

  // Untouched idle sessions not in the saved list would otherwise run hidden in the background.
  const pruneEmpty = () => {
    for (const s of Object.values(storeRef.current.sessions)) {
      if (!s.live || s.state.ended || s.state.busy || !unused(s.state.items) || s.state.catalog === null || s.attaching || waking.current.has(s.key)) continue;
      void tauri().core.invoke("stop", { session: s.key }).catch(() => {});
      dispatch({ type: "remove", key: s.key });
    }
  };

  async function spawn(key: number, dir: string, resumeId?: string | null, fallbackToCwd = true, background = false, daemonSession?: string): Promise<void> {
    try {
      const folder = await tauri().core.invoke<string>("start", {
        cwd: dir,
        session: key,
        resume: resumeId ?? null,
        daemonSession: daemonSession ?? null,
      });
      dispatch({ type: "started", key, cwd: folder });
      postTo(key, { type: "focus", focused: document.hasFocus() });
      if (!background) remember(folder);
      if (!background) setProjects((all) => {
        const next = all.some((p) => folderKey(p) === folderKey(folder)) ? all : [...all, folder];
        try { localStorage.setItem("projects", JSON.stringify(next)); } catch {}
        return next;
      });
    } catch (e) {
      waking.current.delete(key);
      pendingSends.current.delete(key);
      if (dir && fallbackToCwd) {
        dispatch({ type: "remove", key });
        return start("", undefined, background);
      }
      dispatch({ type: "startFailed", key, text: String(e) });
    }
  }

  async function start(dir: string, resumeId?: string, background = false): Promise<void> {
    if (!background) pruneEmpty();
    const key = ++nextKey.current;
    dispatch({ type: "start", key, cwd: dir, resumeId, background });
    await spawn(key, dir, resumeId, true, background);
  }
  // Looking at a saved session reads its transcript without starting a bridge; it only wakes on use.
  const loadPreview = (session: Session) => {
    const helper = liveBridge();
    if (helper === null) {
      void start(session.workspace, session.id);
      return;
    }
    const key = ++nextKey.current;
    dispatch({ type: "openPreview", key, cwd: session.workspace, id: session.id });
    const id = ++nextRequest.current;
    transcriptWaiters.current.set(id, { key, helper });
    postTo(helper, { type: "request", id, method: "transcript", params: { id: session.id } });
  };
  const open = (s: Session) => {
    setSettingsOpen(false);
    const current = storeRef.current;
    const liveSession = Object.values(current.sessions).find(
      (x) => x.live && !x.state.ended && (x.savedId === s.id || x.state.catalog?.sessionId === s.id),
    );
    if (liveSession) { dispatch({ type: "activate", key: liveSession.key }); return; }
    const preview = Object.values(current.sessions).find((x) => !x.live && !x.state.ended && x.savedId === s.id);
    if (preview) { dispatch({ type: "activate", key: preview.key }); return; }
    loadPreview(s);
  };
  // Hidden projects stay hidden even when their saved sessions are still in the catalog.
  const revealProject = (path: string) => {
    const key = folderKey(path);
    setHiddenProjects((all) => {
      if (!all.includes(key)) return all;
      const next = all.filter((k) => k !== key);
      try { localStorage.setItem("hiddenProjects", JSON.stringify(next)); } catch {}
      return next;
    });
  };
  const deleteProject = (path: string) => {
    const key = folderKey(path);
    setProjects((all) => {
      const next = all.filter((p) => folderKey(p) !== key);
      try { localStorage.setItem("projects", JSON.stringify(next)); } catch {}
      return next;
    });
    setHiddenProjects((all) => {
      if (all.includes(key)) return all;
      const next = [...all, key];
      try { localStorage.setItem("hiddenProjects", JSON.stringify(next)); } catch {}
      return next;
    });
    // Do not reopen a deleted last-used folder on the next start.
    const last = remember();
    if (last && folderKey(last) === key) { try { localStorage.removeItem("folder"); } catch {} }
  };
  const restoreProject = (key: string) => {
    setHiddenProjects((all) => {
      const next = all.filter((k) => k !== key);
      try { localStorage.setItem("hiddenProjects", JSON.stringify(next)); } catch {}
      return next;
    });
  };
  const restoreAllProjects = () => {
    setHiddenProjects([]);
    try { localStorage.setItem("hiddenProjects", "[]"); } catch {}
  };
  // New sessions get their own bridge, so they run alongside any session that is already busy.
  const newSession = (path: string) => {
    // No project is chosen on the home screen, so ask for one.
    if (!path) return void openFolder();
    setSettingsOpen(false);
    revealProject(path);
    const empty = Object.values(storeRef.current.sessions).find(
      (x) => x.live && !x.state.ended && !x.savedId && !x.attaching && x.state.catalog !== null &&
        folderKey(x.cwd) === folderKey(path) && unused(x.state.items) && !x.state.busy,
    );
    if (empty) { dispatch({ type: "activate", key: empty.key }); return; }
    void start(path);
  };
  const openFolder = async () => {
    const dir = await tauri().dialog.open({ directory: true });
    if (typeof dir === "string" && dir) { setSettingsOpen(false); revealProject(dir); await start(dir); }
  };

  // Ask a live bridge on the displayed account for usage (including from Home,
  // previews, or while a session is busy) whenever the account changes, a background
  // session syncs or finishes a turn, and periodically while running.
  const account = sidebarCatalog?.account ?? "";
  const usageAccount = sidebarCatalog ? usageAccountKey(account) : null;
  const usageBridgeKey = (() => {
    if (usageAccount === null) return null;
    if (activeKey !== null && activeLive && !active?.attaching && active?.state.catalog?.account === account) return activeKey;
    const match = Object.values(store.sessions).find(
      (s) => s.live && !s.attaching && !s.state.ended && s.state.catalog?.account === account,
    );
    if (match) return match.key;
    if (activeKey !== null && activeLive && !active?.attaching) return activeKey;
    const fallback = Object.values(store.sessions).find((s) => s.live && !s.attaching && !s.state.ended);
    return fallback ? fallback.key : null;
  })();
  const anyBusy = Object.values(store.sessions).some((s) => s.live && !s.state.ended && s.state.busy);
  useEffect(() => {
    if (usageBridgeKey === null || usageAccount === null) return;
    const ask = () => postTo(usageBridgeKey, { type: "request", id: 4, method: "usage" });
    // Debounce bursts of synced/idle events; the bridge also shares a per-account cache.
    const initialTimer = setTimeout(ask, 1500);
    const timer = setInterval(ask, anyBusy ? 120000 : 300000);
    return () => {
      clearTimeout(initialTimer);
      clearInterval(timer);
    };
  }, [usageBridgeKey, usageAccount, anyBusy, store.usageEpoch]);

  const renameSession = (id: string, title: string) => {
    const key = liveBridge();
    if (key !== null) postTo(key, { type: "request", id: 5, method: "renameSession", params: { id, title } });
  };
  const deleteSession = (id: string) => {
    const key = liveBridge();
    if (key !== null) postTo(key, { type: "request", id: 6, method: "deleteSession", params: { id } });
  };
  const settleSession = (id: string, settled: boolean) => {
    const key = liveBridge();
    if (key !== null) postTo(key, { type: "request", id: 9, method: "settleSession", params: { id, settled } });
  };
  const [reviewWidth, setReviewWidth] = useState(() => {
    try { return Number(localStorage.getItem("reviewWidth")) || window.innerWidth * 0.42; } catch { return window.innerWidth * 0.42; }
  });
  const [resizing, setResizing] = useState(false);
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);
  useEffect(() => {
    const measure = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);
  // Leave the conversation at least 320px, however wide the panel was saved.
  const clampReview = (width: number) => Math.max(240, Math.min(width, windowWidth - (sidebar ? 256 : 56) - 328));
  const resizeReview = (width: number) => {
    const next = clampReview(width);
    setReviewWidth(next);
    try { localStorage.setItem("reviewWidth", String(Math.round(next))); } catch {}
  };
  // A previewed session has no bridge of its own, so borrow one running in the same folder; with none, wake it.
  const refresh = () => {
    if (activeKey === null || !active || active.state.ended) return;
    const request = { type: "request", id: 1, method: "changes" };
    if (active.live) return send(request);
    const helper = Object.values(storeRef.current.sessions).find(
      (s) => s.live && !s.attaching && !s.state.ended && folderKey(s.cwd) === folderKey(active.cwd),
    );
    if (!helper) return send(request);
    const id = ++nextRequest.current;
    changesWaiters.current.set(id, activeKey);
    postTo(helper.key, { ...request, id });
  };

  useEffect(() => {
    // Listen once, then start the first session (also under StrictMode's double effect).
    started.current ??= (async () => {
      await tauri().event.listen("bridge", ({ payload: [id, line] }) => {
        const event = JSON.parse(line) as BridgeEvent;
        if (event.type === "response" && typeof event.id === "number" && transcriptWaiters.current.has(event.id)) {
          const waiter = transcriptWaiters.current.get(event.id)!;
          transcriptWaiters.current.delete(event.id);
          dispatch({
            type: "previewLoaded",
            key: waiter.key,
            result: event.error ? null : (event.result as Transcript),
            ...(event.error ? { error: String(event.error) } : {}),
          });
          return;
        }
        const previewKey = event.type === "response" && typeof event.id === "number" ? changesWaiters.current.get(event.id) : undefined;
        if (previewKey !== undefined) {
          changesWaiters.current.delete(event.id as number);
          dispatch({ type: "bridge", key: previewKey, event: { ...event, id: 1 } });
          return;
        }
        if (event.type === "response" && typeof event.id === "number" && rpcWaiters.current.has(event.id)) {
          const waiter = rpcWaiters.current.get(event.id)!;
          rpcWaiters.current.delete(event.id);
          if (event.error) waiter.reject(new Error(String(event.error)));
          else waiter.resolve(event.result);
          return;
        }
        dispatch({ type: "bridge", key: id, event });
        if (event.type === "catalog") {
          const queued = pendingSends.current.get(id);
          if (queued) {
            pendingSends.current.delete(id);
            waking.current.delete(id);
            for (const message of queued) postTo(id, message);
          }
        }
        if (event.type === "exit") {
          waking.current.delete(id);
          pendingSends.current.delete(id);
          for (const [requestId, waiter] of transcriptWaiters.current) {
            if (waiter.helper !== id) continue;
            transcriptWaiters.current.delete(requestId);
            dispatch({ type: "previewLoaded", key: waiter.key, result: null, error: "The bridge ended before loading this session." });
          }
          for (const [requestId, waiter] of rpcWaiters.current) {
            if (waiter.helper !== id) continue;
            rpcWaiters.current.delete(requestId);
            waiter.reject(new Error("The bridge ended before answering."));
          }
        }
      });
      await tauri().event.listen("bridge-error", ({ payload: [id, line] }) => {
        dispatch({ type: "bridge", key: id, event: { type: "note", level: "error", text: line } });
      });
      // Reattach to background daemon sessions that kept running while the window was closed.
      let attached = 0;
      let urgentKey: number | null = null;
      try {
        const raw = await tauri().core.invoke<string>("daemon_sessions");
        const list = JSON.parse(raw) as DaemonSessionList;
        const running = (Array.isArray(list.sessions) ? list.sessions : [])
          .filter((s) => s !== null && typeof s === "object" && typeof s.id === "string" && s.status !== "ended" && typeof s.cwd === "string")
          .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
        for (const info of running) {
          const key = ++nextKey.current;
          dispatch({ type: "start", key, cwd: info.cwd, resumeId: info.savedId ?? undefined, background: true, daemonSession: info.id });
          await spawn(key, info.cwd, info.savedId ?? null, false, true, info.id);
          attached++;
          if (urgentKey === null && (info.busy || info.pending === "question" || info.pending === "pick")) urgentKey = key;
        }
      } catch {
        // No daemon (or listing failed): the normal foreground startup below applies.
      }
      const initialDir = (() => {
        try { return localStorage.getItem("reopenLast") !== "0" ? (remember() ?? "") : ""; } catch { return remember() ?? ""; }
      })();
      if (attached === 0) await start(initialDir, undefined, true);
      if (urgentKey !== null) dispatch({ type: "activate", key: urgentKey });
      try {
        if (localStorage.getItem("startMinimized") === "1") {
          void tauri().core.invoke("hide_window").catch(() => {});
        }
      } catch {}
    })();
  }, []);

  useEffect(() => {
    const focus = () => {
      const focused = document.hasFocus();
      for (const key of liveKeys.current) postTo(key, { type: "focus", focused });
    };
    window.addEventListener("focus", focus);
    window.addEventListener("blur", focus);
    return () => { window.removeEventListener("focus", focus); window.removeEventListener("blur", focus); };
  }, []);

  // A hidden bridge that needs an answer (sign-in) or failed to start has to be shown.
  useEffect(() => {
    if (activeKey !== null) return;
    const needy = Object.values(store.sessions).find((s) => s.state.question || s.state.ended);
    if (needy) dispatch({ type: "activate", key: needy.key });
  }, [activeKey, store.sessions]);

  // Switching back to a live session refreshes its catalog so shared lists are current.
  useEffect(() => {
    if (activeKey === null) return;
    const session = storeRef.current.sessions[activeKey];
    if (!session || !session.live || session.attaching || session.state.ended || !session.state.catalog) return;
    postTo(activeKey, { type: "request", id: 8, method: "catalog" });
  }, [activeKey]);

  // Keep the diff current: when the panel opens, the session changes, and after each task.
  useEffect(() => { if (review && !state.busy && !state.loading) refresh(); }, [review, activeKey, activeLive, state.busy, state.loading]);
  useEffect(() => { stick.current = true; setAway(false); }, [activeKey]);
  useLayoutEffect(() => {
    if (stick.current) scroll.current?.scrollTo({ top: scroll.current.scrollHeight });
  }, [activeKey, state.items, state.question]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return; // a menu, dialog or the composer used it
      const key = e.key.toLowerCase();
      const escape = state.question && dismiss(state.question, send);
      if (e.ctrlKey && key === "k") setPalette((v) => !v);
      else if (e.ctrlKey && key === "n") newSession(cwd);
      else if (e.ctrlKey && key === "b") setSidebar((v) => !v);
      else if (e.ctrlKey && key === "d") setReview((v) => !v);
      else if (e.key === "Escape") {
        if (settingsOpen) setSettingsOpen(false);
        else if (escape) escape();
        else if (state.busy) send({ type: "interrupt" });
        else setReview(false);
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const run = (action: () => unknown) => () => { setPalette(false); void action(); };
  const hidden = new Set(hiddenProjects);
  const sidebarCwd = cwd && hidden.has(folderKey(cwd)) ? "" : cwd;
  const visibleSessions = sidebarCatalog?.sessions.filter((s) => !hidden.has(folderKey(s.workspace)));
  const sidebarCatalogView = sidebarCatalog ? { ...sidebarCatalog, sessions: visibleSessions ?? [] } : null;
  const sidebarState = sidebarCatalogView ? { ...state, catalog: sidebarCatalogView } : state;
  const title = !active ? "Home" :
    (selectedId ? sidebarCatalog?.sessions.find((s) => s.id === selectedId)?.title : "") ||
    (active?.savedId && active.savedId === selectedId ? "Untitled session" : "New session");
  const usageEntry = usageAccount ? store.usageByAccount[usageAccount] : undefined;
  const usage = usageEntry?.usage;
  const usageAt = usageEntry?.at;
  const live: LiveInfo[] = Object.values(store.sessions)
    .filter((s) => s.live && !s.state.ended)
    .map((s) => ({
      sessionId: s.state.catalog?.sessionId ?? s.savedId ?? null,
      busy: s.state.busy,
      live: true,
      ...(s.state.catalog?.account ? { account: s.state.catalog.account } : {}),
    }));
  const completion = active?.completion ?? null;
  const history = active?.history ?? [];
  const setCompletion = (value: { line: string } | null) => { if (activeKey !== null) dispatch({ type: "completion", key: activeKey, value }); };

  return (
    <MotionConfig reducedMotion="user">
      <div className="relative flex h-full">
        <WindowControls />
        <motion.aside initial={false} animate={{ width: sidebar ? 256 : 56 }} transition={{ type: "spring", stiffness: 400, damping: 40 }} className="shrink-0 overflow-hidden">
          <Sidebar renameSession={renameSession} settleSession={settleSession} deleteSession={deleteSession} deleteProject={deleteProject} usage={usage} usageAt={usageAt} usageByAccount={store.usageByAccount} state={sidebarState} selectedId={settingsOpen ? null : selectedId} cwd={sidebarCwd} mini={!sidebar} live={live} open={open} projects={projects.filter((p) => !hidden.has(folderKey(p)))} newSession={newSession} openFolder={openFolder} search={() => setPalette(true)} openSettings={() => setSettingsOpen((v) => !v)} settingsOpen={settingsOpen} command={command} />
        </motion.aside>
        <main className={"bg-background my-2 flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border shadow-sm" + (review && active && !settingsOpen ? "" : " mr-2")}>
          <header data-tauri-drag-region className={"flex h-11 shrink-0 items-center gap-2 border-b px-2" + (review && active && !settingsOpen ? "" : " pr-[118px]")}>
            <Button variant="ghost" size="icon" className="size-7" title="Toggle sidebar (Ctrl B)" onClick={() => setSidebar(!sidebar)}><PanelLeft /></Button>
            <h1 data-tauri-drag-region className="flex-1 truncate font-medium">{settingsOpen ? "Settings" : title}</h1>
            {settingsOpen ? (
              <Button variant="ghost" size="sm" onClick={() => setSettingsOpen(false)}><ArrowLeft />Back</Button>
            ) : (
              active && <Button variant={review ? "secondary" : "ghost"} size="sm" title="Ctrl D" onClick={() => setReview(!review)}><FileDiff />Review</Button>
            )}
          </header>
          <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto px-5"
            onScroll={(e) => { const v = e.currentTarget; stick.current = v.scrollHeight - v.scrollTop - v.clientHeight < 60; setAway(!stick.current); }}>
            {settingsOpen ? (
              <SettingsView
                onClose={() => setSettingsOpen(false)}
                accounts={sidebarCatalog?.accounts ?? []}
                activeAccount={account}
                projects={projects}
                hiddenProjects={hiddenProjects}
                sessions={sidebarCatalog?.sessions ?? []}
                reopenLast={reopenLast}
                setReopenLast={updateReopenLast}
                startMinimized={startMinimized}
                setStartMinimized={updateStartMinimized}
                command={command}
                addProject={() => void openFolder()}
                hideProject={deleteProject}
                restoreProject={restoreProject}
                restoreAllProjects={restoreAllProjects}
                newSession={newSession}
                request={bridgeRequest}
              />
            ) : !active ? (
              <motion.div initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} className="text-muted-foreground flex h-full flex-col items-center justify-center gap-3 text-center">
                <img src="/raptor.png" alt="raptor" className="mb-1 size-14 select-none" draggable={false} />
                <h2 className="text-foreground text-2xl font-semibold tracking-tight">Welcome to raptor</h2>
                <p>Open a folder to start, or pick a session from the sidebar.</p>
                <Button variant="outline" className="text-foreground mt-2" onClick={() => void openFolder()}><FolderOpen />Open folder</Button>
              </motion.div>
            ) : state.loading ? (
              <div className="text-muted-foreground flex h-full items-center justify-center gap-2 text-sm">
                <LoaderCircle className="text-brand size-4 animate-spin" /> Loading session…
              </div>
            ) : state.items.length === 0 ? (
              <motion.div initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} className="text-muted-foreground flex h-full flex-col items-center justify-center gap-2 text-center">
                <h2 className="text-foreground text-2xl font-semibold tracking-tight">What should we work on?</h2>
                <span className="max-w-full truncate">{cwd}</span>
                <div className="mt-4 flex w-full max-w-md flex-col gap-1.5">
                  {STARTERS.map(([label, line]) => (
                    <Button key={label} variant="outline" className="text-foreground h-auto justify-start py-2.5" onClick={() => setCompletion({ line })}>{label}</Button>
                  ))}
                </div>
              </motion.div>
            ) : (
              <div key={activeKey ?? 0} className="mx-auto flex max-w-3xl flex-col gap-3 py-6">{state.items.map((item) => <TimelineItem key={item.id} item={item} />)}</div>
            )}
          </div>
          {active && !settingsOpen && <div className="relative mx-auto w-full max-w-3xl shrink-0 px-4 pb-4">
            {away && state.items.length > 0 && (
              <Button variant="secondary" size="sm" className="absolute -top-10 left-1/2 -translate-x-1/2 rounded-full shadow-md"
                onClick={() => scroll.current?.scrollTo({ top: scroll.current.scrollHeight })}><ArrowDown />Latest</Button>
            )}
            {state.ended && activeKey !== null && <Button className="mb-2 w-full" variant="outline" onClick={() => { dispatch({ type: "remove", key: activeKey }); void start(cwd); }}>Restart session</Button>}
            {state.activity && <div className="text-muted-foreground flex items-center gap-2 px-1 pb-2"><LoaderCircle className="text-brand size-3.5 animate-spin" />{state.activity}</div>}
            <AnimatePresence>
              {state.question && <PromptCard key={(activeKey ?? 0) + ":" + state.question.id} q={state.question} send={send} />}
            </AnimatePresence>
            <Composer
              key={activeKey ?? 0}
              state={state}
              cwd={cwd}
              savedId={state.catalog?.saved ? state.catalog.sessionId : (active?.savedId ?? null)}
              history={history}
              completion={completion}
              suggestions={active?.suggestions}
              send={send}
              command={command}
            />
          </div>}
          {settingsOpen && state.question && (
            <div className="mx-auto w-full max-w-3xl shrink-0 px-4 pb-4">
              <AnimatePresence>
                <PromptCard key={(activeKey ?? 0) + ":" + state.question.id} q={state.question} send={send} />
              </AnimatePresence>
            </div>
          )}
        </main>
        <AnimatePresence initial={false}>
          {review && active && !settingsOpen && <ResizeHandle key="resize" width={clampReview(reviewWidth)} resize={resizeReview} dragging={setResizing} />}
          {review && active && !settingsOpen && (
            <motion.section key="review" initial={{ width: 0, opacity: 0 }} animate={{ width: clampReview(reviewWidth), opacity: 1 }} exit={{ width: 0, opacity: 0 }}
              transition={resizing ? { duration: 0 } : { type: "spring", stiffness: 400, damping: 40 }} className="bg-background my-2 mr-2 shrink-0 overflow-hidden rounded-xl border">
              <Review changes={active?.changes ?? null} refresh={refresh} close={() => setReview(false)} />
            </motion.section>
          )}
        </AnimatePresence>
      </div>
      <CommandDialog open={palette} onOpenChange={setPalette}>
        <CommandInput placeholder="Search actions and sessions." />
        <CommandList>
          <CommandEmpty>Nothing found.</CommandEmpty>
          <CommandGroup heading="Actions">
            <CommandItem onSelect={run(() => newSession(cwd))}><Plus />New session</CommandItem>
            <CommandItem onSelect={run(openFolder)}><FolderOpen />Open folder</CommandItem>
            <CommandItem onSelect={run(() => setReview(true))}><FileDiff />Review changes</CommandItem>
            <CommandItem onSelect={run(() => setSidebar((v) => !v))}><PanelLeft />Toggle sidebar</CommandItem>
            <CommandItem onSelect={run(() => setSettingsOpen(true))}><Settings />Settings</CommandItem>
          </CommandGroup>
          <CommandGroup heading="Accounts">
            <CommandItem onSelect={run(() => setAdding("login"))}><LogIn />Add account: sign in</CommandItem>
            <CommandItem onSelect={run(() => setAdding("add"))}><KeyRound />Add account: use sessionKey</CommandItem>
            {sidebarCatalog?.accounts.filter((a) => a !== account).map((a) => {
              const stats = usageSummary(store.usageByAccount[a]?.usage ?? readCachedUsage(a)?.usage);
              return (
                <CommandItem key={a} value={"account " + a} onSelect={run(() => command("/account use " + a))}>
                  <User />Switch to {a}
                  {stats.length > 0 && (
                    <span className="text-muted-foreground ml-auto flex shrink-0 items-center gap-1 text-[11px] tabular-nums">
                      {stats.map((s) => <span key={s.short} className={s.percent >= 90 ? "text-destructive" : undefined}>{s.short} {s.percent}%</span>)}
                    </span>
                  )}
                </CommandItem>
              );
            })}
          </CommandGroup>
          <CommandGroup heading="Model">
            {sidebarCatalog?.models.map((m) => (
              <CommandItem key={m.id} value={"model " + m.id} keywords={[m.name]} onSelect={run(() => command("/model " + m.id))}><Cpu />{m.name}</CommandItem>
            ))}
          </CommandGroup>
          <CommandGroup heading="Effort">
            {["low", "medium", "high"].map((level) => (
              <CommandItem key={level} value={"effort " + level} onSelect={run(() => command("/effort " + level))}><Gauge />Effort: {level}</CommandItem>
            ))}
          </CommandGroup>
          <CommandGroup heading="Permissions">
            {/* Auto skips approvals, so it is left out here as in the composer's picker. */}
            {[["edit", "Edit files"], ["ask", "Ask first"], ["plan", "Plan only"]].map(([mode, label]) => (
              <CommandItem key={mode} value={"mode " + mode} keywords={[label!]} onSelect={run(() => send({ type: "request", id: 3, method: "setMode", params: { mode } }))}><Shield />{label}</CommandItem>
            ))}
          </CommandGroup>
          <CommandGroup heading="Commands">
            {/* These fill the message box, so arguments can be added before sending. */}
            {sidebarCatalog?.commands.map((cmd) => (
              <CommandItem key={cmd.name} value={"/" + cmd.name} keywords={[cmd.description]} onSelect={run(() => setCompletion({ line: "/" + cmd.name + " " }))}>
                <SquareSlash />/{cmd.name}<span className="text-muted-foreground ml-auto truncate text-xs">{cmd.description}</span>
              </CommandItem>
            ))}
          </CommandGroup>
          <CommandGroup heading="Sessions">
            {sidebarCatalogView?.sessions.map((s) => (
              <CommandItem key={s.id} value={s.title + " " + s.id} onSelect={run(() => open(s))}>{s.title || "Untitled session"}<span className="text-muted-foreground ml-auto text-xs">{folderName(s.workspace)}</span></CommandItem>
            ))}
          </CommandGroup>
        </CommandList>
      </CommandDialog>
      <AddAccount method={adding} close={() => setAdding(null)} command={command} />
    </MotionConfig>
  );
}
