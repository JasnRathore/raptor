import {
  Archive,
  ArrowLeftRight,
  Check,
  Copy,
  Download,
  FolderOpen,
  FolderPlus,
  HardDrive,
  KeyRound,
  LogIn,
  Power,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Square,
  Trash2,
  Upload,
  User,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AddAccount, type AddMethod } from "@/components/add-account";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { folderKey, folderName, tauri, type DaemonSessionList, type Session } from "@/bridge";
import { cn } from "@/lib/utils";

type Tab = "startup" | "sessions" | "accounts" | "projects" | "transfer" | "paths" | "update";

type ExportBundle = {
  version: number;
  exportedAt: string;
  activeAccount: string | null;
  accounts: Record<string, string>;
};

type ImportResult = {
  imported: number;
  updated: number;
  skipped: number;
  invalid: string[];
  accounts: string[];
};

type SessionSettings = {
  autoSettleDays: number;
};

type SessionExportBundle = {
  version: number;
  exportedAt: string;
  settings: SessionSettings;
  sessions: unknown[];
};

type AccountCheckWindow = {
  key: string;
  label: string;
  utilizationPercent?: number;
  resetsAtMs: number | null;
};

type AccountCheckResult = {
  name: string;
  status: "valid" | "invalid" | "missing" | "error";
  email?: string;
  plan?: string;
  usagePercent?: number | null;
  withinLimit?: boolean;
  resetsAt?: string | null;
  windows?: AccountCheckWindow[];
  error?: string;
  checkedAt: number;
};

type UpdateCheckResult = {
  configured: boolean;
  source: string | null;
  sourceOrigin: "env" | "config" | "default" | null;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  notes: string | null;
  publishedAt: string | null;
  platform: string;
  cliAsset: boolean;
  desktopAsset: boolean;
  installers?: string[];
  error?: string;
};

type PathSettings = {
  home: string;
  configFile: string;
  historyFile: string;
  identityFile: string;
  source: "env" | "hermetic" | "custom" | "default";
  defaultHome: string;
  userHome: string;
  locationFile: string;
  customHome: string | null;
  savedCliPath: string | null;
  savedNodePath: string | null;
  overrides: { home: string | null; cli: string | null; node: string | null };
  cliError?: string;
  appExe: string | null;
  appDir: string | null;
  bundledCliPath: string | null;
  activeCliPath: string;
  activeCliSource: "env" | "saved" | "bundled" | "dev";
  activeCliKind: "js" | "executable";
  activeNodePath: string;
  nodeSource: "env" | "saved" | "path";
};

type DataHomeChange = {
  home: string;
  previousHome: string;
  source: PathSettings["source"];
  migrated: boolean;
  copiedFiles: number;
  destinationHadData: boolean;
  defaultHome: string;
};

type PathsMutationResult = {
  status: PathSettings;
  changed: {
    data?: DataHomeChange;
    cliPath?: string | null;
    nodePath?: string | null;
  };
};

type UpdateInstallResult = {
  previousVersion: string;
  version: string;
  cliUpdated: boolean;
  desktopUpdated: boolean;
  desktopScheduled: boolean;
  restarting: boolean;
  notes: string | null;
};

