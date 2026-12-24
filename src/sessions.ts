import { randomBytes } from "node:crypto";
import type { Grants } from "./approval.js";
import { promises as fsp } from "node:fs";
import path from "node:path";
import type { ConversationExchange, ExecOutcome } from "./prompt.js";

export const SESSION_LIST_LIMIT = 15;
const MAX_SCAN = 200;
const TITLE_CLIP = 80;

export const EXEC_CODE_CLIP = 4_000;
export const EXEC_OUTPUT_CLIP = 2_000;

/** One reusable claude.ai conversation for a saved account in the current thread. */
export interface ConversationEntry {
  orgId: string;
  accountName?: string;
  conversationId: string;
  lastMessageUuid: string | null;
  /** Local exchange sequence already known to this conversation (native or catch-up). */
  syncedThroughSeq: number;
  contextChars: number;
  /** Branch parent must win over claude.ai's latest message after /rewind. */
  rewound?: boolean;
}

/** Every claude.ai conversation tied to this local session, for deletion with the session. */
export interface WebConversationRef {
  orgId: string;
  conversationId: string;
  accountName?: string;
  kind?: "main" | "subagent";
}

/** Everything needed to pick a conversation back up. Written after every turn; the last one wins. */
export interface SessionState {
  conversationId: string | null;
  lastMessageUuid: string | null;
  orgId: string;
  model: string;
  /** Exec results that were produced but never accepted by the model. */
  pending: ExecOutcome[];
  /** Summary waiting to be prepended to the next conversation's first message. */
  carryOver: string | null;
  /** Summary for the current conversation generation, reused when another account starts its first chat. */
  generationSeed?: string;
  /** Permission mode the conversation was last told about. Absent in sessions saved before modes existed. */
  mode?: string;
  /** Effort level the conversation was last told about. */
  effort?: string;
  /** Hash of the project instructions the conversation was last told about; absent when it was told none. */
  project?: string;
  /** Set after /rewind, until a reply arrives on the new branch. */
  rewound?: boolean;
  /** Characters sent and received in the current conversation, for the context estimate. */
  contextChars?: number;
  /** Reusable conversation per saved account, for the current thread generation. */
  conversations?: ConversationEntry[];
  /** All claude.ai conversations associated with this session (across generations). */
  webConversations?: WebConversationRef[];
  /** Monotonic exchange sequence for the local thread. */
  threadSeq?: number;
}

export type SessionEvent =
  | { type: "user"; text: string; attachments?: string[]; steered?: boolean }
  | { type: "exchange"; user: string; assistant: string; seq?: number }
  | { type: "conversation"; conversationId: string; orgId: string; model: string; accountName?: string; kind?: "main" | "subagent" }
  | { type: "exec"; code: string }
  | { type: "exec_result"; ok: boolean; ms: number; output: string }
  /** Prose from one model reply, saved as it ends so interrupted turns keep their text. */
  | { type: "assistant"; text: string }
  /** The one-line trace of a host tool call, as it was shown. */
  | { type: "tool"; ok: boolean; text: string; diff?: string[] }
  | { type: "new" }
  /** The account changed behind the scenes: a new claude.ai conversation, same visible session. */
  | { type: "account" }
  /** A name the user gave the session; the latest one wins over the first message. */
  | { type: "title"; title: string }
  /** The user's standing approvals and chosen mode; the latest one wins. */
  | ({ type: "permissions"; mode: string } & Grants)
  /** /rewind: the last `dropped` exchanges no longer belong to the conversation. */
  | { type: "rewind"; dropped: number }
  | { type: "compact"; summaryChars: number }
  | ({ type: "state" } & SessionState);

export interface SessionHeader {
  id: string;
  workspace: string;
  createdAt: string;
  model: string;
}

/** One thing that was on screen, for replaying a resumed session. */
export type HistoryItem =
  | { kind: "user"; text: string; attachments?: string[] }
  | { kind: "assistant"; text: string }
  | { kind: "exec"; code: string }
  | { kind: "tool"; ok: boolean; text: string; diff?: string[] }
  | { kind: "result"; ok: boolean; ms: number; output: string }
  | { kind: "break"; reason: "new" | "compact" | "rewind" };

