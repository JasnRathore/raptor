import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { startFakeClaude, type FakeTurn } from "./fake-claude.js";
import {
  daemonAttach,
  daemonListSessions,
  daemonSendInput,
  daemonStopSession,
  ensureDaemon,
  liveDaemon,
  openDaemonEvents,
  readDaemonInfo,
  type BridgeEvent,
  type DaemonInfo,
} from "../src/daemon.js";

const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const F = "```";
type Event = { type: string } & Record<string, any>;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitUntil(check: () => Promise<boolean> | boolean, timeoutMs = 8000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what);
    await delay(40);
  }
}

interface Harness {
  fake: Awaited<ReturnType<typeof startFakeClaude>>;
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  spawnClient: (args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => ClientProcess;
  cleanup: () => Promise<void>;
}

async function harness(turns: FakeTurn[], options: { sessionKey?: string | null; daemon?: boolean } = {}): Promise<Harness> {
  const fake = await startFakeClaude(turns, options.sessionKey === null ? { sessionKeys: [] } : {});
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "daemon-home-"));
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "daemon-work-"));
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|CLAUDE|CODEMODE_|RAPTOR_)/i.test(k)));
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    RAPTOR_HOME: home,
    RAPTOR_TEST: "1",
    NODE_ENV: "test",
    RAPTOR_NOTIFY: "off",
    RAPTOR_DAEMON_IDLE_MS: "250",
    CLAUDE_BASE_URL: fake.url,
    ...(options.sessionKey === null ? {} : { CLAUDE_SESSION_KEY: options.sessionKey ?? "sk-ant-sid01-test" }),
  };
  const children = new Set<ChildProcessWithoutNullStreams>();
  const spawnClient = (args: string[], overrides: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): ClientProcess => {
    const child = spawn(process.execPath, [cliPath, "--client", ...args], {
      cwd: overrides.cwd ?? cwd,
      env: { ...env, ...overrides.env },
      windowsHide: true,
    });
    children.add(child);
    child.on("close", () => children.delete(child));
    return new ClientProcess(child);
  };
  const cleanup = async () => {
    for (const child of children) {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
    const info = await readDaemonInfo(env);
    if (info !== null) {
      try {
        process.kill(info.pid);
      } catch {
        /* already gone */
      }
    }
    await delay(150);
    await fake.close().catch(() => {});
    await fsp.rm(home, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(cwd, { recursive: true, force: true }).catch(() => {});
  };
  return { fake, home, cwd, env, spawnClient, cleanup };
}

/** Spawns `raptor --client` and collects its stdio. */
class ClientProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly events: Event[] = [];
  private readonly consumed = new Set<Event>();
  stderr = "";
  readonly exited: Promise<number | null>;
  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    createInterface({ input: child.stdout }).on("line", (line) => {
      try {
        this.events.push(JSON.parse(line) as Event);
      } catch {
        /* ignore non-JSON output */
      }
    });
    child.stderr.on("data", (chunk) => {
      this.stderr += String(chunk);
    });
    this.exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  }
  send(message: object): void {
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }
  endStdin(): void {
    this.child.stdin.end();
  }
  async next(type: string, predicate: (event: Event) => boolean = () => true, timeoutMs = 15000): Promise<Event> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      for (const event of this.events) {
        if (this.consumed.has(event)) continue;
        if (event.type === type && predicate(event)) {
          this.consumed.add(event);
          return event;
        }
      }
      if (Date.now() > deadline) {
        throw new Error("Timed out waiting for " + type + ". Events: " + JSON.stringify(this.events) + " stderr: " + this.stderr);
      }
      await delay(30);
    }
  }
  deltaText(): string {
    return this.events.filter((e) => e.type === "delta").map((e) => String(e.text)).join("");
  }
}

