// The Tauri global (withGlobalTauri) and the message shapes of `raptor --bridge`.
type Tauri = {
  core: { invoke<T>(command: string, args?: object): Promise<T> };
  event: { listen(name: string, handler: (event: { payload: [number, string] }) => void): Promise<() => void> };
  window: { getCurrentWindow(): { minimize(): Promise<void>; toggleMaximize(): Promise<void>; isMaximized(): Promise<boolean>; close(): Promise<void> } };
  dialog: {
    open(options: {
      directory?: boolean;
      multiple?: boolean;
      title?: string;
      defaultPath?: string;
      filters?: { name: string; extensions: string[] }[];
    }): Promise<string | string[] | null>;
  };
};
export const tauri = () => (window as unknown as { __TAURI__: Tauri }).__TAURI__;
export type BridgeEvent = { type: string } & Record<string, any>;
export type Session = { id: string; title: string; updatedAt: string; workspace: string; settled?: boolean };
/** A running background session reported by `raptor --daemon-list`. */
export type DaemonSessionInfo = {
  id: string; cwd: string; savedId: string | null; title: string; model: string | null; mode: string | null;
  busy: boolean; status: "starting" | "busy" | "idle" | "ended"; pending: "main" | "question" | "pick" | null;
  createdAt: string; updatedAt: string; seq: number;
};
export type DaemonSessionList = { daemon: boolean; sessions: DaemonSessionInfo[] };
/** One item of a saved session's transcript, as returned by the `transcript` request. */
export type HistoryEntry =
  | { kind: "user"; text: string; attachments?: string[] }
  | { kind: "assistant"; text: string }
  | { kind: "exec"; code: string }
  | { kind: "tool"; ok: boolean; text: string; diff?: string[] }
  | { kind: "result"; ok: boolean; ms: number; output: string }
  | { kind: "break"; reason: "new" | "compact" | "rewind" };
export type Transcript = {
  id: string; title: string; workspace: string | null; updatedAt: string;
  mode: string | null; model: string | null; effort: string | null; history: HistoryEntry[];
};
/** One key per folder, however its path was written. */
export const folderKey = (path: string) => path.replace(/\\/g, "/").replace(/\/$/, "").toLowerCase();
export const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? "raptor";
/** Just the last path segment, for showing a file by name with its full path in a tooltip. */
export const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;
export type Usage = {
  withinLimit?: boolean;
  percent?: number; resetsAt: string | null;
  windows: { key: string; label: string; utilizationPercent?: number; resetsAtMs: number | null }[];
};
export type Catalog = {
  usage?: Usage | null;
  saved?: boolean;
  model: string; mode: string; effort: string; sessionId: string | null; workspace: string; account: string; usagePercent: number | null;
  models: { id: string; name: string }[]; accounts: string[]; sessions: Session[];
  commands: { name: string; description: string }[];
};