export interface ParsedSession {
  permissions?: Grants & { mode: string };
  /** Everything recorded, across /new and /compact. */
  history: HistoryItem[];
  header: SessionHeader | null;
  /** Completed exchanges of the current conversation (reset by a "new" event). */
  exchanges: ConversationExchange[];
  state: SessionState | null;
  title: string;
  userMessages: number;
  updatedAt: string;
  /** True once the session has been settled (tucked away from the active list). */
  settled: boolean;
  /** When the session was last manually or automatically settled or unsettled. */
  settledChangedAt: string | null;
}

export interface SessionSummary {
  id: string;
  workspace: string;
  createdAt: string;
  updatedAt: string;
  title: string;
  exchanges: number;
  userMessages: number;
  settled: boolean;
}

/** A full saved session for the sessions-data export. */
export interface ExportedSession {
  id: string;
  workspace: string;
  createdAt: string;
  updatedAt: string;
  model: string;
  title: string;
  settled: boolean;
  settledChangedAt: string | null;
  userMessages: number;
  exchanges: ConversationExchange[];
  history: HistoryItem[];
  permissions?: Grants & { mode: string };
  state: SessionState | null;
}

export interface LoadedSession {
  id: string;
  parsed: ParsedSession;
}

export function clipText(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "\u2026[+" + (text.length - max) + " chars]" : text;
}

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1).trimEnd() + "\u2026" : flat;
}

/** How a local session (and its claude.ai chat) displays a title or first message. */
export function sessionTitle(text: string): string {
  return oneLine(text, TITLE_CLIP);
}

/** Time-sortable id such as 20261221-153012-a3f9. */
export function newSessionId(now: Date = new Date()): string {
  const iso = now.toISOString();
  const date = iso.slice(0, 10).replace(/-/g, "");
  const time = iso.slice(11, 19).replace(/:/g, "");
  return date + "-" + time + "-" + randomBytes(2).toString("hex");
}

export function sameWorkspace(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const resolved = path.resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseConversations(raw: unknown): ConversationEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ConversationEntry[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const orgId = nonEmpty(o["orgId"]);
    const conversationId = nonEmpty(o["conversationId"]);
    if (orgId === null || conversationId === null) continue;
    const accountName = nonEmpty(o["accountName"]);
    const synced = typeof o["syncedThroughSeq"] === "number" && Number.isFinite(o["syncedThroughSeq"]) && o["syncedThroughSeq"] >= 0
      ? o["syncedThroughSeq"]
      : 0;
    const contextChars = typeof o["contextChars"] === "number" && Number.isFinite(o["contextChars"]) && o["contextChars"] >= 0
      ? o["contextChars"]
      : 0;
    out.push({
      orgId,
      ...(accountName !== null ? { accountName } : {}),
      conversationId,
      lastMessageUuid: nonEmpty(o["lastMessageUuid"]),
      syncedThroughSeq: synced,
      contextChars,
      ...(o["rewound"] === true ? { rewound: true } : {}),
    });
  }
  return out;
}

function parseWebConversations(raw: unknown): WebConversationRef[] | null {
  if (!Array.isArray(raw)) return null;
  const out: WebConversationRef[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const orgId = nonEmpty(o["orgId"]);
    const conversationId = nonEmpty(o["conversationId"]);
    if (orgId === null || conversationId === null) continue;
    const accountName = nonEmpty(o["accountName"]);
    const kind = o["kind"] === "subagent" ? "subagent" : "main";
    out.push({
      orgId,
      conversationId,
      ...(accountName !== null ? { accountName } : {}),
      kind,
    });
  }
  return out;
}