function formatWindowReset(at: number): string {
  const minutes = Math.ceil((at - Date.now()) / 60000);
  if (minutes <= 0) return "resetting";
  if (minutes < 60) return `resets in ${minutes}m`;
  if (minutes < 24 * 60) return `resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return "resets " + new Date(at).toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

export type SettingsViewProps = {
  onClose: () => void;
  accounts: string[];
  activeAccount: string;
  projects: string[];
  hiddenProjects: string[];
  sessions: Session[];
  reopenLast: boolean;
  setReopenLast: (value: boolean) => void;
  startMinimized: boolean;
  setStartMinimized: (value: boolean) => void;
  command: (text: string) => void;
  addProject: () => void;
  hideProject: (path: string) => void;
  restoreProject: (key: string) => void;
  restoreAllProjects: () => void;
  newSession: (path: string) => void;
  request: <T>(method: string, params?: Record<string, unknown>) => Promise<T>;
};

function ToggleRow({
  label,
  description,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  description: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <label className={cn("bg-card flex items-center justify-between gap-4 rounded-lg border px-4 py-3", disabled && "opacity-60")}>
      <div className="min-w-0">
        <div className="text-sm font-medium">{label}</div>
        <div className="text-muted-foreground text-xs">{description}</div>
      </div>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="accent-brand size-4 shrink-0 cursor-pointer"
      />
    </label>
  );
}

const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
  { id: "startup", label: "Startup", icon: <Power className="size-3.5" /> },
  { id: "sessions", label: "Sessions", icon: <Archive className="size-3.5" /> },
  { id: "accounts", label: "Accounts", icon: <User className="size-3.5" /> },
  { id: "projects", label: "Projects", icon: <FolderOpen className="size-3.5" /> },
  { id: "paths", label: "Paths", icon: <HardDrive className="size-3.5" /> },
  { id: "transfer", label: "Import / Export", icon: <ArrowLeftRight className="size-3.5" /> },
  { id: "update", label: "Updates", icon: <RefreshCw className="size-3.5" /> },
];

export function SettingsView({
  onClose,
  accounts,
  activeAccount,
  projects,
  hiddenProjects,
  sessions,
  reopenLast,
  setReopenLast,
  startMinimized,
  setStartMinimized,
  command,
  addProject,
  hideProject,
  restoreProject,
  restoreAllProjects,
  newSession,
  request,
}: SettingsViewProps) {
  const [tab, setTab] = useState<Tab>("startup");
  const [adding, setAdding] = useState<AddMethod | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [accountNotice, setAccountNotice] = useState<{ level: "ok" | "error"; text: string } | null>(null);
  const [checks, setChecks] = useState<Record<string, AccountCheckResult>>({});
  const [checkingAll, setCheckingAll] = useState(false);
  const [checkingOne, setCheckingOne] = useState<Record<string, boolean>>({});
  const [editingKeyFor, setEditingKeyFor] = useState<string | null>(null);
  const [keyDraft, setKeyDraft] = useState("");
  const [reauthBusy, setReauthBusy] = useState<Record<string, boolean>>({});

  // Startup state
  const [launchOnBoot, setLaunchOnBoot] = useState(false);
  const [startupBusy, setStartupBusy] = useState(false);
  const [startupError, setStartupError] = useState<string | null>(null);
  const [daemonList, setDaemonList] = useState<DaemonSessionList | null>(null);
  const [daemonLoading, setDaemonLoading] = useState(false);

  // Update state
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [updateChecked, setUpdateChecked] = useState(false);
  const [updateChecking, setUpdateChecking] = useState(false);
  const [updateInstalling, setUpdateInstalling] = useState(false);
  const [updateNotice, setUpdateNotice] = useState<{ level: "ok" | "error" | "info"; text: string } | null>(null);
  const [updateSource, setUpdateSource] = useState("");
  const [updateSourceBusy, setUpdateSourceBusy] = useState(false);

  // Paths / installation state
  const [pathsInfo, setPathsInfo] = useState<PathSettings | null>(null);
  const [pathsLoaded, setPathsLoaded] = useState(false);
  const [pathsLoading, setPathsLoading] = useState(false);
  const [pathsBusy, setPathsBusy] = useState<string | null>(null);
  const [pathsNotice, setPathsNotice] = useState<{ level: "ok" | "error" | "info"; text: string } | null>(null);
  const [dataPathInput, setDataPathInput] = useState("");
  const [cliPathInput, setCliPathInput] = useState("");
  const [nodePathInput, setNodePathInput] = useState("");

  // Import / Export state
  const [overwriteImport, setOverwriteImport] = useState(true);
  const [importText, setImportText] = useState("");
  const [transferNotice, setTransferNotice] = useState<{ level: "ok" | "error"; text: string } | null>(null);
  const [transferBusy, setTransferBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Sessions / settling state
  const [autoSettleDaysInput, setAutoSettleDaysInput] = useState("7");
  const [sessionSettingsLoaded, setSessionSettingsLoaded] = useState(false);
  const [sessionSettingsBusy, setSessionSettingsBusy] = useState(false);
  const [sessionSettingsNotice, setSessionSettingsNotice] = useState<{ level: "ok" | "error"; text: string } | null>(null);
  const [sessionExportBusy, setSessionExportBusy] = useState(false);
  const [sessionExportNotice, setSessionExportNotice] = useState<{ level: "ok" | "error"; text: string } | null>(null);
  const [sessionsCopied, setSessionsCopied] = useState(false);

  const loadDaemon = async () => {
    setDaemonLoading(true);
    try {
      const raw = await tauri().core.invoke<string>("daemon_sessions");
      setDaemonList(JSON.parse(raw) as DaemonSessionList);
    } catch {
      setDaemonList(null);
    } finally {
      setDaemonLoading(false);
    }
  };

  useEffect(() => {
    void tauri()
      .core.invoke<boolean>("get_launch_at_startup")
      .then((val) => setLaunchOnBoot(Boolean(val)))
      .catch(() => setLaunchOnBoot(false));
    void loadDaemon();
  }, []);

  useEffect(() => {
    if (tab === "update" && !updateChecked) void checkForUpdates(false);
  }, [tab, updateChecked]);

  useEffect(() => {
    if (tab === "sessions" && !sessionSettingsLoaded) void loadSessionSettings();
  }, [tab, sessionSettingsLoaded]);

  useEffect(() => {
    if (tab === "paths" && !pathsLoaded) void loadPaths();
  }, [tab, pathsLoaded]);

  // Accounts are checked only when the person asks (Check all or a row's check button).

  const toggleLaunchOnBoot = async (next: boolean) => {
    setStartupBusy(true);
    setStartupError(null);
    try {
      const updated = await tauri().core.invoke<boolean>("set_launch_at_startup", { enabled: next });
      setLaunchOnBoot(Boolean(updated));
    } catch (err) {
      setStartupError(err instanceof Error ? err.message : String(err));
    } finally {
      setStartupBusy(false);
    }
  };

  const stopAllDaemon = async () => {
    setDaemonLoading(true);
    try {
      await tauri().core.invoke<string>("stop_all_daemon_sessions");
      await loadDaemon();
    } catch (err) {
      setStartupError(err instanceof Error ? err.message : String(err));
      setDaemonLoading(false);
    }
  };

  const handleRemoveAccount = async (name: string) => {
    setConfirmRemove(null);
    setAccountNotice(null);
    try {
      const res = await request<{ removed: boolean }>("removeAccount", { name });
      setChecks((prev) => {
        if (!Object.hasOwn(prev, name)) return prev;
        const next = { ...prev };
        delete next[name];
        return next;
      });
      setAccountNotice({
        level: res.removed ? "ok" : "error",
        text: res.removed ? `Removed account "${name}".` : `Account "${name}" was not found.`,
      });
    } catch (err) {
      setAccountNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleCheckAccounts = async (name?: string) => {
    setAccountNotice(null);
    if (name) {
      setCheckingOne((prev) => ({ ...prev, [name]: true }));
    } else {
      setCheckingAll(true);
    }
    try {
      const res = await request<{ results: AccountCheckResult[] }>("checkAccounts", name ? { name } : {});
      setChecks((prev) => {
        const next = { ...prev };
        for (const item of res.results) next[item.name] = item;
        return next;
      });
      if (!name) {
        const valid = res.results.filter((r) => r.status === "valid").length;
        const invalid = res.results.filter((r) => r.status === "invalid").length;
        const limited = res.results.filter((r) => r.status === "valid" && r.withinLimit === false).length;
        const errored = res.results.filter((r) => r.status === "error" || r.status === "missing").length;
        const parts = [`${valid} valid`];
        if (limited > 0) parts.push(`${limited} at limit`);
        if (invalid > 0) parts.push(`${invalid} invalid`);
        if (errored > 0) parts.push(`${errored} unavailable`);
        setAccountNotice({ level: invalid > 0 ? "error" : "ok", text: `Checked ${res.results.length}: ${parts.join(", ")}.` });
      }
    } catch (err) {
      setAccountNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      if (name) {
        setCheckingOne((prev) => ({ ...prev, [name]: false }));
      } else {
        setCheckingAll(false);
      }
    }
  };

  const handleSaveAccountKey = async (name: string, rawKey: string) => {
    const trimmed = rawKey.trim();
    if (!trimmed) return;
    setAccountNotice(null);
    setReauthBusy((prev) => ({ ...prev, [name]: true }));
    try {
      const res = await request<{ result: AccountCheckResult }>("saveAccountKey", { name, key: trimmed });
      setChecks((prev) => ({ ...prev, [name]: res.result }));
      setEditingKeyFor(null);
      setKeyDraft("");
      setAccountNotice({ level: "ok", text: `Updated sessionKey for "${name}" (${res.result.email ?? "verified"}).` });
    } catch (err) {
      setAccountNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setReauthBusy((prev) => ({ ...prev, [name]: false }));
    }
  };

  const handleBrowserReauth = async (name: string) => {
    setAccountNotice(null);
    setReauthBusy((prev) => ({ ...prev, [name]: true }));
    try {
      const key = await tauri().core.invoke<string | null>("sign_in", { url: "https://claude.ai/login" });
      if (!key) {
        setAccountNotice({ level: "error", text: "Sign-in window closed before completing sign-in." });
        return;
      }
      const res = await request<{ result: AccountCheckResult }>("saveAccountKey", { name, key });
      setChecks((prev) => ({ ...prev, [name]: res.result }));
      setEditingKeyFor(null);
      setKeyDraft("");
      setAccountNotice({ level: "ok", text: `Signed in and updated "${name}" (${res.result.email ?? "verified"}).` });
    } catch (err) {
      setAccountNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setReauthBusy((prev) => ({ ...prev, [name]: false }));
    }
  };

  // Combine explicit projects and folders discovered in saved sessions.
  const sessionCounts = new Map<string, { path: string; count: number }>();
  for (const s of sessions) {
    const key = folderKey(s.workspace);
    const prev = sessionCounts.get(key);
    sessionCounts.set(key, { path: prev?.path ?? s.workspace, count: (prev?.count ?? 0) + 1 });
  }
  const hiddenSet = new Set(hiddenProjects);
  const activeProjectRows = new Map<string, { path: string; count: number }>();
  for (const p of projects) {
    const key = folderKey(p);
    if (hiddenSet.has(key)) continue;
    activeProjectRows.set(key, { path: p, count: sessionCounts.get(key)?.count ?? 0 });
  }
  for (const [key, entry] of sessionCounts) {
    if (hiddenSet.has(key) || activeProjectRows.has(key)) continue;
    activeProjectRows.set(key, entry);
  }
  const hiddenProjectRows = hiddenProjects.map((key) => ({
    key,
    path: sessionCounts.get(key)?.path ?? key,
    count: sessionCounts.get(key)?.count ?? 0,
  }));
  const activeSessionCount = sessions.filter((s) => !s.settled).length;
  const settledSessionCount = sessions.filter((s) => s.settled).length;

  const buildExport = async (): Promise<ExportBundle> => request<ExportBundle>("exportAccounts");

  const handleDownloadExport = async () => {
    setTransferBusy(true);
    setTransferNotice(null);
    try {
      const bundle = await buildExport();
      const count = Object.keys(bundle.accounts).length;
      const blob = new Blob([JSON.stringify(bundle, null, 2) + "\n"], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "raptor-accounts.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setTransferNotice({ level: "ok", text: `Exported ${count} ${count === 1 ? "account" : "accounts"} to raptor-accounts.json.` });
    } catch (err) {
      setTransferNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTransferBusy(false);
    }
  };

  const handleCopyExport = async () => {
    setTransferBusy(true);
    setTransferNotice(null);
    try {
      const bundle = await buildExport();
      await navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
      const count = Object.keys(bundle.accounts).length;
      setTransferNotice({ level: "ok", text: `Copied ${count} ${count === 1 ? "account" : "accounts"} as JSON.` });
    } catch (err) {
      setTransferNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTransferBusy(false);
    }
  };

  const parsedPreview = (() => {
    const raw = importText.trim();
    if (!raw) return null;
    try {
      const obj = JSON.parse(raw) as unknown;
      if (obj === null || typeof obj !== "object" || Array.isArray(obj)) return { error: "JSON must be an object." };
      const record = obj as Record<string, unknown>;
      const map =
        record.accounts !== null && typeof record.accounts === "object" && !Array.isArray(record.accounts)
          ? (record.accounts as Record<string, unknown>)
          : record;
      const names = Object.keys(map).filter(
        (k) => !(map === record && ["version", "exportedAt", "activeAccount", "defaultSessionKey"].includes(k)),
      );
      const legacyKey = typeof record.defaultSessionKey === "string" && record.defaultSessionKey.trim().length > 0;
      return { count: names.length, legacyKey };
    } catch {
      return { error: "Invalid JSON." };
    }
  })();

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      setImportText(await file.text());
      setTransferNotice(null);
    } catch (err) {
      setTransferNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleImportSubmit = async () => {
    setTransferNotice(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(importText);
    } catch {
      setTransferNotice({ level: "error", text: "Paste valid JSON or choose an exported .json file." });
      return;
    }
    setTransferBusy(true);
    try {
      const res = await request<ImportResult>("importAccounts", {
        data: parsed,
        overwrite: overwriteImport,
      });
      const parts = [`${res.imported} added`, `${res.updated} updated`, `${res.skipped} skipped`];
      if (res.invalid.length > 0) parts.push(`${res.invalid.length} invalid`);
      setTransferNotice({ level: "ok", text: `Import complete: ${parts.join(", ")}.` });
      if (res.imported > 0 || res.updated > 0) setImportText("");
    } catch (err) {
      setTransferNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setTransferBusy(false);
    }
  };

  const loadSessionSettings = async () => {
    try {
      const settings = await request<SessionSettings>("getSessionSettings");
      setAutoSettleDaysInput(String(settings.autoSettleDays));
    } catch (err) {
      setSessionSettingsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSessionSettingsLoaded(true);
    }
  };

  const saveAutoSettle = async () => {
    const raw = autoSettleDaysInput.trim();
    const days = Number(raw);
    if (raw === "" || !Number.isFinite(days) || !Number.isInteger(days) || days < 0 || days > 3650) {
      setSessionSettingsNotice({ level: "error", text: "Enter a whole number of days from 0 to 3650 (0 turns auto-settling off)." });
      return;
    }
    setSessionSettingsBusy(true);
    setSessionSettingsNotice(null);
    try {
      const res = await request<{ settings: SessionSettings }>("saveSessionSettings", { autoSettleDays: days });
      setAutoSettleDaysInput(String(res.settings.autoSettleDays));
      setSessionSettingsNotice({
        level: "ok",
        text:
          res.settings.autoSettleDays === 0
            ? "Auto-settling is off."
            : `Sessions with no activity for ${res.settings.autoSettleDays} ${res.settings.autoSettleDays === 1 ? "day" : "days"} will settle automatically.`,
      });
    } catch (err) {
      setSessionSettingsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSessionSettingsBusy(false);
    }
  };

  const buildSessionsExport = async (): Promise<SessionExportBundle> => request<SessionExportBundle>("exportSessions");

  const handleDownloadSessionsExport = async () => {
    setSessionExportBusy(true);
    setSessionExportNotice(null);
    try {
      const bundle = await buildSessionsExport();
      const count = Array.isArray(bundle.sessions) ? bundle.sessions.length : 0;
      const blob = new Blob([JSON.stringify(bundle, null, 2) + "\n"], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "raptor-sessions.json";
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      setSessionExportNotice({ level: "ok", text: `Exported ${count} ${count === 1 ? "session" : "sessions"} to raptor-sessions.json.` });
    } catch (err) {
      setSessionExportNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSessionExportBusy(false);
    }
  };

  const handleCopySessionsExport = async () => {
    setSessionExportBusy(true);
    setSessionExportNotice(null);
    try {
      const bundle = await buildSessionsExport();
      await navigator.clipboard.writeText(JSON.stringify(bundle, null, 2));
      setSessionsCopied(true);
      setTimeout(() => setSessionsCopied(false), 1800);
      const count = Array.isArray(bundle.sessions) ? bundle.sessions.length : 0;
      setSessionExportNotice({ level: "ok", text: `Copied ${count} ${count === 1 ? "session" : "sessions"} as JSON.` });
    } catch (err) {
      setSessionExportNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSessionExportBusy(false);
    }
  };

  const checkForUpdates = async (force = true): Promise<UpdateCheckResult | null> => {
    if (!force && updateChecked) return updateInfo;
    setUpdateChecking(true);
    setUpdateNotice(null);
    try {
      const raw = await tauri().core.invoke<string>("update_check");
      const info = JSON.parse(raw) as UpdateCheckResult;
      setUpdateInfo(info);
      setUpdateSource(info.source ?? "");
      setUpdateChecked(true);
      return info;
    } catch (err) {
      setUpdateChecked(true);
      setUpdateNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
      return null;
    } finally {
      setUpdateChecking(false);
    }
  };

  const saveUpdateSource = async () => {
    setUpdateSourceBusy(true);
    setUpdateNotice(null);
    try {
      await tauri().core.invoke<string>("update_set_source", { url: updateSource.trim() });
      const info = await checkForUpdates(true);
      if (info !== null && info.error === undefined) {
        setUpdateNotice({ level: "ok", text: "Update source saved." });
      }
    } catch (err) {
      setUpdateNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setUpdateSourceBusy(false);
    }
  };

  const installUpdate = async () => {
    if (updateInfo === null || !updateInfo.updateAvailable) return;
    setUpdateInstalling(true);
    setUpdateNotice({ level: "info", text: "Downloading and installing update." });
    try {
      const raw = await tauri().core.invoke<string>("update_install");
      const result = JSON.parse(raw) as UpdateInstallResult;
      setUpdateNotice({ level: "ok", text: `Installed raptor ${result.version}. Restarting.` });
      setTimeout(() => {
        void tauri().core.invoke("restart_app", { relaunch: !result.desktopScheduled }).catch(() => {});
      }, 350);
    } catch (err) {
      setUpdateInstalling(false);
      setUpdateNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const applyPathStatus = (status: PathSettings): void => {
    setPathsInfo(status);
    setDataPathInput(status.home);
    setCliPathInput(status.savedCliPath ?? "");
    setNodePathInput(status.savedNodePath ?? "");
  };

  async function loadPaths(): Promise<void> {
    setPathsLoading(true);
    setPathsNotice(null);
    try {
      const raw = await tauri().core.invoke<string>("paths_status");
      applyPathStatus(JSON.parse(raw) as PathSettings);
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPathsLoaded(true);
      setPathsLoading(false);
    }
  }

  const describeDataChange = (data: DataHomeChange | undefined): string => {
    if (data === undefined) return "Data folder updated.";
    if (data.home === data.previousHome) return `Data folder is already ${data.home}.`;
    const moved = data.migrated
      ? ` Copied ${data.copiedFiles} ${data.copiedFiles === 1 ? "file" : "files"}.`
      : data.destinationHadData
        ? " The destination already had data, so its files were kept and nothing was overwritten."
        : " The previous folder had no files to copy.";
    return `Data folder changed to ${data.home}.${moved} Restart running sessions and the background daemon to use it.`;
  };

  const saveDataPath = async (): Promise<void> => {
    const target = dataPathInput.trim();
    if (!target) {
      setPathsNotice({ level: "error", text: "Enter a data folder path." });
      return;
    }
    setPathsBusy("data");
    setPathsNotice(null);
    try {
      const raw = await tauri().core.invoke<string>("paths_set_data", { path: target });
      const result = JSON.parse(raw) as PathsMutationResult;
      applyPathStatus(result.status);
      setPathsNotice({ level: "ok", text: describeDataChange(result.changed.data) });
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPathsBusy(null);
    }
  };

  const resetDataPath = async (): Promise<void> => {
    setPathsBusy("data");
    setPathsNotice(null);
    try {
      const raw = await tauri().core.invoke<string>("paths_reset_data");
      const result = JSON.parse(raw) as PathsMutationResult;
      applyPathStatus(result.status);
      setPathsNotice({ level: "ok", text: describeDataChange(result.changed.data) });
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPathsBusy(null);
    }
  };

  const pickDataFolder = async (): Promise<void> => {
    try {
      const dir = await tauri().dialog.open({
        directory: true,
        multiple: false,
        title: "Choose raptor data folder",
        ...(pathsInfo?.home ? { defaultPath: pathsInfo.home } : {}),
      });
      if (typeof dir === "string" && dir) {
        setDataPathInput(dir);
        setPathsNotice(null);
      }
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const saveExecutablePath = async (kind: "cli" | "node"): Promise<void> => {
    const target = (kind === "cli" ? cliPathInput : nodePathInput).trim();
    if (!target) {
      setPathsNotice({ level: "error", text: kind === "cli" ? "Enter a CLI path." : "Enter a Node executable path." });
      return;
    }
    setPathsBusy(kind);
    setPathsNotice(null);
    try {
      const raw = await tauri().core.invoke<string>(
        kind === "cli" ? "paths_set_cli" : "paths_set_node",
        { path: target },
      );
      applyPathStatus(JSON.parse(raw) as PathSettings);
      setPathsNotice({
        level: "ok",
        text: kind === "cli" ? "CLI path saved. New sessions will use it." : "Node path saved. New sessions will use it.",
      });
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPathsBusy(null);
    }
  };

  const resetExecutablePath = async (kind: "cli" | "node"): Promise<void> => {
    setPathsBusy(kind);
    setPathsNotice(null);
    try {
      const raw = await tauri().core.invoke<string>(
        kind === "cli" ? "paths_reset_cli" : "paths_reset_node",
      );
      applyPathStatus(JSON.parse(raw) as PathSettings);
      setPathsNotice({
        level: "ok",
        text: kind === "cli" ? "CLI path reset; using the bundled or development CLI." : "Node path reset; using node from PATH.",
      });
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    } finally {
      setPathsBusy(null);
    }
  };

  const pickExecutable = async (kind: "cli" | "node"): Promise<void> => {
    try {
      const current = kind === "cli" ? pathsInfo?.activeCliPath : pathsInfo?.activeNodePath;
      const picked = await tauri().dialog.open({
        directory: false,
        multiple: false,
        title: kind === "cli" ? "Choose raptor CLI script or executable" : "Choose Node executable",
        ...(current && current !== "node" ? { defaultPath: current } : {}),
        filters:
          kind === "cli"
            ? [{ name: "CLI script or executable", extensions: ["js", "mjs", "cjs", "exe", "cmd", "bat", "ps1"] }]
            : [{ name: "Node executable", extensions: ["exe", "cmd", "bat"] }],
      });
      if (typeof picked === "string" && picked) {
        if (kind === "cli") setCliPathInput(picked);
        else setNodePathInput(picked);
        setPathsNotice(null);
      }
    } catch (err) {
      setPathsNotice({ level: "error", text: err instanceof Error ? err.message : String(err) });
    }
  };

  const pathsBusyAny = pathsLoading || pathsBusy !== null;
  const sourceLabel = (source: string): string =>
    source === "custom"
      ? "custom"
      : source === "env"
        ? "environment variable"
        : source === "hermetic"
          ? "test sandbox"
          : source === "saved"
            ? "saved"
            : source === "bundled"
              ? "bundled"
              : source === "dev"
                ? "development build"
                : source === "path"
                  ? "PATH"
                  : "default";

  const daemonSessions = daemonList?.sessions ?? [];

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 py-5">
      <div className="bg-muted/50 flex gap-1 rounded-lg border p-1">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() => setTab(item.id)}
            className={cn(
              "flex flex-1 items-center justify-center gap-1.5 rounded-md px-2.5 py-2 text-xs font-medium transition-colors",
              tab === item.id ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {item.icon}
            <span className="truncate">{item.label}</span>
          </button>
        ))}
      </div>

      {tab === "startup" && (
        <div className="flex flex-col gap-3">
          <ToggleRow
            label="Launch raptor at startup"
            description="Start raptor automatically when you sign in to Windows."
            checked={launchOnBoot}
            disabled={startupBusy}
            onChange={(next) => void toggleLaunchOnBoot(next)}
          />
          <ToggleRow
            label="Start minimized to tray"
            description="Hide the window to the system tray when raptor opens."
            checked={startMinimized}
            onChange={setStartMinimized}
          />
          <ToggleRow
            label="Reopen last project"
            description="Remember the last folder you opened across restarts."
            checked={reopenLast}
            onChange={setReopenLast}
          />
          {startupError && <p className="text-destructive text-xs">{startupError}</p>}

          <div className="bg-card mt-1 flex flex-col gap-2.5 rounded-lg border p-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-medium">Background daemon sessions</div>
                <div className="text-muted-foreground text-xs">
                  {daemonList === null
                    ? "Status unavailable"
                    : daemonSessions.length === 0
                      ? daemonList.daemon
                        ? "Daemon running · 0 active sessions"
                        : "No background daemon running"
                      : `${daemonSessions.length} active background ${daemonSessions.length === 1 ? "session" : "sessions"}`}
                </div>
              </div>
              <div className="flex items-center gap-1.5">
                <Button variant="ghost" size="icon" className="size-7" title="Refresh status" disabled={daemonLoading} onClick={() => void loadDaemon()}>
                  <RefreshCw className={cn("size-3.5", daemonLoading && "animate-spin")} />
                </Button>
                <Button variant="outline" size="sm" disabled={daemonLoading || daemonSessions.length === 0} onClick={() => void stopAllDaemon()}>
                  <Square className="size-3 fill-current" />
                  Stop all
                </Button>
              </div>
            </div>
            {daemonSessions.length > 0 && (
              <div className="flex flex-col gap-1.5 border-t pt-2.5">
                {daemonSessions.map((s) => (
                  <div key={s.id} className="flex items-center justify-between gap-2 text-xs">
                    <span className="truncate">{s.title || folderName(s.cwd)}</span>
                    <Badge variant="secondary" className="shrink-0 text-[10px]">
                      {s.busy ? "busy" : s.pending === "question" || s.pending === "pick" ? "waiting" : "idle"}
                    </Badge>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "sessions" && (
        <div className="flex flex-col gap-4">
          <div className="bg-card flex flex-col gap-3 rounded-lg border p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="text-sm font-medium">Settling threads</div>
                <div className="text-muted-foreground text-xs">
                  Settle a thread from the sidebar to tuck it into the Settled section. Threads can also settle automatically after a period of inactivity.
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Badge variant="secondary" className="text-[10px]">{activeSessionCount} active</Badge>
                <Badge variant="secondary" className="text-[10px]">{settledSessionCount} settled</Badge>
              </div>
            </div>
            <div className="flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 text-xs">
                <span className="text-muted-foreground">Auto-settle after inactivity (days)</span>
                <input
                  type="number"
                  min={0}
                  max={3650}
                  step={1}
                  value={autoSettleDaysInput}
                  disabled={!sessionSettingsLoaded || sessionSettingsBusy}
                  onChange={(e) => {
                    setAutoSettleDaysInput(e.target.value);
                    setSessionSettingsNotice(null);
                  }}
                  aria-label="Auto-settle after days of inactivity"
                  className="bg-background border-input focus-visible:border-ring focus-visible:ring-ring/50 w-28 rounded-md border px-2.5 py-1.5 text-xs outline-none focus-visible:ring-2 disabled:opacity-60"
                />
              </label>
              <Button size="sm" disabled={!sessionSettingsLoaded || sessionSettingsBusy} onClick={() => void saveAutoSettle()}>
                {sessionSettingsBusy ? "Saving." : "Save"}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!sessionSettingsLoaded || sessionSettingsBusy}
                onClick={() => {
                  setAutoSettleDaysInput("7");
                  setSessionSettingsNotice(null);
                }}
              >
                Default (7 days)
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!sessionSettingsLoaded || sessionSettingsBusy}
                onClick={() => {
                  setAutoSettleDaysInput("0");
                  setSessionSettingsNotice(null);
                }}
              >
                Off (0)
              </Button>
            </div>
            <p className="text-muted-foreground text-[11px]">
              The default is 7 days. Set 0 to turn auto-settling off. Use the archive button on a thread in the sidebar to settle it manually. Opening a
              settled thread to continue it unsettles it automatically.
            </p>
            {sessionSettingsNotice && (
              <p className={cn("text-xs", sessionSettingsNotice.level === "error" ? "text-destructive" : "text-muted-foreground")}>
                {sessionSettingsNotice.text}
              </p>
            )}
          </div>
        </div>
      )}

      {tab === "accounts" && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" onClick={() => setAdding("login")}>
                <LogIn className="size-3.5" />
                Sign in with browser
              </Button>
              <Button variant="outline" size="sm" onClick={() => setAdding("add")}>
                <KeyRound className="size-3.5" />
                Add with sessionKey
              </Button>
            </div>
            <Button variant="outline" size="sm" disabled={checkingAll || accounts.length === 0} onClick={() => void handleCheckAccounts()}>
              <ShieldCheck className={cn("size-3.5", checkingAll && "animate-pulse")} />
              {checkingAll ? "Checking…" : "Check all"}
            </Button>
          </div>

          {activeAccount === "" && (
            <p className="text-muted-foreground text-xs">
              This session is using credentials from the environment or an unsaved sign-in. Add a named account to keep it.
            </p>
          )}

          {accountNotice && (
            <p className={cn("text-xs", accountNotice.level === "error" ? "text-destructive" : "text-muted-foreground")}>
              {accountNotice.text}
            </p>
          )}

          <div className="flex flex-col gap-2">
            {accounts.length === 0 && <p className="text-muted-foreground text-xs">No accounts loaded yet.</p>}
            {accounts.map((name) => {
              const isCurrent = name === activeAccount;
              const confirming = confirmRemove === name;
              const check = checks[name];
              const checking = checkingAll || Boolean(checkingOne[name]);
              const updating = Boolean(reauthBusy[name]);
              const needsAuth = check?.status === "invalid" || check?.status === "missing";
              const isEditingKey = editingKeyFor === name;
              const usageWindows = (check?.status === "valid" ? (check.windows ?? []) : []).filter(
                (w): w is AccountCheckWindow & { utilizationPercent: number } => typeof w.utilizationPercent === "number",
              );
              const fallbackPercent =
                usageWindows.length === 0 && check?.status === "valid" && typeof check.usagePercent === "number"
                  ? Math.min(100, Math.max(0, Math.round(check.usagePercent)))
                  : null;
              const detail = (() => {
                if (!check) return null;
                if (check.status === "valid") {
                  const parts = [check.email, check.plan].filter(Boolean);
                  if (check.withinLimit === false && usageWindows.length === 0) {
                    const reset = check.resetsAt
                      ? new Date(check.resetsAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
                      : null;
                    parts.push(reset ? `limit reached (resets ${reset})` : "limit reached");
                  }
                  return parts.join(" · ");
                }
                return check.error ?? "Check failed.";
              })();
              return (
                <div key={name} className="bg-card flex flex-col gap-2.5 rounded-lg border px-4 py-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate text-sm font-medium">{name}</span>
                        {isCurrent && <Badge variant="secondary" className="text-[10px]">active</Badge>}
                        {check?.status === "valid" && check.withinLimit === false && (
                          <Badge variant="outline" className="border-amber-500/40 text-[10px] text-amber-500">limited</Badge>
                        )}
                        {check?.status === "valid" && check.withinLimit !== false && (
                          <Badge variant="outline" className="border-add/40 text-add text-[10px]">valid</Badge>
                        )}
                        {check?.status === "invalid" && (
                          <Badge variant="destructive" className="text-[10px]">invalid</Badge>
                        )}
                        {(check?.status === "missing" || check?.status === "error") && (
                          <Badge variant="outline" className="text-muted-foreground text-[10px]">{check.status}</Badge>
                        )}
                      </div>
                      {detail && (
                        <div className={cn("mt-0.5 truncate text-[11px]", check?.status === "invalid" ? "text-destructive" : "text-muted-foreground")} title={detail}>
                          {detail}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {confirming ? (
                        <>
                          <Button variant="ghost" size="sm" onClick={() => setConfirmRemove(null)}>Cancel</Button>
                          <Button variant="destructive" size="sm" onClick={() => void handleRemoveAccount(name)}>Remove</Button>
                        </>
                      ) : (
                        <>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="size-7"
                            title={"Check " + name}
                            disabled={checking || updating}
                            onClick={() => void handleCheckAccounts(name)}
                          >
                            <RefreshCw className={cn("size-3.5", checking && "animate-spin")} />
                          </Button>
                          {!isCurrent && check?.status !== "invalid" && (
                            <Button variant="outline" size="sm" disabled={updating} onClick={() => command("/account use " + name)}>
                              Use
                            </Button>
                          )}
                          <Button
                            variant="ghost"
                            size="icon"
                            className="text-muted-foreground hover:text-destructive size-7"
                            title={"Remove " + name}
                            disabled={updating}
                            onClick={() => setConfirmRemove(name)}
                          >
                            <Trash2 className="size-3.5" />
                          </Button>
                        </>
                      )}
                    </div>
                  </div>

                  {check?.status === "valid" && (usageWindows.length > 0 || fallbackPercent !== null) && (
                    <div className="grid gap-2 border-t pt-2 sm:grid-cols-2">
                      {usageWindows.map((w) => {
                        const reset = w.resetsAtMs !== null && w.resetsAtMs <= Date.now();
                        const pct = reset ? 0 : Math.min(100, Math.max(0, Math.round(w.utilizationPercent)));
                        return (
                          <div key={w.key} className="flex flex-col gap-1 text-[11px]">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-muted-foreground truncate">{w.label}</span>
                              <span className="font-medium">{pct}%</span>
                            </div>
                            <div className="bg-muted h-1.5 overflow-hidden rounded-full">
                              <div
                                className={cn("h-full rounded-full", pct >= 90 ? "bg-destructive" : "bg-brand")}
                                style={{ width: pct + "%" }}
                              />
                            </div>
                            {!reset && w.resetsAtMs !== null && (
                              <span className="text-muted-foreground text-[10px]">{formatWindowReset(w.resetsAtMs)}</span>
                            )}
                          </div>
                        );
                      })}
                      {fallbackPercent !== null && (
                        <div className="flex flex-col gap-1 text-[11px]">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-muted-foreground truncate">5-hour limit</span>
                            <span className="font-medium">{fallbackPercent}%</span>
                          </div>
                          <div className="bg-muted h-1.5 overflow-hidden rounded-full">
                            <div
                              className={cn("h-full rounded-full", fallbackPercent >= 90 ? "bg-destructive" : "bg-brand")}
                              style={{ width: fallbackPercent + "%" }}
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {needsAuth && (
                    <div className="flex flex-col gap-2 border-t pt-2">
                      <div className="flex flex-wrap gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={updating}
                          onClick={() => void handleBrowserReauth(name)}
                        >
                          <LogIn className="size-3.5" />
                          {updating ? "Signing in…" : "Sign in with browser"}
                        </Button>
                        <Button
                          variant={isEditingKey ? "secondary" : "outline"}
                          size="sm"
                          disabled={updating}
                          onClick={() => {
                            if (isEditingKey) {
                              setEditingKeyFor(null);
                              setKeyDraft("");
                            } else {
                              setEditingKeyFor(name);
                              setKeyDraft("");
                            }
                          }}
                        >
                          <KeyRound className="size-3.5" />
                          {isEditingKey ? "Cancel" : "Paste sessionKey"}
                        </Button>
                      </div>
                      {isEditingKey && (
                        <div className="flex items-center gap-2">
                          <input
                            type="password"
                            autoFocus
                            value={keyDraft}
                            onChange={(e) => setKeyDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && keyDraft.trim()) void handleSaveAccountKey(name, keyDraft);
                              if (e.key === "Escape") {
                                e.preventDefault();
                                e.stopPropagation();
                                setEditingKeyFor(null);
                                setKeyDraft("");
                              }
                            }}
                            placeholder="sk-ant-sid01-..."
                            className="bg-background border-input focus-visible:border-ring focus-visible:ring-ring/50 min-w-0 flex-1 rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:ring-2"
                          />
                          <Button
                            size="sm"
                            disabled={updating || !keyDraft.trim()}
                            onClick={() => void handleSaveAccountKey(name, keyDraft)}
                          >
                            {updating ? "Saving…" : "Save"}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {tab === "projects" && (
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground text-xs">Active projects in sidebar</span>
            <Button variant="outline" size="sm" onClick={addProject}>
              <FolderPlus className="size-3.5" />
              Add project
            </Button>
          </div>

          <div className="flex flex-col gap-2">
            {activeProjectRows.size === 0 && (
              <p className="text-muted-foreground text-xs">No projects yet. Add a folder to get started.</p>
            )}
            {[...activeProjectRows].map(([key, row]) => (
              <div key={key} className="bg-card flex items-center justify-between gap-2 rounded-lg border px-4 py-2.5">
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{folderName(row.path)}</div>
                  <div className="text-muted-foreground truncate text-[11px]" title={row.path}>
                    {row.path} · {row.count} {row.count === 1 ? "session" : "sessions"}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button variant="outline" size="sm" onClick={() => { onClose(); newSession(row.path); }}>
                    Open
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="text-muted-foreground hover:text-destructive size-7"
                    title="Hide project from sidebar"
                    onClick={() => hideProject(row.path)}
                  >
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>

          {hiddenProjectRows.length > 0 && (
            <div className="flex flex-col gap-2 border-t pt-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-muted-foreground text-xs">Hidden projects ({hiddenProjectRows.length})</span>
                <Button variant="ghost" size="sm" onClick={restoreAllProjects}>
                  <RotateCcw className="size-3" />
                  Restore all
                </Button>
              </div>
              {hiddenProjectRows.map((row) => (
                <div key={row.key} className="bg-card/60 flex items-center justify-between gap-2 rounded-lg border px-4 py-2.5">
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{folderName(row.path)}</div>
                    <div className="text-muted-foreground truncate text-[11px]" title={row.path}>{row.path}</div>
                  </div>
                  <Button variant="outline" size="sm" onClick={() => restoreProject(row.key)}>
                    Restore
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === "paths" && (
        <div className="flex flex-col gap-3">
          {pathsInfo === null ? (
            <div className="bg-card text-muted-foreground flex items-center justify-between gap-3 rounded-lg border px-4 py-3 text-xs">
              <span>{pathsLoading ? "Loading path settings." : "Path settings are unavailable."}</span>
              {!pathsLoading && (
                <Button variant="outline" size="sm" onClick={() => void loadPaths()}>
                  <RefreshCw className="size-3.5" />
                  Retry
                </Button>
              )}
            </div>
          ) : (
            <>
              <div className="bg-card flex flex-col gap-3 rounded-lg border p-4">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-2 text-sm font-medium">
                      Data folder
                      <Badge variant="secondary" className="text-[10px]">
                        {sourceLabel(pathsInfo.source)}
                      </Badge>
                    </div>
                    <div className="text-muted-foreground text-xs">
                      Accounts, sessions, history and cached config live here. Changing it copies existing files when the new folder is empty and never overwrites files already in the destination.
                    </div>
                  </div>
                  <Button variant="outline" size="sm" disabled={pathsBusyAny} onClick={() => void loadPaths()}>
                    <RefreshCw className={cn("size-3.5", pathsLoading && "animate-spin")} />
                    Refresh
                  </Button>
                </div>
                <div className="bg-muted/40 min-w-0 rounded-md border px-2.5 py-2 font-mono text-[11px] break-all">
                  {pathsInfo.home}
                </div>
                {pathsInfo.overrides.home !== null && (
                  <p className="text-muted-foreground text-[11px]">
                    <code>RAPTOR_HOME</code> is set to <span className="font-mono">{pathsInfo.overrides.home}</span>, so the saved
                    data folder is not used until it is unset.
                  </p>
                )}
                {pathsInfo.source === "hermetic" && (
                  <p className="text-muted-foreground text-[11px]">
                    Test mode is active (<code>RAPTOR_TEST</code> or <code>NODE_ENV=test</code>), so a temporary data folder is
                    used and saved folder changes are disabled.
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <input
                    value={dataPathInput}
                    onChange={(e) => {
                      setDataPathInput(e.target.value);
                      setPathsNotice(null);
                    }}
                    placeholder="Custom data folder"
                    aria-label="Data folder path"
                    className="bg-background border-input focus-visible:border-ring focus-visible:ring-ring/50 min-w-48 flex-1 rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:ring-2"
                  />
                  <Button variant="outline" size="sm" disabled={pathsBusyAny} onClick={() => void pickDataFolder()}>
                    <FolderOpen className="size-3.5" />
                    Browse
                  </Button>
                  <Button size="sm" disabled={pathsBusyAny} onClick={() => void saveDataPath()}>
                    {pathsBusy === "data" ? "Saving." : "Save folder"}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={pathsBusyAny || pathsInfo.source !== "custom"}
                    onClick={() => void resetDataPath()}
                  >
                    <RotateCcw className="size-3.5" />
                    Reset
                  </Button>
                </div>
                <div className="text-muted-foreground flex flex-col gap-1 text-[11px]">
                  <span>
                    Default: <span className="font-mono break-all">{pathsInfo.defaultHome}</span>
                  </span>
                  <span>
                    Bootstrap file: <span className="font-mono break-all">{pathsInfo.locationFile}</span>
                  </span>
                  <span>Restart running sessions and the background daemon after moving the data folder.</span>
                </div>
              </div>

              <div className="bg-card flex flex-col gap-3 rounded-lg border p-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    CLI executable
                    <Badge variant="secondary" className="text-[10px]">
                      {sourceLabel(pathsInfo.activeCliSource)}
                    </Badge>
                    <Badge variant="outline" className="text-[10px]">
                      {pathsInfo.activeCliKind === "js" ? "JavaScript (uses Node)" : "native executable"}
                    </Badge>
                  </div>
                  <div className="text-muted-foreground text-xs">
                    The desktop app runs this CLI for sessions and background helpers. The bundled native executable runs directly and does not need Node.js; a JavaScript CLI runs through the Node executable below.
                  </div>
                </div>
                <div className="bg-muted/40 min-w-0 rounded-md border px-2.5 py-2 font-mono text-[11px] break-all">
                  {pathsInfo.activeCliPath}
                </div>
                {pathsInfo.overrides.cli !== null && (
                  <p className="text-muted-foreground text-[11px]">
                    <code>RAPTOR_CLI</code> is set to <span className="font-mono">{pathsInfo.overrides.cli}</span>, so the saved CLI
                    path is not used until it is unset.
                  </p>
                )}
                {pathsInfo.cliError && (
                  <p className="text-muted-foreground text-[11px]">CLI status fallback: {pathsInfo.cliError}</p>
                )}
                <div className="flex flex-wrap gap-2">
                  <input
                    value={cliPathInput}
                    onChange={(e) => {
                      setCliPathInput(e.target.value);
                      setPathsNotice(null);
                    }}
                    placeholder="Bundled CLI or path to raptor-cli.js / raptor.exe"
                    aria-label="CLI script or executable path"
                    className="bg-background border-input focus-visible:border-ring focus-visible:ring-ring/50 min-w-48 flex-1 rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:ring-2"
                  />
                  <Button variant="outline" size="sm" disabled={pathsBusyAny} onClick={() => void pickExecutable("cli")}>
                    <FolderOpen className="size-3.5" />
                    Browse
                  </Button>
                  <Button
                    size="sm"
                    disabled={pathsBusyAny || cliPathInput.trim().length === 0}
                    onClick={() => void saveExecutablePath("cli")}
                  >
                    {pathsBusy === "cli" ? "Saving." : "Save CLI path"}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={pathsBusyAny || pathsInfo.savedCliPath === null}
                    onClick={() => void resetExecutablePath("cli")}
                  >
                    <RotateCcw className="size-3.5" />
                    Reset
                  </Button>
                </div>
                <div className="text-muted-foreground text-[11px]">
                  {pathsInfo.bundledCliPath ? (
                    <>
                      Bundled CLI: <span className="font-mono break-all">{pathsInfo.bundledCliPath}</span>
                    </>
                  ) : (
                    "No bundled CLI found; the development build is used."
                  )}
                </div>
              </div>

              <div className="bg-card flex flex-col gap-3 rounded-lg border p-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                    Node executable
                    <Badge variant="secondary" className="text-[10px]">
                      {sourceLabel(pathsInfo.nodeSource)}
                    </Badge>
                  </div>
                  <div className="text-muted-foreground text-xs">
                    Node.js is optional: it is only needed when the active CLI is a JavaScript file. The bundled native CLI executable does not use it. Choose a custom <code>node.exe</code> if Node is not on PATH or you want a specific version.
                  </div>
                </div>
                <div className="bg-muted/40 min-w-0 rounded-md border px-2.5 py-2 font-mono text-[11px] break-all">
                  {pathsInfo.activeNodePath}
                </div>
                {pathsInfo.overrides.node !== null && (
                  <p className="text-muted-foreground text-[11px]">
                    <code>RAPTOR_NODE</code> is set to <span className="font-mono">{pathsInfo.overrides.node}</span>, so the saved Node
                    path is not used until it is unset.
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <input
                    value={nodePathInput}
                    onChange={(e) => {
                      setNodePathInput(e.target.value);
                      setPathsNotice(null);
                    }}
                    placeholder="Path to node.exe (default: node from PATH)"
                    aria-label="Node executable path"
                    className="bg-background border-input focus-visible:border-ring focus-visible:ring-ring/50 min-w-48 flex-1 rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:ring-2"
                  />
                  <Button variant="outline" size="sm" disabled={pathsBusyAny} onClick={() => void pickExecutable("node")}>
                    <FolderOpen className="size-3.5" />
                    Browse
                  </Button>
                  <Button
                    size="sm"
                    disabled={pathsBusyAny || nodePathInput.trim().length === 0}
                    onClick={() => void saveExecutablePath("node")}
                  >
                    {pathsBusy === "node" ? "Saving." : "Save Node path"}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={pathsBusyAny || pathsInfo.savedNodePath === null}
                    onClick={() => void resetExecutablePath("node")}
                  >
                    <RotateCcw className="size-3.5" />
                    Reset
                  </Button>
                </div>
              </div>

              <div className="bg-card flex flex-col gap-1.5 rounded-lg border p-4 text-[11px]">
                <div className="text-sm font-medium">Installation</div>
                <div className="text-muted-foreground">
                  App executable: <span className="font-mono break-all">{pathsInfo.appExe ?? "(unknown)"}</span>
                </div>
                <div className="text-muted-foreground">
                  App folder: <span className="font-mono break-all">{pathsInfo.appDir ?? "(unknown)"}</span>
                </div>
                <div className="text-muted-foreground">
                  Config file: <span className="font-mono break-all">{pathsInfo.configFile}</span>
                </div>
                <div className="text-muted-foreground">
                  History file: <span className="font-mono break-all">{pathsInfo.historyFile}</span>
                </div>
                <p className="text-muted-foreground mt-1">
                  The MSI and NSIS installers let you choose where the app is installed. App files and your data folder are kept
                  separate, so updating or reinstalling the app does not move your accounts or sessions.
                </p>
              </div>
            </>
          )}
          {pathsNotice && (
            <p className={cn("text-xs", pathsNotice.level === "error" ? "text-destructive" : "text-muted-foreground")}>
              {pathsNotice.text}
            </p>
          )}
        </div>
      )}

      {tab === "transfer" && (
        <div className="flex flex-col gap-4">
          <div className="bg-card flex flex-col gap-3 rounded-lg border p-4">
            <div>
              <div className="text-sm font-medium">Export accounts</div>
              <div className="text-muted-foreground text-xs">
                Save your accounts to a JSON file to back them up or move them to another device. Keep it private - it contains session keys.
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={transferBusy} onClick={() => void handleDownloadExport()}>
                <Download className="size-3.5" />
                Download JSON
              </Button>
              <Button variant="outline" size="sm" disabled={transferBusy} onClick={() => void handleCopyExport()}>
                {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                {copied ? "Copied" : "Copy JSON"}
              </Button>
            </div>
          </div>

          <div className="bg-card flex flex-col gap-3 rounded-lg border p-4">
            <div>
              <div className="text-sm font-medium">Export sessions data</div>
              <div className="text-muted-foreground text-xs">
                Save every saved session from all workspaces, including transcripts, titles, timestamps and settling state, to a JSON file. It never
                includes account session keys.
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" disabled={sessionExportBusy} onClick={() => void handleDownloadSessionsExport()}>
                <Download className="size-3.5" />
                {sessionExportBusy ? "Exporting." : "Download JSON"}
              </Button>
              <Button variant="outline" size="sm" disabled={sessionExportBusy} onClick={() => void handleCopySessionsExport()}>
                {sessionsCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                {sessionsCopied ? "Copied" : "Copy JSON"}
              </Button>
            </div>
            {sessionExportNotice && (
              <p className={cn("text-xs", sessionExportNotice.level === "error" ? "text-destructive" : "text-muted-foreground")}>
                {sessionExportNotice.text}
              </p>
            )}
          </div>

          <div className="bg-card flex flex-col gap-3 rounded-lg border p-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <div className="text-sm font-medium">Import accounts</div>
                <div className="text-muted-foreground text-xs">Load an exported JSON file or paste its contents below.</div>
              </div>
              <input ref={fileInputRef} type="file" accept=".json,application/json" className="hidden" onChange={(e) => void handleImportFile(e)} />
              <Button variant="outline" size="sm" onClick={() => fileInputRef.current?.click()}>
                <Upload className="size-3.5" />
                Choose file
              </Button>
            </div>
            <textarea
              value={importText}
              onChange={(e) => { setImportText(e.target.value); setTransferNotice(null); }}
              placeholder={'{\n  "version": 1,\n  "accounts": {\n    "work": "sk-ant-sid01-..."\n  }\n}'}
              rows={7}
              className="bg-background border-input focus-visible:border-ring focus-visible:ring-ring/50 w-full rounded-md border px-3 py-2 font-mono text-xs outline-none focus-visible:ring-2"
            />
            <div className="flex flex-wrap gap-4 text-xs">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={overwriteImport}
                  onChange={(e) => setOverwriteImport(e.target.checked)}
                  className="accent-brand size-3.5"
                />
                Overwrite existing accounts
              </label>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className={cn("text-xs", parsedPreview && "error" in parsedPreview ? "text-destructive" : "text-muted-foreground")}>
                {parsedPreview === null
                  ? ""
                  : "error" in parsedPreview
                    ? parsedPreview.error
                    : `${parsedPreview.count} named ${parsedPreview.count === 1 ? "account" : "accounts"}${parsedPreview.legacyKey ? " + 1 legacy sessionKey" : ""} detected`}
              </span>
              <Button
                size="sm"
                disabled={transferBusy || !importText.trim() || Boolean(parsedPreview && "error" in parsedPreview)}
                onClick={() => void handleImportSubmit()}
              >
                Import accounts
              </Button>
            </div>
          </div>

          {transferNotice && (
            <p className={cn("text-xs", transferNotice.level === "error" ? "text-destructive" : "text-muted-foreground")}>
              {transferNotice.text}
            </p>
          )}
        </div>
      )}

      {tab === "update" && (
        <div className="flex flex-col gap-3">
          <div className="bg-card flex flex-col gap-3 rounded-lg border p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <div className="text-sm font-medium">
                  raptor {updateInfo?.currentVersion ?? "checking"}
                </div>
                <div className="text-muted-foreground text-xs">
                  {updateChecking
                    ? "Checking for updates."
                    : updateInfo === null
                      ? "Not checked yet."
                      : updateInfo.error !== undefined
                        ? "Could not check for updates."
                        : !updateInfo.configured
                          ? "Set an update source below to check for updates."
                          : updateInfo.updateAvailable
                            ? `Version ${updateInfo.latestVersion} is available.`
                            : "raptor is up to date."}
                </div>
                {updateInfo?.publishedAt && updateInfo.updateAvailable && (
                  <div className="text-muted-foreground mt-0.5 text-[11px]">
                    Published {new Date(updateInfo.publishedAt).toLocaleString()}
                  </div>
                )}
                {updateInfo?.updateAvailable && updateInfo.installers && updateInfo.installers.length > 0 && (
                  <div className="text-muted-foreground mt-0.5 text-[11px]">
                    Installers in this release: {updateInfo.installers.map((name) => name.toUpperCase()).join(", ")}
                  </div>
                )}
              </div>
              <Button
                variant="outline"
                size="sm"
                disabled={updateChecking || updateInstalling || updateSourceBusy}
                onClick={() => void checkForUpdates(true)}
              >
                <RefreshCw className={cn("size-3.5", updateChecking && "animate-spin")} />
                {updateChecking ? "Checking." : "Check for updates"}
              </Button>
            </div>
            {updateInfo?.updateAvailable && (
              <div className="flex flex-col gap-2 border-t pt-3">
                {updateInfo.notes !== null && (
                  <pre className="bg-muted/40 max-h-56 overflow-auto rounded-md p-2 font-sans text-xs whitespace-pre-wrap">
                    {updateInfo.notes}
                  </pre>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-muted-foreground text-[11px]">
                    Updates the CLI and desktop app together, then restarts raptor.
                  </span>
                  <Button size="sm" disabled={updateInstalling || updateChecking} onClick={() => void installUpdate()}>
                    <Download className="size-3.5" />
                    {updateInstalling ? "Installing." : "Install and restart"}
                  </Button>
                </div>
              </div>
            )}
            {updateInfo?.error !== undefined && (
              <p className="text-destructive text-xs">{updateInfo.error}</p>
            )}
          </div>

          <div className="bg-card flex flex-col gap-2 rounded-lg border p-4">
            <div>
              <div className="text-sm font-medium">Update source</div>
              <div className="text-muted-foreground text-xs">
                HTTP(S) URL of the update manifest (latest.json). <code>RAPTOR_UPDATE_URL</code> overrides this setting.
                {updateInfo?.sourceOrigin === "env" ? " Environment variable is currently in use." : ""}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <input
                value={updateSource}
                onChange={(e) => setUpdateSource(e.target.value)}
                placeholder="https://example.com/raptor/latest.json"
                aria-label="Update manifest URL"
                className="bg-background border-input focus-visible:border-ring focus-visible:ring-ring/50 min-w-48 flex-1 rounded-md border px-2.5 py-1.5 font-mono text-xs outline-none focus-visible:ring-2"
              />
              <Button
                variant="outline"
                size="sm"
                disabled={updateSourceBusy || updateInstalling}
                onClick={() => void saveUpdateSource()}
              >
                {updateSourceBusy ? "Saving." : "Save source"}
              </Button>
            </div>
          </div>

          {updateNotice && (
            <p className={cn("text-xs", updateNotice.level === "error" ? "text-destructive" : "text-muted-foreground")}>
              {updateNotice.text}
            </p>
          )}
        </div>
      )}

      <AddAccount method={adding} close={() => setAdding(null)} command={command} />
    </div>
  );
}
