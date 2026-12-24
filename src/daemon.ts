/**
 * Background session daemon: supervises one `raptor --bridge` worker per
 * session, keeps an ordered event log for replay, and lets desktop/TUI clients
 * attach and detach without stopping the work. Loopback HTTP + NDJSON only,
 * authenticated with a random token saved in the user's raptor home.
 */
import { envVar } from "./env.js";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { promises as fsp } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { getConfigPaths, type ConfigPaths } from "./config.js";
import {
  cliExecArgs,
  cliRuntimeFromEntry,
  sameExecutablePath,
  type CliRuntimeInfo,
  type CliRuntimeMode,
} from "./cli-runtime.js";
import { promptNotificationMessage, sendNotification } from "./notify.js";

export const DAEMON_PROTOCOL = 1;
const DAEMON_FILE = "daemon.json";
const LOCK_FILE = "daemon.lock";
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_IDLE_EXIT_MS = 30_000;
const DEFAULT_MAX_LOG_EVENTS = 2_000;
const MAX_OUTPUT_CHUNK_CHARS = 8_000;
const STOP_GRACE_MS = 2_000;
const LONG_TURN_MS = 10_000;
const CLIENT_CONNECT_MS = 15_000;

export interface DaemonInfo {
  protocol: number;
  pid: number;
  port: number;
  token: string;
  startedAt: string;
  /** How this daemon runs workers; absent in daemon files from older CLIs. */
  runtime?: CliRuntimeMode;
  /** Script or executable the daemon was started from. */
  entry?: string;
}

export interface DaemonSessionInfo {
  id: string;
  cwd: string;
  savedId: string | null;
  title: string;
  model: string | null;
  mode: string | null;
  busy: boolean;
  status: "starting" | "busy" | "idle" | "ended";
  pending: "main" | "question" | "pick" | null;
  createdAt: string;
  updatedAt: string;
  seq: number;
}

export type BridgeEvent = { type: string } & Record<string, unknown>;
type LoggedEvent = BridgeEvent & { seq: number };

interface ClientState {
  id: string;
  focused: boolean;
  streams: Set<http.ServerResponse>;
  connectTimer?: ReturnType<typeof setTimeout>;
}

interface Subscriber {
  res: http.ServerResponse;
  lastSeq: number;
  closed: boolean;
}

interface PendingRequest {
  clientId: string;
  requestId: number;
}

interface PendingCompletion {
  clientId: string;
  requestId: number;
}

interface Session {
  id: string;
  cwd: string;
  savedId: string | null;
  title: string;
  model: string | null;
  mode: string | null;
  busy: boolean;
  status: DaemonSessionInfo["status"];
  pendingQuestion: BridgeEvent | null;
  pendingPick: BridgeEvent | null;
  mainPrompt: { continuation: boolean; key: string; notify: boolean } | null;
  turnStartedAt: number | null;
  hasUserActivity: boolean;
  createdAt: string;
  updatedAt: string;
  seq: number;
  log: LoggedEvent[];
  subscribers: Set<Subscriber>;
  clients: Map<string, ClientState>;
  worker: ChildProcess;
  stdin: NonNullable<ChildProcess["stdin"]>;
  nextWorkerRequestId: number;
  nextWorkerCompletionId: number;
  pendingRequests: Map<number, PendingRequest>;
  pendingCompletions: Map<number, PendingCompletion>;
  ended: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
  notifiedKey: string | null;
  promptEpoch: number;
}

export interface DaemonOptions {
  env?: NodeJS.ProcessEnv;
  cliEntry?: string;
  idleExitMs?: number;
  maxLogEvents?: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function samePath(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function writeLine(res: http.ServerResponse, value: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  try {
    res.write(JSON.stringify(value) + "\n");
  } catch {
    /* the client went away */
  }
}

function sessionInfo(s: Session): DaemonSessionInfo {
  return {
    id: s.id,
    cwd: s.cwd,
    savedId: s.savedId,
    title: s.title,
    model: s.model,
    mode: s.mode,
    busy: s.busy,
    status: s.status,
    pending: s.pendingQuestion ? "question" : s.pendingPick ? "pick" : s.mainPrompt ? "main" : null,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    seq: s.seq,
  };
}

function daemonPaths(paths: ConfigPaths) {
  return { info: path.join(paths.home, DAEMON_FILE), lock: path.join(paths.home, LOCK_FILE) };
}

function safeFilterArgs(args: unknown): string[] {
  if (!Array.isArray(args)) return [];
  const blocked = new Set(["--bridge", "--daemon", "--client", "--no-daemon", "--tui", "--resume", "--continue", "-r", "-c", "--daemon-list", "--daemon-session"]);
  const withValue = new Set(["--resume", "-r", "--daemon-session"]);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const value = args[i];
    if (typeof value !== "string") continue;
    if (blocked.has(value)) {
      if (withValue.has(value) && i + 1 < args.length) i += 1;
      continue;
    }
    out.push(value);
  }
  return out;
}

function clipTitle(text: string): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 60 ? one.slice(0, 59).trimEnd() + "." : one;
}