function parseState(raw: Record<string, unknown>): SessionState | null {
  const orgId = nonEmpty(raw["orgId"]);
  if (orgId === null) return null;
  const conversations = parseConversations(raw["conversations"]);
  const webConversations = parseWebConversations(raw["webConversations"]);
  const pending: ExecOutcome[] = [];
  const rawPending = raw["pending"];
  if (Array.isArray(rawPending)) {
    for (const item of rawPending) {
      if (item === null || typeof item !== "object") continue;
      const o = item as Record<string, unknown>;
      if (typeof o["ok"] === "boolean" && typeof o["content"] === "string") {
        const userNote = nonEmpty(o["userNote"]);
        pending.push({ ok: o["ok"], content: o["content"], ...(userNote !== null ? { userNote } : {}) });
      }
    }
  }
  return {
    conversationId: nonEmpty(raw["conversationId"]),
    lastMessageUuid: nonEmpty(raw["lastMessageUuid"]),
    orgId,
    model: str(raw["model"]) ?? "",
    pending,
    carryOver: nonEmpty(raw["carryOver"]),
    ...(nonEmpty(raw["generationSeed"]) !== null ? { generationSeed: nonEmpty(raw["generationSeed"]) as string } : {}),
    ...(raw["rewound"] === true ? { rewound: true } : {}),
    ...(nonEmpty(raw["mode"]) !== null ? { mode: nonEmpty(raw["mode"]) as string } : {}),
    ...(nonEmpty(raw["effort"]) !== null ? { effort: nonEmpty(raw["effort"]) as string } : {}),
    ...(nonEmpty(raw["project"]) !== null ? { project: nonEmpty(raw["project"]) as string } : {}),
    ...(typeof raw["contextChars"] === "number" && Number.isFinite(raw["contextChars"]) && raw["contextChars"] >= 0
      ? { contextChars: raw["contextChars"] }
      : {}),
    ...(conversations !== null ? { conversations } : {}),
    ...(webConversations !== null ? { webConversations } : {}),
    ...(typeof raw["threadSeq"] === "number" && Number.isFinite(raw["threadSeq"]) && raw["threadSeq"] >= 0
      ? { threadSeq: raw["threadSeq"] }
      : {}),
  };
}

/**
 * Rebuild a session from its JSONL text. Lines that are not valid JSON (a
 * partly written last line after a crash, say) are skipped.
 */