function captureCli(harness: Harness, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliPath, ...args], { cwd: harness.cwd, env: harness.env, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

interface Collector {
  events: Event[];
  stream: ReturnType<typeof openDaemonEvents>;
  closed: Promise<void>;
  next: (type: string, predicate?: (event: BridgeEvent) => boolean, timeoutMs?: number) => Promise<BridgeEvent>;
}

function collect(info: DaemonInfo, sessionId: string, clientId: string): Collector {
  const events: Event[] = [];
  const consumed = new Set<Event>();
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const collector: Collector = {
    events,
    stream: { close: () => {}, done: Promise.resolve() },
    closed,
    async next(type, predicate = () => true, timeoutMs = 15000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        for (const event of events) {
          if (consumed.has(event)) continue;
          if (event.type === type && predicate(event)) {
            consumed.add(event);
            return event;
          }
        }
        if (Date.now() > deadline) throw new Error("Timed out waiting for " + type + " in events " + JSON.stringify(events));
        await delay(30);
      }
    },
  };
  const stream = openDaemonEvents(info, sessionId, clientId, 0, {
    onEvent: (event) => events.push(event as Event),
    onClose: () => resolveClosed(),
  });
  collector.stream = stream;
  return collector;
}

describe("background session daemon", () => {
  it("auto-starts, survives client detach, replays on resume attach, and stops explicitly", async () => {
    const h = await harness([{ text: "Hello from the daemon." }]);
    try {
      const first = h.spawnClient([]);
      await first.next("synced");
      await first.next("idle");
      first.send({ type: "submit", text: "Say hi" });
      await first.next("textEnd");
      assert.ok(first.deltaText().includes("Hello from the daemon."));
      await first.next("idle");
      first.endStdin();
      assert.equal(await first.exited, 0, first.stderr);

      const info = await liveDaemon(h.env);
      assert.ok(info, "daemon should still be running with the session");
      const sessions = await daemonListSessions(info);
      assert.equal(sessions.length, 1);
      const session = sessions[0]!;
      assert.equal(session.busy, false);
      assert.equal(session.title, "Say hi");
      assert.ok(session.savedId, "worker should have saved a session id");

      // Resuming the saved id reattaches to the running worker instead of creating a duplicate.
      const second = h.spawnClient(["--resume", String(session.savedId)]);
      await second.next("synced");
      assert.ok(second.deltaText().includes("Hello from the daemon."));
      assert.equal(second.events.some((e) => e.type === "user" && e.text === "Say hi"), true);
      assert.equal((await daemonListSessions(info)).length, 1);

      second.send({ type: "stop" });
      await second.next("exit");
      assert.equal(await second.exited, 0, second.stderr);

      await waitUntil(async () => (await liveDaemon(h.env)) === null, 7000, "daemon idle exit");
      const listed = await captureCli(h, ["--daemon-list"]);
      assert.equal(listed.code, 0, listed.stderr);
      assert.deepEqual(JSON.parse(listed.stdout), { daemon: false, sessions: [] });
      assert.equal(h.fake.completions().length, 1);
    } finally {
      await h.cleanup();
    }
  });

  it("keeps a running worker going while no client is attached", async () => {
    const reply = "a long reply that keeps streaming".replace(/ /g, "");
    const h = await harness([{ text: reply, textChunkSize: 3, delayMs: 50 }]);
    try {
      const first = h.spawnClient([]);
      await first.next("synced");
      await first.next("idle");
      first.send({ type: "submit", text: "Long task" });
      await first.next("delta");
      first.endStdin();
      assert.equal(await first.exited, 0, first.stderr);

      const info = await liveDaemon(h.env);
      assert.ok(info, "daemon should stay up for the running worker");
      const afterDetach = await daemonListSessions(info);
      assert.equal(afterDetach.length, 1);
      assert.equal(afterDetach[0]!.busy, true, "the turn should still be running after detaching");
      await waitUntil(async () => {
        const list = await daemonListSessions(info);
        return list.length === 1 && !list[0]!.busy;
      }, 10000, "turn completion without clients");
      assert.equal(h.fake.completions().length, 1);

      const second = h.spawnClient(["--daemon-session", afterDetach[0]!.id]);
      await second.next("synced");
      assert.equal(second.deltaText(), reply);
      assert.equal(second.events.some((e) => e.type === "user" && e.text === "Long task"), true);
      second.endStdin();
      assert.equal(await second.exited, 0, second.stderr);
      await daemonStopSession(info, afterDetach[0]!.id);
      await waitUntil(async () => (await liveDaemon(h.env)) === null, 7000, "daemon idle exit");
    } finally {
      await h.cleanup();
    }
  });

  it("translates request and completion ids per client so colliding ids do not leak", async () => {
    const h = await harness([{ text: "unused" }]);
    try {
      const info = await ensureDaemon(h.env, cliPath);
      assert.ok(info, "daemon should start on demand");
      const a = await daemonAttach(info, { cwd: h.cwd });
      const b = await daemonAttach(info, { cwd: h.cwd, sessionId: a.session.id });
      const ca = collect(info, a.session.id, a.clientId);
      const cb = collect(info, a.session.id, b.clientId);
      await ca.next("synced");
      await cb.next("synced");
      await ca.next("idle");
      await cb.next("idle");

      await Promise.all([
        daemonSendInput(info, a.clientId, { type: "request", id: 5, method: "catalog" }),
        daemonSendInput(info, b.clientId, { type: "request", id: 9, method: "changes" }),
        daemonSendInput(info, a.clientId, { type: "complete", id: 7, line: "/comp" }),
        daemonSendInput(info, b.clientId, { type: "complete", id: 7, line: "/comp" }),
      ]);

      const ra = await ca.next("response", (e) => e.id === 5);
      assert.ok(Array.isArray((ra.result as Record<string, unknown>)?.models));
      const rb = await cb.next("response", (e) => e.id === 9);
      assert.equal((rb.result as Record<string, unknown>)?.repository, false);
      assert.equal(ca.events.some((e) => e.type === "response" && e.id === 9), false);
      assert.equal(cb.events.some((e) => e.type === "response" && e.id === 5), false);

      const compa = await ca.next("completion", (e) => e.id === 7);
      const compb = await cb.next("completion", (e) => e.id === 7);
      assert.match(String((compa.result as Record<string, unknown>)?.line), /^\/compact /);
      assert.match(String((compb.result as Record<string, unknown>)?.line), /^\/compact /);
      assert.equal(ca.events.filter((e) => e.type === "completion").length, 1);
      assert.equal(cb.events.filter((e) => e.type === "completion").length, 1);

      // Responses and completions are transient: a later subscribing client does not replay them.
      const c = await daemonAttach(info, { cwd: h.cwd, sessionId: a.session.id });
      const cc = collect(info, a.session.id, c.clientId);
      await cc.next("synced");
      assert.equal(cc.events.some((e) => e.type === "response" || e.type === "completion"), false);

      ca.stream.close();
      cb.stream.close();
      cc.stream.close();
      await daemonStopSession(info, a.session.id);
      await waitUntil(async () => (await liveDaemon(h.env)) === null, 7000, "daemon idle exit");
    } finally {
      await h.cleanup();
    }
  });

  it("preserves attachFiles and pasteImage requests that arrive right before submit", async () => {
    const h = await harness([{ text: "looked" }]);
    try {
      const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "daemon-outside-"));
      const file = path.join(outside, "notes.md");
      await fsp.writeFile(file, "outside notes\n", "utf8");
      try {
        const client = h.spawnClient([]);
        await client.next("synced");
        await client.next("idle");
        client.send({ type: "request", id: 7, method: "attachFiles", params: { paths: [file] } });
        client.send({
          type: "request",
          id: 108,
          method: "pasteImage",
          params: { type: "image/png", data: Buffer.from([137, 80, 78, 71, 0]).toString("base64") },
        });
        client.send({ type: "submit", text: "look at these", attachments: [file] });
        const attachReply = await client.next("response", (e) => e.id === 7);
        assert.equal((attachReply.result as Record<string, unknown>)?.queued, 1);
        await client.next("response", (e) => e.id === 108);
        await client.next("textEnd");
        await client.next("idle");
        const notes = client.events.filter((e) => e.type === "note").map((e) => String(e.text));
        assert.ok(notes.some((text) => text.startsWith("Attached ") && text.includes("notes.md")), JSON.stringify(notes));
        assert.ok(notes.some((text) => text.startsWith("Uploaded ") && text.includes("pasted.png")), JSON.stringify(notes));
        const body = h.fake.completions()[0]!.body as {
          attachments?: Array<{ file_name?: string; extracted_content?: string }>;
          files?: string[];
        };
        const names = (body.attachments ?? []).map((a) => a.file_name);
        assert.ok(names.includes("notes.md"), "missing attached file: " + JSON.stringify(names));
        assert.equal(body.attachments?.find((a) => a.file_name === "notes.md")?.extracted_content, "outside notes\n");
        assert.equal(body.files?.length, 1, "pasted image should upload as a claude.ai file");
        client.send({ type: "stop" });
        await client.next("exit");
        assert.equal(await client.exited, 0, client.stderr);
        await waitUntil(async () => (await liveDaemon(h.env)) === null, 7000, "daemon idle exit");
      } finally {
        await fsp.rm(outside, { recursive: true, force: true });
      }
    } finally {
      await h.cleanup();
    }
  });

  it("keeps a pending approval question alive while detached and answers it after reattaching", async () => {
    const h = await harness([
      { text: `${F}exec\nconst r = await tools.shell.run({ command: "echo hi" });\ntext(r.stdout.trim());\n${F}\n` },
      { text: "All done." },
    ]);
    try {
      const first = h.spawnClient([]);
      await first.next("synced");
      await first.next("idle");
      first.send({ type: "submit", text: "run it" });
      const question = await first.next("question");
      assert.equal(question.kind, "approval");
      assert.equal((question.context as Record<string, unknown>)?.command, "echo hi");
      first.endStdin();
      assert.equal(await first.exited, 0, first.stderr);

      const info = await liveDaemon(h.env);
      assert.ok(info);
      const [session] = await daemonListSessions(info);
      assert.ok(session);
      assert.equal(session.pending, "question");
      assert.equal(session.busy, true);

      const second = h.spawnClient(["--daemon-session", session.id]);
      await second.next("synced");
      await second.next("idle");
      const replayed = second.events.find((e) => e.type === "question");
      assert.ok(replayed, "pending question should be replayed to the reattached client");
      second.send({ type: "answer", id: replayed.id, value: "y" });
      await second.next("exec_result", (e) => e.output === "hi");
      await second.next("textEnd");
      await second.next("idle");
      assert.ok(second.deltaText().includes("All done."));
      second.send({ type: "stop" });
      await second.next("exit");
      assert.equal(await second.exited, 0, second.stderr);
      await waitUntil(async () => (await liveDaemon(h.env)) === null, 7000, "daemon idle exit");
    } finally {
      await h.cleanup();
    }
  });

  it("forwards input written before the subscribe handshake even when stdin closes immediately", async () => {
    const h = await harness([{ text: "Early reply." }]);
    try {
      const client = h.spawnClient([]);
      client.send({ type: "submit", text: "Early message" });
      client.endStdin();
      assert.equal(await client.exited, 0, client.stderr);
      await waitUntil(async () => {
        if (h.fake.completions().length !== 1) return false;
        const info = await liveDaemon(h.env);
        if (info === null) return false;
        const list = await daemonListSessions(info);
        return list.length === 1 && !list[0]!.busy;
      }, 8000, "early message turn completion");
      const info = await liveDaemon(h.env);
      assert.ok(info);
      const [session] = await daemonListSessions(info);
      assert.ok(session);
      assert.equal(h.fake.completions().length, 1);

      const reopened = h.spawnClient(["--daemon-session", session.id]);
      await reopened.next("synced");
      assert.ok(reopened.deltaText().includes("Early reply."));
      reopened.send({ type: "stop" });
      await reopened.next("exit");
      assert.equal(await reopened.exited, 0, reopened.stderr);
      await waitUntil(async () => (await liveDaemon(h.env)) === null, 7000, "daemon idle exit");
    } finally {
      await h.cleanup();
    }
  });

  it("falls back to a foreground bridge when the daemon is disabled", async () => {
    const h = await harness([{ text: "inline" }]);
    try {
      const client = h.spawnClient([], { env: { RAPTOR_NO_DAEMON: "1" } });
      await client.next("hello");
      await client.next("idle");
      client.send({ type: "submit", text: "hi" });
      await client.next("textEnd");
      assert.ok(client.deltaText().includes("inline"));
      await client.next("idle");
      client.send({ type: "submit", text: "/exit", silent: true });
      await client.next("closed");
      assert.equal(await client.exited, 0, client.stderr);
      const listed = await captureCli(h, ["--daemon-list"]);
      assert.deepEqual(JSON.parse(listed.stdout), { daemon: false, sessions: [] });
    } finally {
      await h.cleanup();
    }
  });
});