function hasFocusedClient(s: Session): boolean {
  for (const client of s.clients.values()) if (client.focused && client.streams.size > 0) return true;
  return false;
}

/**
 * Run the daemon in the current process. Resolves only if another daemon is
 * already running (the startup lock check), otherwise runs until stopped.
 */
export async function runDaemon(options: DaemonOptions = {}): Promise<void> {
  const env = options.env ?? process.env;
  const paths = getConfigPaths(env);
  const files = daemonPaths(paths);
  await fsp.mkdir(paths.home, { recursive: true, mode: 0o700 });

  const acquired = await acquireLock(files.lock, env);
  if (!acquired) return;

  const token = randomBytes(32).toString("hex");
  const startedAt = nowIso();
  const runtime = cliRuntimeFromEntry(options.cliEntry);
  const cliEntry = runtime.entry;
  const idleExitMs =
    options.idleExitMs ?? (Number(envVar(env, "DAEMON_IDLE_MS")) > 0 ? Number(envVar(env, "DAEMON_IDLE_MS")) : DEFAULT_IDLE_EXIT_MS);
  const maxLogEvents =
    options.maxLogEvents !== undefined && options.maxLogEvents > 0 ? Math.floor(options.maxLogEvents) : DEFAULT_MAX_LOG_EVENTS;
  const sessions = new Map<string, Session>();
  const clients = new Map<string, { sessionId: string; client: ClientState }>();
  let info: DaemonInfo | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const scheduleIdleExit = (): void => {
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
    if (stopped || sessions.size > 0 || clients.size > 0) return;
    idleTimer = setTimeout(() => {
      if (sessions.size === 0 && clients.size === 0) void shutdown(0);
    }, idleExitMs);
  };

  const cleanupFiles = async (): Promise<void> => {
    try {
      if (info !== null) {
        const current = await readDaemonInfo(env);
        if (current !== null && current.token === info.token) await fsp.unlink(files.info).catch(() => {});
      }
      const lock = await fsp.readFile(files.lock, "utf8").catch(() => "");
      if (lock.includes(String(process.pid))) await fsp.unlink(files.lock).catch(() => {});
    } catch {
      /* best effort */
    }
  };

  const killWorkers = (): void => {
    for (const session of sessions.values()) {
      if (session.killTimer !== undefined) clearTimeout(session.killTimer);
      try {
        session.stdin.end();
      } catch {
        /* already closed */
      }
      try {
        session.worker.kill();
      } catch {
        /* already gone */
      }
    }
  };

  const shutdown = async (code = 0): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    killWorkers();
    for (const session of sessions.values()) {
      for (const sub of session.subscribers) {
        sub.closed = true;
        try {
          sub.res.end();
        } catch {
          /* noop */
        }
      }
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    await cleanupFiles();
    process.exit(code);
  };

  const notifyPending = (s: Session): void => {
    if (envVar(env, "NOTIFY") === "off") return;
    let key: string | null = null;
    let message: string | null = null;
    if (s.pendingQuestion !== null) {
      key = "question:" + String(s.pendingQuestion.id ?? "") + ":" + String(s.pendingQuestion.kind ?? "");
      message = promptNotificationMessage(String(s.pendingQuestion.kind ?? ""));
    } else if (s.pendingPick !== null) {
      key = "pick:" + String(s.pendingPick.id ?? "");
      message = promptNotificationMessage("ask");
    } else if (s.mainPrompt !== null && s.mainPrompt.notify) {
      key = s.mainPrompt.key;
      message = promptNotificationMessage("main");
    }
    if (key === null || message === null) return;
    if (hasFocusedClient(s)) return;
    if (s.notifiedKey === key) return;
    s.notifiedKey = key;
    sendNotification(message);
  };

  const sendToClient = (s: Session, clientId: string, event: unknown): void => {
    const client = s.clients.get(clientId);
    if (!client) return;
    for (const stream of client.streams) writeLine(stream, event);
  };

  const broadcast = (s: Session, event: LoggedEvent): void => {
    for (const sub of [...s.subscribers]) {
      if (sub.closed) continue;
      if (event.seq <= sub.lastSeq) continue;
      sub.lastSeq = event.seq;
      writeLine(sub.res, event);
    }
  };

  const appendToLog = (s: Session, logged: LoggedEvent): void => {
    const tail = s.log.at(-1);
    if (logged.type === "delta" && tail?.type === "delta") {
      s.log[s.log.length - 1] = {
        type: "delta",
        text: String(tail.text ?? "") + String(logged.text ?? ""),
        seq: logged.seq,
      };
      return;
    }
    if (logged.type === "output" && tail?.type === "output") {
      const merged = (String(tail.chunk ?? "") + String(logged.chunk ?? "")).slice(-MAX_OUTPUT_CHUNK_CHARS);
      s.log[s.log.length - 1] = { type: "output", chunk: merged, seq: logged.seq };
      return;
    }
    // Keep only the latest snapshot for transient/state events so long sessions stay compact.
    if (logged.type === "activity" || logged.type === "catalog") {
      const idx = s.log.findIndex((item) => item.type === logged.type);
      if (idx !== -1) s.log.splice(idx, 1);
    }
    s.log.push(logged);
    if (s.log.length <= maxLogEvents) return;
    const pinned = new Set<number>();
    const keepLatest = (type: string) => {
      const idx = s.log.findLastIndex((item) => item.type === type);
      if (idx !== -1) pinned.add(idx);
    };
    keepLatest("hello");
    keepLatest("catalog");
    keepLatest("chrome");
    let drop = s.log.length - maxLogEvents;
    const next: LoggedEvent[] = [];
    for (let i = 0; i < s.log.length; i++) {
      if (drop > 0 && !pinned.has(i)) {
        drop -= 1;
        continue;
      }
      next.push(s.log[i]!);
    }
    s.log = next;
  };

  const logEvent = (s: Session, event: BridgeEvent): LoggedEvent => {
    s.seq += 1;
    s.updatedAt = nowIso();
    const logged = { ...event, seq: s.seq } as LoggedEvent;
    appendToLog(s, logged);
    broadcast(s, logged);
    return logged;
  };

  const emitTransient = (s: Session, event: BridgeEvent): void => {
    for (const sub of [...s.subscribers]) {
      if (!sub.closed) writeLine(sub.res, event);
    }
  };

  const simpleError = (res: http.ServerResponse, status: number, message: string): void => {
    const body = JSON.stringify({ error: message });
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
    res.end(body);
  };

  const readJson = async (req: http.IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
      size += buf.length;
      if (size > MAX_BODY_BYTES) throw new Error("Request body is too large.");
      chunks.push(buf);
    }
    if (size === 0) return {};
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Expected a JSON object.");
    return parsed as Record<string, unknown>;
  };

  const writeWorker = (s: Session, message: Record<string, unknown>): boolean => {
    if (s.ended) return false;
    try {
      s.stdin.write(JSON.stringify(message) + "\n");
      return true;
    } catch {
      return false;
    }
  };

  const applyEvent = (s: Session, event: BridgeEvent): void => {
    const type = event.type;
    if (type === "busy") {
      s.busy = true;
      s.status = "busy";
      s.mainPrompt = null;
      s.turnStartedAt ??= Date.now();
      return;
    }
    if (type === "idle") {
      s.busy = false;
      s.status = "idle";
      const now = Date.now();
      const long = s.turnStartedAt !== null && now - s.turnStartedAt >= LONG_TURN_MS;
      s.turnStartedAt = null;
      s.promptEpoch += 1;
      s.mainPrompt = { continuation: event.continuation === true, key: "idle:" + s.promptEpoch, notify: long };
      s.notifiedKey = null;
      if (s.clients.size === 0) maybeReapUnused(s);
      return;
    }
    if (type === "question") {
      s.pendingQuestion = event;
      s.mainPrompt = null;
      s.busy = true;
      s.status = "busy";
      s.notifiedKey = null;
      return;
    }
    if (type === "questionClosed") {
      if (s.pendingQuestion !== null && s.pendingQuestion.id === event.id) s.pendingQuestion = null;
      return;
    }
    if (type === "pick") {
      s.pendingPick = event;
      s.notifiedKey = null;
      return;
    }
    if (type === "pickClosed") {
      if (s.pendingPick !== null && s.pendingPick.id === event.id) s.pendingPick = null;
      return;
    }
    if (type === "user") {
      s.hasUserActivity = true;
      if (s.mainPrompt !== null) s.mainPrompt = null;
      if (typeof event.text === "string" && event.text.trim().length > 0 && s.title.length === 0) {
        s.title = clipTitle(event.text);
      }
      return;
    }
    if (type === "catalog") {
      if (typeof event.sessionId === "string" && event.sessionId.length > 0) s.savedId = event.sessionId;
      if (typeof event.model === "string") s.model = event.model;
      if (typeof event.mode === "string") s.mode = event.mode;
      if (s.savedId !== null && Array.isArray(event.sessions)) {
        for (const raw of event.sessions) {
          if (raw === null || typeof raw !== "object") continue;
          const entry = raw as Record<string, unknown>;
          if (entry.id === s.savedId && typeof entry.title === "string" && entry.title.length > 0) {
            s.title = entry.title;
            break;
          }
        }
      }
      return;
    }
    if (type === "closed" || type === "exit") {
      s.pendingQuestion = null;
      s.pendingPick = null;
      s.mainPrompt = null;
    }
  };

  const routeWorkerEvent = (s: Session, event: BridgeEvent): void => {
    if (event.type === "response") {
      const id = typeof event.id === "number" ? event.id : -1;
      const pending = s.pendingRequests.get(id);
      if (pending) {
        s.pendingRequests.delete(id);
        const reply: BridgeEvent = { type: "response", id: pending.requestId };
        if (typeof event.error === "string") reply.error = event.error;
        else reply.result = event.result ?? null;
        sendToClient(s, pending.clientId, reply);
      }
      return;
    }
    if (event.type === "completion") {
      const id = typeof event.id === "number" ? event.id : -1;
      const pending = s.pendingCompletions.get(id);
      if (pending) {
        s.pendingCompletions.delete(id);
        sendToClient(s, pending.clientId, {
          type: "completion",
          id: pending.requestId,
          result: event.result ?? null,
        });
      }
      return;
    }
    applyEvent(s, event);
    logEvent(s, event);
    notifyPending(s);
  };

  const handleWorkerExit = (s: Session, code: number | null, signal: NodeJS.Signals | null): void => {
    if (s.ended) return;
    s.ended = true;
    if (s.killTimer !== undefined) clearTimeout(s.killTimer);
    for (const pending of s.pendingRequests.values()) {
      sendToClient(s, pending.clientId, { type: "response", id: pending.requestId, error: "The session ended." });
    }
    s.pendingRequests.clear();
    for (const pending of s.pendingCompletions.values()) {
      sendToClient(s, pending.clientId, { type: "completion", id: pending.requestId, result: null });
    }
    s.pendingCompletions.clear();
    s.busy = false;
    s.status = "ended";
    s.pendingQuestion = null;
    s.pendingPick = null;
    s.mainPrompt = null;
    logEvent(s, { type: "exit", code, signal });
    for (const sub of s.subscribers) {
      sub.closed = true;
      try {
        sub.res.end();
      } catch {
        /* noop */
      }
    }
    s.subscribers.clear();
    for (const client of s.clients.values()) {
      clients.delete(client.id);
    }
    s.clients.clear();
    sessions.delete(s.id);
    scheduleIdleExit();
  };

  const spawnWorker = (s: Session, args: string[], resume: string | null, continueSession: boolean): void => {
    const workerArgs = ["--bridge", ...args];
    if (resume !== null && resume.length > 0) workerArgs.push("--resume", resume);
    if (continueSession) workerArgs.push("--continue");
    let child: ChildProcess;
    try {
      child = spawn(runtime.command, cliExecArgs(workerArgs, runtime), {
        cwd: s.cwd,
        env: { ...env },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      logEvent(s, { type: "note", level: "error", text: "Could not start the session worker: " + (err instanceof Error ? err.message : String(err)) });
      handleWorkerExit(s, 1, null);
      return;
    }
    s.worker = child;
    s.stdin = child.stdin!;
    let stdoutDone = false;
    let stderrDone = false;
    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const maybeFinish = (): void => {
      if (!stdoutDone || !stderrDone || exitInfo === null) return;
      handleWorkerExit(s, exitInfo.code, exitInfo.signal);
    };
    child.on("error", (err) => {
      emitTransient(s, { type: "stderr", line: err.message });
      if (exitInfo === null) exitInfo = { code: 1, signal: null };
      stdoutDone = true;
      stderrDone = true;
      maybeFinish();
    });
    s.stdin.on("error", () => {});
    createInterface({ input: child.stdout!, crlfDelay: Infinity }).on("line", (line) => {
      let event: BridgeEvent;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return;
        event = parsed as BridgeEvent;
        if (typeof event.type !== "string") return;
      } catch {
        return;
      }
      routeWorkerEvent(s, event);
    });
    child.stdout!.on("end", () => {
      stdoutDone = true;
      maybeFinish();
    });
    createInterface({ input: child.stderr!, crlfDelay: Infinity }).on("line", (line) => {
      if (line.trim().length > 0) emitTransient(s, { type: "stderr", line });
    });
    child.stderr!.on("end", () => {
      stderrDone = true;
      maybeFinish();
    });
    child.on("exit", (code, signal) => {
      exitInfo = { code, signal };
      maybeFinish();
    });
  };

  const createSession = (cwd: string, resume: string | null, continueSession: boolean, args: string[]): Session => {
    const id = randomUUID();
    const now = nowIso();
    const s = {
      id,
      cwd,
      savedId: resume,
      title: "",
      model: null,
      mode: null,
      busy: true,
      status: "starting",
      pendingQuestion: null,
      pendingPick: null,
      mainPrompt: null,
      turnStartedAt: null,
      hasUserActivity: false,
      createdAt: now,
      updatedAt: now,
      seq: 0,
      log: [],
      subscribers: new Set<Subscriber>(),
      clients: new Map<string, ClientState>(),
      worker: null as unknown as ChildProcess,
      stdin: null as unknown as NonNullable<ChildProcess["stdin"]>,
      nextWorkerRequestId: 1_000_000,
      nextWorkerCompletionId: 2_000_000,
      pendingRequests: new Map<number, PendingRequest>(),
      pendingCompletions: new Map<number, PendingCompletion>(),
      ended: false,
      notifiedKey: null,
      promptEpoch: 0,
    } satisfies Session;
    sessions.set(id, s);
    if (idleTimer !== undefined) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
    spawnWorker(s, args, resume, continueSession);
    return s;
  };

  const findRunning = (predicate: (s: Session) => boolean): Session | undefined => {
    let found: Session | undefined;
    for (const s of sessions.values()) {
      if (s.ended || !predicate(s)) continue;
      if (found === undefined || s.updatedAt > found.updatedAt) found = s;
    }
    return found;
  };

  const maybeReapUnused = (s: Session): void => {
    if (s.ended || s.clients.size > 0) return;
    if (s.hasUserActivity || s.busy) return;
    if (s.pendingQuestion !== null || s.pendingPick !== null) return;
    // An app merely opening the composer must not leave an empty worker behind.
    void stopWorker(s);
  };

  const addClient = (s: Session): ClientState => {
    const client: ClientState = { id: randomUUID(), focused: true, streams: new Set() };
    s.clients.set(client.id, client);
    clients.set(client.id, { sessionId: s.id, client });
    client.connectTimer = setTimeout(() => {
      if (client.streams.size > 0) return;
      const current = clients.get(client.id);
      if (current === undefined) return;
      detachClient(s, client);
    }, CLIENT_CONNECT_MS);
    client.connectTimer.unref?.();
    return client;
  };

  const detachClient = (s: Session, client: ClientState): void => {
    if (client.connectTimer !== undefined) clearTimeout(client.connectTimer);
    client.connectTimer = undefined;
    s.clients.delete(client.id);
    clients.delete(client.id);
    if (s.clients.size === 0) {
      if (s.ended) {
        scheduleIdleExit();
      } else {
        // The UI went away: the worker keeps running unless it was never used.
        maybeReapUnused(s);
        notifyPending(s);
      }
    }
  };

  const closeSubscriber = (s: Session, sub: Subscriber): void => {
    if (!sub.closed) {
      sub.closed = true;
      s.subscribers.delete(sub);
    }
    for (const client of [...s.clients.values()]) {
      if (client.streams.delete(sub.res) && client.streams.size === 0) detachClient(s, client);
    }
  };

  const attachSession = async (body: Record<string, unknown>, res: http.ServerResponse): Promise<void> => {
    const requestedId = typeof body.sessionId === "string" ? body.sessionId : "";
    const cwd = path.resolve(typeof body.cwd === "string" && body.cwd.trim().length > 0 ? body.cwd : process.cwd());
    const resume = typeof body.resume === "string" && body.resume.trim().length > 0 ? body.resume.trim() : null;
    const continueSession = body.continue === true;
    const args = safeFilterArgs(body.args);
    let session: Session | undefined;
    if (requestedId.length > 0) {
      session = sessions.get(requestedId);
      if (session === undefined || session.ended) throw new Error("That background session is no longer running.");
    }
    if (session === undefined && resume !== null) {
      session = findRunning((s) => s.savedId === resume && samePath(s.cwd, cwd));
    }
    if (session === undefined && continueSession) {
      session = findRunning((s) => samePath(s.cwd, cwd));
    }
    if (session === undefined) {
      session = createSession(cwd, resume, continueSession, args);
    }
    const client = addClient(session);
    const bodyJson = JSON.stringify({ clientId: client.id, session: sessionInfo(session), seq: session.seq });
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(bodyJson) });
    res.end(bodyJson);
  };

  const routeInput = (client: ClientState, sessionId: string, msg: Record<string, unknown>): void => {
    const s = sessions.get(sessionId);
    if (!s || s.ended) return;
    const type = typeof msg.type === "string" ? msg.type : "";
    switch (type) {
      case "submit": {
        const attachments = Array.isArray(msg.attachments)
          ? msg.attachments.filter((value): value is string => typeof value === "string" && value.length > 0)
          : [];
        const text = String(msg.text ?? "");
        // Count the activity now so a disconnect before the worker echoes the
        // message cannot reap a session that just received a task.
        if (msg.silent !== true && text.trim().length > 0) s.hasUserActivity = true;
        writeWorker(s, {
          type: "submit",
          text,
          ...(msg.silent === true ? { silent: true } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
        });
        break;
      }
      case "answer":
        writeWorker(s, { type: "answer", id: msg.id, value: typeof msg.value === "string" ? msg.value : null });
        break;
      case "picked":
        writeWorker(s, { type: "picked", id: msg.id, index: typeof msg.index === "number" ? msg.index : null });
        break;
      case "interrupt":
        writeWorker(s, { type: "interrupt" });
        break;
      case "cycleMode":
        writeWorker(s, { type: "cycleMode" });
        break;
      case "stop":
        void stopWorker(s);
        break;
      case "focus": {
        client.focused = msg.focused !== false;
        if (!client.focused) notifyPending(s);
        break;
      }
      case "complete": {
        const requestId = typeof msg.id === "number" ? msg.id : -1;
        const workerId = s.nextWorkerCompletionId++;
        s.pendingCompletions.set(workerId, { clientId: client.id, requestId });
        writeWorker(s, {
          type: "complete",
          id: workerId,
          line: String(msg.line ?? ""),
          ...(typeof msg.cursor === "number" ? { cursor: msg.cursor } : {}),
        });
        break;
      }
      case "request": {
        const requestId = typeof msg.id === "number" ? msg.id : -1;
        const workerId = s.nextWorkerRequestId++;
        s.pendingRequests.set(workerId, { clientId: client.id, requestId });
        const params =
          msg.params !== null && typeof msg.params === "object" && !Array.isArray(msg.params)
            ? (msg.params as Record<string, unknown>)
            : {};
        const ok = writeWorker(s, { type: "request", id: workerId, method: String(msg.method ?? ""), params });
        if (!ok) {
          s.pendingRequests.delete(workerId);
          sendToClient(s, client.id, { type: "response", id: requestId, error: "The session has ended." });
        }
        break;
      }
      default:
        break;
    }
  };

  const stopWorker = async (s: Session): Promise<void> => {
    if (s.ended) return;
    writeWorker(s, { type: "interrupt" });
    try {
      s.stdin.end();
    } catch {
      /* already closed */
    }
    if (s.killTimer !== undefined) clearTimeout(s.killTimer);
    s.killTimer = setTimeout(() => {
      if (s.ended) return;
      try {
        s.worker.kill();
      } catch {
        /* already gone */
      }
    }, STOP_GRACE_MS);
    s.killTimer.unref?.();
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      try {
        const auth = req.headers.authorization ?? "";
        if (!safeToken(auth, token)) {
          simpleError(res, 401, "Unauthorized.");
          return;
        }
        const method = req.method ?? "";
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const pathname = url.pathname;

        if (method === "GET" && pathname === "/v1/health") {
          const body = JSON.stringify({ ok: true, protocol: DAEMON_PROTOCOL, pid: process.pid });
          res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
          res.end(body);
          return;
        }
        if (method === "GET" && pathname === "/v1/sessions") {
          const list = [...sessions.values()].filter((s) => !s.ended).map(sessionInfo);
          const body = JSON.stringify({ sessions: list });
          res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
          res.end(body);
          return;
        }
        if (method === "POST" && pathname === "/v1/attach") {
          const body = await readJson(req);
          await attachSession(body, res);
          return;
        }
        const eventsMatch = /^\/v1\/sessions\/([^/]+)\/events$/.exec(pathname);
        if (method === "GET" && eventsMatch) {
          const id = decodeURIComponent(eventsMatch[1] ?? "");
          const s = sessions.get(id);
          if (!s || s.ended) {
            simpleError(res, 404, "That background session is no longer running.");
            return;
          }
          const clientId = url.searchParams.get("client") ?? "";
          const client = s.clients.get(clientId);
          if (!client) {
            simpleError(res, 404, "Unknown client.");
            return;
          }
          const afterRaw = Number(url.searchParams.get("after") ?? "0");
          const after = Number.isFinite(afterRaw) && afterRaw >= 0 ? afterRaw : 0;
          res.writeHead(200, {
            "content-type": "application/x-ndjson; charset=utf-8",
            "cache-control": "no-cache",
            connection: "keep-alive",
          });
          for (const event of s.log) {
            if (event.seq > after) writeLine(res, event);
          }
          writeLine(res, { type: "synced", seq: s.seq });
          const sub: Subscriber = { res, lastSeq: s.seq, closed: false };
          s.subscribers.add(sub);
          client.streams.add(res);
          if (client.connectTimer !== undefined) clearTimeout(client.connectTimer);
          client.connectTimer = undefined;
          res.on("close", () => closeSubscriber(s, sub));
          res.on("error", () => closeSubscriber(s, sub));
          return;
        }
        const inputMatch = /^\/v1\/clients\/([^/]+)\/input$/.exec(pathname);
        if (method === "POST" && inputMatch) {
          const clientId = decodeURIComponent(inputMatch[1] ?? "");
          const entry = clients.get(clientId);
          const s = entry !== undefined ? sessions.get(entry.sessionId) : undefined;
          if (entry === undefined || s === undefined || s.ended) {
            simpleError(res, 404, "That client is no longer attached.");
            return;
          }
          const msg = await readJson(req);
          routeInput(entry.client, s.id, msg);
          const body = JSON.stringify({ ok: true });
          res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
          res.end(body);
          return;
        }
        const stopMatch = /^\/v1\/sessions\/([^/]+)\/stop$/.exec(pathname);
        if (method === "POST" && stopMatch) {
          const id = decodeURIComponent(stopMatch[1] ?? "");
          const s = sessions.get(id);
          if (!s || s.ended) {
            simpleError(res, 404, "That background session is no longer running.");
            return;
          }
          await stopWorker(s);
          const body = JSON.stringify({ ok: true });
          res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
          res.end(body);
          return;
        }
        simpleError(res, 404, "Not found.");
      } catch (err) {
        if (!res.headersSent) simpleError(res, 400, err instanceof Error ? err.message : String(err));
        else res.end();
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await cleanupFiles();
    throw new Error("Could not determine the daemon port.");
  }
  info = {
    protocol: DAEMON_PROTOCOL,
    pid: process.pid,
    port: address.port,
    token,
    startedAt,
    runtime: runtime.mode,
    entry: cliEntry,
  };
  await writeDaemonInfo(files.info, info);

  const onSignal = (): void => {
    void shutdown(0);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  process.on("SIGHUP", onSignal);
  scheduleIdleExit();
}

function safeToken(auth: string, token: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (match === null) return false;
  return sameToken(match[1] ?? "", token);
}

export async function readDaemonInfo(env: NodeJS.ProcessEnv = process.env): Promise<DaemonInfo | null> {
  const paths = getConfigPaths(env);
  const file = path.join(paths.home, DAEMON_FILE);
  try {
    const raw = await fsp.readFile(file, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const obj = parsed as Record<string, unknown>;
    if (
      typeof obj.pid !== "number" ||
      typeof obj.port !== "number" ||
      typeof obj.token !== "string" ||
      obj.token.length === 0 ||
      typeof obj.startedAt !== "string"
    ) {
      return null;
    }
    const runtime = obj.runtime === "node" || obj.runtime === "standalone" ? obj.runtime : undefined;
    const entry = typeof obj.entry === "string" && obj.entry.length > 0 ? obj.entry : undefined;
    return {
      protocol: typeof obj.protocol === "number" ? obj.protocol : 1,
      pid: obj.pid,
      port: obj.port,
      token: obj.token,
      startedAt: obj.startedAt,
      ...(runtime !== undefined ? { runtime } : {}),
      ...(entry !== undefined ? { entry } : {}),
    };
  } catch {
    return null;
  }
}

async function writeDaemonInfo(file: string, info: DaemonInfo): Promise<void> {
  const tmp = file + "." + process.pid + ".tmp";
  await fsp.writeFile(tmp, JSON.stringify(info), { encoding: "utf8", mode: 0o600 });
  await fsp.rename(tmp, file);
  try {
    await fsp.chmod(file, 0o600);
  } catch {
    /* Windows does not have POSIX modes */
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function acquireLock(lockFile: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const handle = await fsp.open(lockFile, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, startedAt: nowIso() }));
      await handle.close();
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Windows reports EPERM, not EEXIST, while a removed lock is still being deleted.
      if (code === "EPERM" && process.platform === "win32" && attempt < 5) {
        await new Promise((resolve) => setTimeout(resolve, 60));
        continue;
      }
      if (code !== "EEXIST") throw err;
    }
    const raw = await fsp.readFile(lockFile, "utf8").catch(() => "");
    let pid = 0;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object") pid = Number((parsed as Record<string, unknown>).pid) || 0;
    } catch {
      /* corrupt lock */
    }
    if (pidAlive(pid) && pid !== process.pid) {
      // Another daemon is starting or running. Give it a moment to publish its file.
      const deadline = Date.now() + 4_000;
      while (Date.now() < deadline) {
        const info = await readDaemonInfo(env);
        if (info !== null && info.pid === pid && (await pingDaemon(info))) return false;
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
      // The lock owner is alive but not answering: leave it alone rather than
      // starting a second daemon behind its back.
      return false;
    }
    // Stale lock from a dead process: remove and try again.
    await fsp.unlink(lockFile).catch(() => {});
  }
  const info = await readDaemonInfo(env);
  if (info !== null && (await pingDaemon(info))) return false;
  throw new Error("Could not acquire the background daemon lock.");
}

export function pingDaemon(info: DaemonInfo, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const req = http.request(
      {
        host: "127.0.0.1",
        port: info.port,
        path: "/v1/health",
        method: "GET",
        headers: { authorization: "Bearer " + info.token },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.on("end", () => done(res.statusCode === 200));
        res.on("error", () => done(false));
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      done(false);
    }, timeoutMs);
    timer.unref?.();
    req.on("error", () => done(false));
    req.on("timeout", () => {
      req.destroy();
      done(false);
    });
    req.end();
  });
}