export function parseSession(text: string): ParsedSession {
  let header: SessionHeader | null = null;
  let exchanges: ConversationExchange[] = [];
  let state: SessionState | null = null;
  let title = "";
  let named = "";
  let permissions: ParsedSession["permissions"];
  let userMessages = 0;
  let updatedAt = "";
  let settled = false;
  let settledChangedAt: string | null = null;
  const history: HistoryItem[] = [];
  // Sessions saved before "assistant" events only have the reply on the exchange.
  let sawAssistant = false;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let value: unknown;
    try {
      value = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const ev = value as Record<string, unknown>;
    const at = str(ev["at"]);
    if (at !== null && ev["type"] !== "settle") updatedAt = at;

    switch (ev["type"]) {
      case "session": {
        const id = nonEmpty(ev["id"]);
        const workspace = nonEmpty(ev["workspace"]);
        if (header === null && id !== null && workspace !== null) {
          header = { id, workspace, createdAt: str(ev["createdAt"]) ?? "", model: str(ev["model"]) ?? "" };
        }
        break;
      }
      case "user": {
        // Continuing a settled session with a new message makes it active again.
        settled = false;
        userMessages++;
        const t = str(ev["text"]);
        const attachments = Array.isArray(ev["attachments"])
          ? ev["attachments"].filter((value): value is string => typeof value === "string" && value.length > 0)
          : [];
        // A message sent mid-task belongs to the turn that is already running.
        if (ev["steered"] !== true) sawAssistant = false;
        if (t !== null) history.push({ kind: "user", text: t, ...(attachments.length > 0 ? { attachments } : {}) });
        if (title === "" && t !== null) title = sessionTitle(t);
        break;
      }
      case "title":
        named = sessionTitle(str(ev["title"]) ?? "");
        break;
      case "exchange": {
        const user = str(ev["user"]);
        const assistant = str(ev["assistant"]);
        if (user !== null && assistant !== null) {
          const rawSeq = ev["seq"];
          const seq = typeof rawSeq === "number" && Number.isFinite(rawSeq) && rawSeq >= 0 ? rawSeq : undefined;
          exchanges.push({ user, assistant, ...(seq !== undefined ? { seq } : {}) });
          if (!sawAssistant) history.push({ kind: "assistant", text: assistant });
        }
        break;
      }
      case "assistant": {
        const t = str(ev["text"]);
        if (t !== null) {
          sawAssistant = true;
          history.push({ kind: "assistant", text: t });
        }
        break;
      }
      case "exec":
        history.push({ kind: "exec", code: str(ev["code"]) ?? "" });
        break;
      case "tool": {
        const t = str(ev["text"]);
        const diff = Array.isArray(ev["diff"]) ? ev["diff"].filter((l): l is string => typeof l === "string") : [];
        if (t !== null) history.push({ kind: "tool", ok: ev["ok"] !== false, text: t, ...(diff.length > 0 ? { diff } : {}) });
        break;
      }
      case "exec_result":
        history.push({
          kind: "result",
          ok: ev["ok"] !== false,
          ms: typeof ev["ms"] === "number" ? ev["ms"] : 0,
          output: str(ev["output"]) ?? "",
        });
        break;
      case "permissions":
        permissions = {
          mode: str(ev["mode"]) ?? "",
          allShell: ev["allShell"] === true,
          allWrites: ev["allWrites"] === true,
          prefixes: Array.isArray(ev["prefixes"]) ? ev["prefixes"].filter((p): p is string => typeof p === "string") : [],
        };
        break;
      case "account":
        // An account handoff starts a new claude.ai conversation behind the scenes,
        // but the local session stays one continuous thread (no visible break).
        break;
      case "settle":
        // Settling only changes where the session appears; it is not new activity.
        settled = ev["settled"] !== false;
        settledChangedAt = at;
        break;
      case "new":
      case "compact":
        history.push({ kind: "break", reason: ev["type"] === "compact" ? "compact" : "new" });
        exchanges = [];
        break;
      case "rewind": {
        const dropped = typeof ev["dropped"] === "number" ? ev["dropped"] : 0;
        exchanges = exchanges.slice(0, Math.max(0, exchanges.length - dropped));
        history.push({ kind: "break", reason: "rewind" });
        break;
      }
      case "state": {
        const parsed = parseState(ev);
        if (parsed !== null) state = parsed;
        break;
      }
      default:
        break;
    }
  }
  if (updatedAt === "" && header !== null) updatedAt = header.createdAt;
  return {
    header,
    history,
    exchanges,
    state,
    title: named || title,
    userMessages,
    updatedAt,
    settled,
    settledChangedAt,
    ...(permissions ? { permissions } : {}),
  };
}

/**
 * Appends events to one session's JSONL file. The file (and its header line)
 * is only created by the first append, so sessions where nothing happens leave
 * no trace. Writes are queued and best effort: a failure sets failed and never
 * throws into the caller.
 */
export class SessionWriter {
  readonly id: string;
  /** True once at least one event has been handed to append(). */
  wrote = false;
  private readonly file: string;
  private header: Record<string, unknown> | null;
  private chain: Promise<void> = Promise.resolve();
  private broken = false;

  constructor(file: string, id: string, header: Record<string, unknown> | null) {
    this.file = file;
    this.id = id;
    this.header = header;
  }

  get failed(): boolean {
    return this.broken;
  }

  append(event: SessionEvent): void {
    const lines: string[] = [];
    if (this.header !== null) {
      lines.push(JSON.stringify(this.header));
      this.header = null;
    }
    lines.push(JSON.stringify({ ...event, at: new Date().toISOString() }));
    this.wrote = true;
    const data = lines.join("\n") + "\n";
    const file = this.file;
    this.chain = this.chain.then(async () => {
      if (this.broken) return;
      try {
        await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        await fsp.appendFile(file, data, { encoding: "utf8", mode: 0o600 });
      } catch {
        this.broken = true;
      }
    });
  }

  flush(): Promise<void> {
    return this.chain;
  }
}

export class SessionStore {
  readonly dir: string;
  readonly workspace: string;

  constructor(dir: string, workspace: string) {
    this.dir = dir;
    this.workspace = workspace;
  }

