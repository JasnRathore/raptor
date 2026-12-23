/**
 * Lightweight desktop/TUI client proxy: attaches to (or creates) a background
 * daemon session, forwards JSON-line input to it in order, and streams the
 * session's replayed and live events to stdout. When stdin closes the proxy
 * detaches without stopping the worker so the session keeps running.
 */
import { envVar } from "./env.js";
import { createInterface } from "node:readline";
import {
  daemonAttach,
  daemonSendInput,
  ensureDaemon,
  openDaemonEvents,
  type BridgeEvent,
  type DaemonAttachResponse,
  type DaemonInfo,
} from "./daemon.js";

export type ClientProxyOutcome = "done" | "fallback";

export interface ParsedClientArgs {
  daemonSession?: string;
  resume?: string;
  continue: boolean;
  /** Remaining CLI arguments forwarded to a newly created worker. */
  args: string[];
}

/** Split client-proxy flags from the worker arguments that follow them. */
export function parseClientArgs(args: readonly string[]): ParsedClientArgs {
  const out: ParsedClientArgs = { continue: false, args: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--daemon-session" && i + 1 < args.length) {
      out.daemonSession = args[++i] ?? undefined;
      continue;
    }
    if (arg === "--resume" || arg === "-r") {
      if (i + 1 < args.length) out.resume = args[++i] ?? undefined;
      continue;
    }
    if (arg === "--continue" || arg === "-c") {
      out.continue = true;
      continue;
    }
    out.args.push(arg);
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function runClientProxy(args: string[]): Promise<ClientProxyOutcome> {
  const env = process.env;
  if (envVar(env, "NO_DAEMON") === "1") return "fallback";
  const info: DaemonInfo | null = await ensureDaemon(env, process.argv[1] ?? "");
  if (info === null) return "fallback";
  const parsed = parseClientArgs(args);

  const baseRequest = {
    cwd: process.cwd(),
    ...(parsed.resume !== undefined && parsed.resume.length > 0 ? { resume: parsed.resume } : {}),
    ...(parsed.continue ? { continue: true } : {}),
    ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
  };
  let attach: DaemonAttachResponse;
  try {
    attach = await daemonAttach(info, {
      ...baseRequest,
      ...(parsed.daemonSession !== undefined && parsed.daemonSession.length > 0
        ? { sessionId: parsed.daemonSession }
        : {}),
    });
  } catch (err) {
    // The discovered background session may have ended meanwhile; resume the
    // saved transcript (or the workspace's running session) instead.
    if (parsed.daemonSession !== undefined && parsed.daemonSession.length > 0 && (parsed.resume !== undefined || parsed.continue)) {
      try {
        attach = await daemonAttach(info, baseRequest);
      } catch (retryErr) {
        process.stderr.write("raptor: " + (retryErr instanceof Error ? retryErr.message : String(retryErr)) + "\n");
        process.exitCode = 1;
        return "done";
      }
    } else {
      process.stderr.write("raptor: " + (err instanceof Error ? err.message : String(err)) + "\n");
      process.exitCode = 1;
      return "done";
    }
  }

  const writeEvent = (event: BridgeEvent): void => {
    try {
      process.stdout.write(JSON.stringify(event) + "\n");
    } catch {
      /* the parent went away */
    }
  };
  const writeError = (message: string): void => {
    try {
      process.stderr.write("raptor: " + message + "\n");
    } catch {
      /* the parent went away */
    }
  };

  let ready = false;
  let closing = false;
  let inputEnded = false;
  const buffered: string[] = [];
  let inputChain: Promise<void> = Promise.resolve();
  let stream: ReturnType<typeof openDaemonEvents> | null = null;
  let rl: ReturnType<typeof createInterface> | null = null;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const finish = (): void => {
    if (closing) return;
    closing = true;
    try {
      rl?.close();
    } catch {
      /* already closed */
    }
    try {
      process.stdin.destroy();
    } catch {
      /* already gone */
    }
    stream?.close();
    void inputChain.then(
      () => resolveDone(),
      () => resolveDone(),
    );
  };

  const sendLine = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsedLine: unknown;
    try {
      parsedLine = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(parsedLine)) return;
    const message = parsedLine;
    inputChain = inputChain
      .then(async () => {
        if (closing) return;
        try {
          await daemonSendInput(info, attach.clientId, message);
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          if (message.type === "request" && typeof message.id === "number") {
            writeEvent({ type: "response", id: message.id, error: text });
          } else if (message.type === "complete" && typeof message.id === "number") {
            writeEvent({ type: "completion", id: message.id, result: null });
          }
          if (!closing) writeError(text);
        }
      })
      .catch(() => {});
  };

  const forward = (line: string): void => {
    if (ready) sendLine(line);
    else buffered.push(line);
  };

  stream = openDaemonEvents(info, attach.session.id, attach.clientId, 0, {
    onEvent: (event) => {
      writeEvent(event);
      if (event.type === "synced" && !ready) {
        ready = true;
        const queued = buffered.splice(0);
        for (const line of queued) sendLine(line);
        // Let queued inputs reach the daemon before detaching on an early stdin close.
        if (inputEnded) void inputChain.then(() => { if (!closing) finish(); });
      }
      if (event.type === "exit") {
        // The worker ended (including an explicit stop); let stdin go and shut down.
        inputEnded = true;
      }
    },
    onError: (err) => {
      if (!closing) writeError(err.message);
    },
    onClose: () => {
      inputEnded = true;
      if (!closing) finish();
    },
  });

  rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => forward(line));
  rl.on("close", () => {
    inputEnded = true;
    if (!ready) return; // finish after the replay/synced handshake
    if (closing) return;
    // Give already-queued inputs a chance to reach the daemon, then detach.
    void inputChain.then(() => {
      if (!closing) finish();
    });
  });

  const onSignal = (): void => {
    finish();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  await done;
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  return "done";
}