/** True when a live daemon was started by the same CLI mode and entry. */
export function daemonMatches(
  info: DaemonInfo,
  runtime: Pick<CliRuntimeInfo, "mode" | "entry">,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (info.runtime === undefined || info.entry === undefined) return false;
  if (info.runtime !== runtime.mode) return false;
  if (runtime.entry.length === 0) return false;
  return sameExecutablePath(info.entry, runtime.entry, platform);
}

/** The daemon at the saved address, if it is still answering. */
export async function liveDaemon(env: NodeJS.ProcessEnv = process.env): Promise<DaemonInfo | null> {
  const info = await readDaemonInfo(env);
  if (info !== null && (await pingDaemon(info))) return info;
  return null;
}

/**
 * Return the running daemon, starting a detached one if needed. Returns null
 * when `RAPTOR_NO_DAEMON=1`, an incompatible older daemon is running, or the
 * daemon could not be reached.
 */
export async function ensureDaemon(env: NodeJS.ProcessEnv = process.env, cliEntry?: string): Promise<DaemonInfo | null> {
  if (envVar(env, "NO_DAEMON") === "1") return null;
  const runtime = cliRuntimeFromEntry(cliEntry);
  if (runtime.entry.length === 0) return null;
  const existing = await liveDaemon(env);
  if (existing !== null) return daemonMatches(existing, runtime) ? existing : null;
  try {
    const child = spawn(runtime.command, cliExecArgs(["--daemon"], runtime), {
      cwd: process.cwd(),
      env: { ...env },
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    return null;
  }
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const info = await liveDaemon(env);
    if (info !== null) return daemonMatches(info, runtime) ? info : null;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  return null;
}

async function daemonJson<T>(
  info: DaemonInfo,
  method: "GET" | "POST",
  pathname: string,
  body?: Record<string, unknown>,
  timeoutMs = 15_000,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch("http://127.0.0.1:" + info.port + pathname, {
      method,
      headers: {
        authorization: "Bearer " + info.token,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error("Could not reach the background daemon: " + (err instanceof Error ? err.message : String(err)));
  }
  const text = await res.text();
  let parsed: unknown = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const message =
      parsed !== null && typeof parsed === "object" && typeof (parsed as Record<string, unknown>).error === "string"
        ? String((parsed as Record<string, unknown>).error)
        : "The background daemon refused the request (" + res.status + ").";
    throw new Error(message);
  }
  return parsed as T;
}

export interface DaemonAttachRequest {
  sessionId?: string;
  cwd?: string;
  resume?: string;
  continue?: boolean;
  args?: string[];
}

export interface DaemonAttachResponse {
  clientId: string;
  session: DaemonSessionInfo;
  seq: number;
}

export async function daemonListSessions(info: DaemonInfo): Promise<DaemonSessionInfo[]> {
  const body = await daemonJson<{ sessions?: DaemonSessionInfo[] }>(info, "GET", "/v1/sessions");
  return Array.isArray(body.sessions) ? body.sessions : [];
}

export async function daemonAttach(info: DaemonInfo, request: DaemonAttachRequest): Promise<DaemonAttachResponse> {
  const body = await daemonJson<DaemonAttachResponse>(info, "POST", "/v1/attach", {
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    ...(request.cwd ? { cwd: request.cwd } : {}),
    ...(request.resume ? { resume: request.resume } : {}),
    ...(request.continue === true ? { continue: true } : {}),
    ...(request.args && request.args.length > 0 ? { args: request.args } : {}),
  });
  if (typeof body.clientId !== "string" || body.session === undefined || typeof body.session.id !== "string") {
    throw new Error("The background daemon returned an invalid attach response.");
  }
  return body;
}

export async function daemonSendInput(info: DaemonInfo, clientId: string, message: Record<string, unknown>): Promise<void> {
  await daemonJson<{ ok?: boolean }>(info, "POST", "/v1/clients/" + encodeURIComponent(clientId) + "/input", message);
}

export async function daemonStopSession(info: DaemonInfo, sessionId: string): Promise<void> {
  await daemonJson<{ ok?: boolean }>(info, "POST", "/v1/sessions/" + encodeURIComponent(sessionId) + "/stop", {});
}

export interface DaemonEventStreamOptions {
  signal?: AbortSignal;
  onEvent: (event: BridgeEvent) => void;
  onError?: (error: Error) => void;
  onClose?: () => void;
}

export interface DaemonEventStream {
  close(): void;
  done: Promise<void>;
}

/** Stream replayed and live events for an attached session, one JSON object per line. */
export function openDaemonEvents(
  info: DaemonInfo,
  sessionId: string,
  clientId: string,
  after: number,
  options: DaemonEventStreamOptions,
): DaemonEventStream {
  let req: http.ClientRequest | null = null;
  let res: http.IncomingMessage | null = null;
  let finished = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const finish = (err?: Error): void => {
    if (finished) return;
    finished = true;
    options.signal?.removeEventListener("abort", abort);
    if (err !== undefined) options.onError?.(err);
    try {
      res?.destroy();
    } catch {
      /* noop */
    }
    options.onClose?.();
    resolveDone();
  };
  const abort = (): void => {
    if (finished) return;
    try {
      req?.destroy();
    } catch {
      /* noop */
    }
    finish();
  };
  const pathname =
    "/v1/sessions/" +
    encodeURIComponent(sessionId) +
    "/events?client=" +
    encodeURIComponent(clientId) +
    "&after=" +
    encodeURIComponent(String(after));
  req = http.request(
    {
      host: "127.0.0.1",
      port: info.port,
      path: pathname,
      method: "GET",
      headers: { authorization: "Bearer " + info.token, accept: "application/x-ndjson" },
    },
    (response) => {
      res = response;
      if (response.statusCode !== 200) {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        const fail = (): void => {
          let message = "The background daemon refused the event stream (" + response.statusCode + ").";
          try {
            const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (parsed !== null && typeof parsed === "object" && typeof (parsed as Record<string, unknown>).error === "string") {
              message = String((parsed as Record<string, unknown>).error);
            }
          } catch {
            /* keep the generic message */
          }
          finish(new Error(message));
        };
        response.on("end", fail);
        response.on("error", fail);
        return;
      }
      const lines = createInterface({ input: response, crlfDelay: Infinity });
      lines.on("line", (line) => {
        if (line.trim().length === 0) return;
        try {
          const parsed: unknown = JSON.parse(line);
          if (
            parsed !== null &&
            typeof parsed === "object" &&
            !Array.isArray(parsed) &&
            typeof (parsed as Record<string, unknown>).type === "string"
          ) {
            options.onEvent(parsed as BridgeEvent);
          }
        } catch {
          /* ignore a malformed line */
        }
      });
      lines.on("close", () => finish());
      response.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
      response.on("aborted", () => finish(new Error("The background session stream was interrupted.")));
    },
  );
  req.on("error", (err) => finish(err));
  if (options.signal?.aborted) abort();
  else options.signal?.addEventListener("abort", abort, { once: true });
  req.end();
  return { close: abort, done };
}