  static forHome(home: string, workspace: string): SessionStore {
    return new SessionStore(path.join(home, "sessions"), workspace);
  }

  private fileOf(id: string): string {
    return path.join(this.dir, id + ".jsonl");
  }

  /** A writer for a new session in this workspace (nothing is written until the first append). */
  create(model: string, now: Date = new Date()): SessionWriter {
    const id = newSessionId(now);
    return new SessionWriter(this.fileOf(id), id, {
      type: "session",
      v: 1,
      id,
      workspace: this.workspace,
      createdAt: now.toISOString(),
      model,
    });
  }

  /** A writer that continues an existing session file. */
  open(id: string): SessionWriter {
    return new SessionWriter(this.fileOf(id), id, null);
  }

  /** Append a metadata event without moving the session up the recency list. */
  private async appendPreservingMtime(file: string, event: Record<string, unknown>): Promise<void> {
    const { atime, mtime } = await fsp.stat(file);
    // The leading newline keeps the event whole after a partly written last line.
    await fsp.appendFile(file, "\n" + JSON.stringify(event) + "\n", "utf8");
    await fsp.utimes(file, atime, mtime);
  }

  /** Name a saved session without moving it up the recency list. False when there is no such session. */
  async rename(id: string, title: string): Promise<boolean> {
    if (!(await this.filesByRecency()).some((f) => f.id === id)) return false;
    await this.appendPreservingMtime(this.fileOf(id), { type: "title", title });
    return true;
  }

  /** Settle or unsettle a saved session without changing its recency or updated time. */
  async settle(id: string, settled: boolean): Promise<boolean> {
    if (!(await this.filesByRecency()).some((f) => f.id === id)) return false;
    await this.appendPreservingMtime(this.fileOf(id), {
      type: "settle",
      settled,
      at: new Date().toISOString(),
    });
    return true;
  }

  /**
   * Settle every active session whose last activity is at least maxAgeMs old.
   * Explicitly unsettled sessions wait a full interval before settling again.
   * Returns the ids that were newly settled.
   */
  async autoSettle(maxAgeMs: number, now: number = Date.now(), exceptIds: readonly string[] = []): Promise<string[]> {
    if (!(maxAgeMs > 0)) return [];
    const except = new Set(exceptIds);
    const files = await this.filesByRecency();
    const settledIds: string[] = [];
    for (const file of files) {
      if (except.has(file.id)) continue;
      const parsed = await this.read(file.id);
      if (parsed === null || parsed.header === null || parsed.settled) continue;
      const updated = Date.parse(parsed.updatedAt);
      const changed = parsed.settledChangedAt !== null ? Date.parse(parsed.settledChangedAt) : NaN;
      const basis = Math.max(
        Number.isNaN(updated) ? file.mtimeMs : updated,
        Number.isNaN(changed) ? 0 : changed,
      );
      if (now - basis < maxAgeMs) continue;
      await this.appendPreservingMtime(this.fileOf(file.id), {
        type: "settle",
        settled: true,
        at: new Date(now).toISOString(),
      });
      settledIds.push(file.id);
    }
    return settledIds;
  }

  /** Delete a saved session's file. Only ids found in the sessions folder are accepted. */
  async remove(id: string): Promise<boolean> {
    if (!(await this.filesByRecency()).some((f) => f.id === id)) return false;
    await fsp.rm(this.fileOf(id), { force: true });
    return true;
  }

  private async filesByRecency(): Promise<Array<{ id: string; mtimeMs: number }>> {
    let names: string[];
    try {
      names = await fsp.readdir(this.dir);
    } catch {
      return [];
    }
    const items: Array<{ id: string; mtimeMs: number }> = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      try {
        const st = await fsp.stat(path.join(this.dir, name));
        items.push({ id: name.slice(0, -".jsonl".length), mtimeMs: st.mtimeMs });
      } catch {
        /* vanished between readdir and stat */
      }
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    return items;
  }

  private async read(id: string): Promise<ParsedSession | null> {
    try {
      return parseSession(await fsp.readFile(this.fileOf(id), "utf8"));
    } catch {
      return null;
    }
  }

  /** Sessions recorded in this workspace (or in all of them), most recently active first. */
  async list(limit: number = SESSION_LIST_LIMIT, everyWorkspace = false): Promise<SessionSummary[]> {
    const files = await this.filesByRecency();
    const out: SessionSummary[] = [];
    for (const file of files.slice(0, MAX_SCAN)) {
      if (out.length >= limit) break;
      const parsed = await this.read(file.id);
      if (parsed === null || parsed.header === null) continue;
      if (!everyWorkspace && !sameWorkspace(parsed.header.workspace, this.workspace)) continue;
      out.push({
        id: file.id,
        workspace: parsed.header.workspace,
        createdAt: parsed.header.createdAt,
        updatedAt: parsed.updatedAt,
        title: parsed.title,
        exchanges: parsed.exchanges.length,
        userMessages: parsed.userMessages,
        settled: parsed.settled,
      });
    }
    return out;
  }

  /** Every saved session across all workspaces, with full transcript history, for export. */
  async exportAll(): Promise<ExportedSession[]> {
    const files = await this.filesByRecency();
    const out: ExportedSession[] = [];
    for (const file of files) {
      const parsed = await this.read(file.id);
      if (parsed === null || parsed.header === null) continue;
      out.push({
        id: file.id,
        workspace: parsed.header.workspace,
        createdAt: parsed.header.createdAt,
        updatedAt: parsed.updatedAt,
        model: parsed.header.model,
        title: parsed.title,
        settled: parsed.settled,
        settledChangedAt: parsed.settledChangedAt,
        userMessages: parsed.userMessages,
        exchanges: parsed.exchanges,
        history: parsed.history,
        state: parsed.state,
        ...(parsed.permissions ? { permissions: parsed.permissions } : {}),
      });
    }
    return out;
  }

  /**
   * Resolve what the user typed: "" or "last" (the most recent session in this
   * workspace), a number from the list, a full id, or a unique id prefix.
   * Explicit ids may belong to another workspace.
   */
  async find(ref: string): Promise<{ id: string } | { error: string }> {
    const wanted = ref.trim();
    if (wanted === "" || wanted.toLowerCase() === "last") {
      const latest = (await this.list(1))[0];
      return latest !== undefined ? { id: latest.id } : { error: "There are no earlier sessions for this workspace." };
    }
    if (/^\d{1,3}$/.test(wanted)) {
      const picked = (await this.list())[Number(wanted) - 1];
      return picked !== undefined ? { id: picked.id } : { error: "There is no session number " + wanted + ". /sessions lists them." };
    }
    const files = await this.filesByRecency();
    const exact = files.find((f) => f.id === wanted);
    if (exact !== undefined) return { id: exact.id };
    const matches = files.filter((f) => f.id.startsWith(wanted));
    const only = matches[0];
    if (matches.length === 1 && only !== undefined) return { id: only.id };
    if (matches.length > 1) {
      return { error: '"' + wanted + '" matches ' + matches.length + " sessions; type more of the id." };
    }
    return { error: 'No session matches "' + wanted + '".' };
  }

  async load(id: string): Promise<LoadedSession | null> {
    const parsed = await this.read(id);
    return parsed === null ? null : { id, parsed };
  }
}

export function formatAge(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return minutes + " min ago";
  const hours = Math.round(minutes / 60);
  if (hours < 48) return hours + " h ago";
  return Math.round(hours / 24) + " d ago";
}

export function formatSessionLine(s: SessionSummary, n: number, now: number, currentId?: string): string {
  const updated = Date.parse(s.updatedAt);
  const age = Number.isNaN(updated) ? "unknown time" : formatAge(now - updated);
  const count = s.exchanges + (s.exchanges === 1 ? " exchange" : " exchanges");
  const title = s.title.length > 0 ? s.title : "(no messages)";
  const marker = currentId !== undefined && currentId === s.id ? "  (current)" : "";
  const settled = s.settled ? "  (settled)" : "";
  return String(n).padStart(2) + ". " + s.id + "  " + age + "  " + count + "  " + title + marker + settled;
}
