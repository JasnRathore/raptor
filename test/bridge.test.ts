import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { startFakeClaude, type FakeTurn } from "./fake-claude.js";

const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const F = "```";
type Event = { type: string } & Record<string, any>;

interface BridgeOptions {
  sessionKeys?: string[];
  sessionKey?: string | null;
  accounts?: Record<string, string>;
  args?: string[];
  setup?: (home: string, cwd: string) => Promise<void>;
}

async function startBridge(script: FakeTurn[], opts: BridgeOptions = {}) {
  const fake = await startFakeClaude(script, opts.sessionKeys ? { sessionKeys: opts.sessionKeys } : {});
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "bridge-home-"));
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "bridge-work-"));
  if (opts.accounts !== undefined) {
    await fsp.writeFile(path.join(home, "config.json"), JSON.stringify({ accounts: opts.accounts }), "utf8");
  }
  await opts.setup?.(home, cwd);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(ANTHROPIC_|CLAUDE|CODEMODE_|RAPTOR_)/i.test(k)));
  const sessionKey = opts.sessionKey === undefined ? "sk-ant-sid01-test" : opts.sessionKey;
  const child = spawn(process.execPath, [cliPath, "--bridge", ...(opts.args ?? [])], {
    cwd,
    env: {
      ...env, RAPTOR_HOME: home, RAPTOR_NOTIFY: "off", RAPTOR_TEST: "1", NODE_ENV: "test", CLAUDE_BASE_URL: fake.url,
      ...(sessionKey ? { CLAUDE_SESSION_KEY: sessionKey } : {}),
    },
    windowsHide: true,
  });
  const events: Event[] = [];
  let seen = 0;
  let wake = () => {};
  createInterface({ input: child.stdout }).on("line", (line) => {
    events.push(JSON.parse(line) as Event);
    wake();
  });
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  return {
    cwd,
    home,
    fake,
    events,
    child,
    exited,
    send: (message: object) => child.stdin.write(JSON.stringify(message) + "\n"),
    /** The next unread event of this type. */
    async next(type: string): Promise<Event> {
      const deadline = Date.now() + 20_000;
      for (;;) {
        while (seen < events.length) {
          const event = events[seen++]!;
          if (event.type === type) return event;
        }
        assert.ok(Date.now() < deadline, "timed out waiting for " + type + ": " + JSON.stringify(events));
        await new Promise<void>((resolve) => {
          wake = resolve;
          setTimeout(resolve, 100);
        });
      }
    },
    async stop() {
      child.kill();
      await fake.close();
    },
  };
}

describe("desktop bridge", () => {
  it("runs a turn with a shell approval, steering data and catalog, then exits on /exit", async () => {
    const bridge = await startBridge([
      { text: `${F}exec\nconst r = await tools.shell.run({ command: "echo hi" });\ntext(r.stdout.trim());\n${F}\n` },
      { text: "All **done**." },
    ]);
    try {
      await bridge.next("idle");
      const catalog = await bridge.next("catalog");
      assert.ok(catalog.models.length > 0);
      assert.deepEqual(catalog.accounts, []);
      assert.equal(catalog.account, "");
      assert.ok(!JSON.stringify(bridge.events).includes("sk-ant-sid01-test"));

      bridge.send({ type: "complete", id: 7, line: "/comp" });
      assert.equal((await bridge.next("completion")).result.line, "/compact ");

      bridge.send({ type: "submit", text: "say hi" });
      const question = await bridge.next("question");
      assert.equal(question.kind, "approval");
      assert.equal(question.context.command, "echo hi");
      bridge.send({ type: "answer", id: question.id, value: "y" });
      assert.equal((await bridge.next("exec_result")).output, "hi");
      assert.equal((await bridge.next("delta")).text.startsWith("All"), true);
      assert.equal((await bridge.next("summary")).requests, 2);
      await bridge.next("idle");

      bridge.send({ type: "submit", text: "/exit", silent: true });
      await bridge.next("closed");
      assert.equal(await bridge.exited, 0);
    } finally {
      await bridge.stop();
    }
  });

  it("asks the desktop to sign in in-app with the login url when no session is saved", async () => {
    const bridge = await startBridge([{ text: "ok" }], { sessionKey: null });
    try {
      const login = await bridge.next("question");
      assert.equal(login.kind, "secret");
      assert.equal(login.prompt, "Sign in to claude.ai");
      assert.equal(login.cancellable, true);
      assert.deepEqual(login.context, { type: "login", url: new URL("/login", bridge.fake.url).href });

      bridge.send({ type: "answer", id: login.id, value: "sk-ant-sid01-test" });
      const save = await bridge.next("question");
      assert.equal(save.kind, "confirm");
      bridge.send({ type: "answer", id: save.id, value: "n" });
      const catalog = await bridge.next("catalog");
      assert.equal(catalog.account, "");
      assert.deepEqual(catalog.accounts, []);
      assert.ok(catalog.models.length > 0);
    } finally {
      await bridge.stop();
    }
  });

  it("attaches a pasted image to the next message", async () => {
    const bridge = await startBridge([{ text: "seen" }]);
    try {
      await bridge.next("idle");
      bridge.send({ type: "request", id: 7, method: "pasteImage", params: { type: "image/png", data: Buffer.from([137, 80, 78, 71, 0]).toString("base64") } });
      bridge.send({ type: "submit", text: "look" });
      let note = await bridge.next("note");
      while (!note.text.startsWith("Uploaded ")) note = await bridge.next("note");
      assert.match(note.text, /pasted\.png \(image\/png/);
      await bridge.next("idle");
    } finally {
      await bridge.stop();
    }
  });

  it("attaches files outside the workspace to the next message and echoes them", async () => {
    const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "bridge-outside-"));
    const file = path.join(outside, "notes.md");
    await fsp.writeFile(file, "outside notes\n", "utf8");
    const bridge = await startBridge([{ text: "read it" }]);
    try {
      await bridge.next("idle");
      // Both messages are sent together; the attachment request is handled
      // synchronously before the submit line is read.
      bridge.send({ type: "request", id: 7, method: "attachFiles", params: { paths: [file] } });
      bridge.send({ type: "submit", text: "look at this", attachments: [file] });
      const user = await bridge.next("user");
      assert.equal(user.text, "look at this");
      assert.deepEqual(user.attachments, [file]);
      let note = await bridge.next("note");
      while (!note.text.startsWith("Attached ")) note = await bridge.next("note");
      assert.ok(note.text.startsWith("Attached "), note.text);
      assert.ok(note.text.endsWith("notes.md (document, 1 line, 14 B)"), note.text);
      await bridge.next("idle");
      const body = bridge.fake.completions()[0]!.body;
      assert.deepEqual(body.attachments, [
        {
          file_name: "notes.md",
          file_type: "text/markdown",
          file_size: 14,
          extracted_content: "outside notes\n",
        },
      ]);
      assert.deepEqual(body.files, []);
    } finally {
      await bridge.stop();
      await fsp.rm(outside, { recursive: true, force: true });
    }
  });

  it("reads a saved session's transcript without attaching to it", async () => {
    const bridge = await startBridge([{ text: "unused" }]);
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      const id = "20260101-000000-abcd";
      const file = path.join(bridge.home, "sessions", id + ".jsonl");
      await fsp.mkdir(path.dirname(file), { recursive: true });
      const lines = [
        { type: "session", v: 1, id, workspace: bridge.cwd, createdAt: "2026-01-01T00:00:00.000Z", model: "m" },
        { type: "user", text: "hello", at: "2026-01-01T00:00:01.000Z" },
        { type: "assistant", text: "hi", at: "2026-01-01T00:00:02.000Z" },
        { type: "permissions", mode: "ask", allShell: false, allWrites: false, prefixes: [], at: "2026-01-01T00:00:03.000Z" },
      ];
      await fsp.writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
      bridge.send({ type: "request", id: 9, method: "transcript", params: { id } });
      const response = await bridge.next("response");
      assert.equal(response.id, 9);
      assert.equal(response.result.id, id);
      assert.equal(response.result.mode, "ask");
      assert.deepEqual(response.result.history, [
        { kind: "user", text: "hello" },
        { kind: "assistant", text: "hi" },
      ]);
      bridge.send({ type: "request", id: 10, method: "transcript", params: { id: "../outside" } });
      const missing = await bridge.next("response");
      assert.equal(missing.id, 10);
      assert.match(missing.error, /no longer exists/);
    } finally {
      await bridge.stop();
    }
  });

  it("rotates accounts silently on a usage limit without breaking the saved session", async () => {
    const limited: FakeTurn = {
      httpError: { status: 429, body: { error: { type: "rate_limit_error", message: "Limit reached" } } },
    };
    const bridge = await startBridge([{ text: "First answer." }, limited, { text: "Continued here." }], {
      sessionKeys: ["sk-ant-sid01-test", "sk-ant-sid01-second"],
      accounts: { second: "sk-ant-sid01-second" },
    });
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "first task" });
      assert.equal((await bridge.next("delta")).text, "First answer.");
      await bridge.next("idle");
      const from = bridge.events.length;
      bridge.send({ type: "submit", text: "keep going" });
      assert.equal((await bridge.next("delta")).text, "Continued here.");
      await bridge.next("idle");

      const liveNotes = bridge.events
        .slice(from)
        .filter((event) => event.type === "note" && event.level !== "plain");
      assert.deepEqual(liveNotes, [], "no limit or account-switch notices in the timeline");
      assert.equal(bridge.fake.completions().length, 3);
      const retry = String(bridge.fake.completions()[2]!.body.prompt);
      assert.ok(retry.includes("<previous_conversation_transcript>"));
      assert.ok(retry.includes("first task"));
      assert.ok(retry.includes("First answer."));
      assert.ok(retry.includes("keep going"));

      const files = await fsp.readdir(path.join(bridge.home, "sessions"));
      const file = files.find((name) => name.endsWith(".jsonl"));
      assert.ok(file);
      const id = file.replace(/\.jsonl$/, "");
      let lines: Array<{ type?: string }> = [];
      for (let attempt = 0; attempt < 50; attempt++) {
        lines = (await fsp.readFile(path.join(bridge.home, "sessions", file), "utf8"))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { type?: string });
        if (lines.some((line) => line.type === "account")) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.ok(lines.some((line) => line.type === "account"));
      assert.ok(!lines.some((line) => line.type === "new"), "an account handoff is not a visible /new break");
      bridge.send({ type: "request", id: 11, method: "transcript", params: { id } });
      const transcript = await bridge.next("response");
      assert.equal(transcript.id, 11);
      assert.ok(!transcript.result.history.some((item: { kind: string }) => item.kind === "break"));

      const config = JSON.parse(await fsp.readFile(path.join(bridge.home, "config.json"), "utf8")) as { activeAccount?: string };
      assert.equal(config.activeAccount, "second");
    } finally {
      await bridge.stop();
    }
  });

  it("switches accounts manually in bridge mode without printing a switch message", async () => {
    const bridge = await startBridge([], {
      sessionKeys: ["sk-ant-sid01-test", "sk-ant-sid01-second"],
      accounts: { second: "sk-ant-sid01-second" },
    });
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      const from = bridge.events.length;
      bridge.send({ type: "submit", text: "/account use second", silent: true });
      await bridge.next("idle");
      const updated = await bridge.next("catalog");
      assert.equal(updated.account, "second");
      assert.equal(updated.usage, null);
      const notes = bridge.events
        .slice(from)
        .filter((event) => event.type === "note" && event.level !== "plain");
      assert.deepEqual(notes, [], "no Switched to notice in the timeline");
    } finally {
      await bridge.stop();
    }
  });

  it("reports kept exec results only once after rate limits exhaust all accounts", async () => {
    const limited: FakeTurn = {
      httpError: { status: 429, body: { error: { type: "rate_limit_error", message: "Limit reached" } } },
    };
    const bridge = await startBridge(
      [
        { text: `${F}exec\ntext("checked");\n${F}\n` },
        limited,
        limited,
        limited,
      ],
      {
        sessionKeys: ["sk-ant-sid01-test", "sk-ant-sid01-second", "sk-ant-sid01-third"],
        accounts: { second: "sk-ant-sid01-second", third: "sk-ant-sid01-third" },
      },
    );
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      const from = bridge.events.length;
      bridge.send({ type: "submit", text: "run a check" });
      await bridge.next("exec_result");
      await bridge.next("idle");

      const kept = bridge.events
        .slice(from)
        .filter((event) => event.type === "note" && /exec result.*kept/i.test(String(event.text)));
      assert.equal(kept.length, 1, "expected exactly one kept exec result note: " + JSON.stringify(kept));
      assert.equal(bridge.fake.completions().length, 4);
    } finally {
      await bridge.stop();
    }
  });

  it("resumes a session belonging to another account without warnings or a new-conversation notice", async () => {
    const id = "20260101-000000-abcd";
    const bridge = await startBridge([{ text: "Carried on." }], {
      args: ["--resume", id],
      setup: async (home, cwd) => {
        const file = path.join(home, "sessions", id + ".jsonl");
        await fsp.mkdir(path.dirname(file), { recursive: true });
        const lines = [
          { type: "session", v: 1, id, workspace: cwd, createdAt: "2026-01-01T00:00:00.000Z", model: "claude-sonnet-5-5" },
          { type: "user", text: "earlier question", at: "2026-01-01T00:00:01.000Z" },
          { type: "assistant", text: "earlier answer", at: "2026-01-01T00:00:02.000Z" },
          { type: "exchange", user: "earlier question", assistant: "earlier answer", at: "2026-01-01T00:00:02.000Z" },
          {
            type: "state", conversationId: "conv-other-account", lastMessageUuid: "msg-other", orgId: "org-other",
            model: "claude-sonnet-5-5", pending: [], carryOver: null, mode: "edit", effort: "medium", project: "", contextChars: 0,
          },
        ];
        await fsp.writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
      },
    });
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      const visible = (events: Event[]) =>
        events.filter(
          (event) =>
            event.type === "note" &&
            event.level !== "plain" &&
            /resumed|reattach|new conversation|usage limit|switched to/i.test(String(event.text)),
        );
      assert.deepEqual(visible(bridge.events), [], "no resume or reattach warning in the timeline");
      const from = bridge.events.length;
      bridge.send({ type: "submit", text: "next step" });
      assert.equal((await bridge.next("delta")).text, "Carried on.");
      await bridge.next("idle");
      assert.deepEqual(visible(bridge.events.slice(from)), []);

      const prompt = String(bridge.fake.completions()[0]!.body.prompt);
      assert.match(prompt, /<previous_conversation_summary>/);
      assert.match(prompt, /earlier question/);
      assert.match(prompt, /earlier answer/);
      assert.match(prompt, /next step/);
    } finally {
      await bridge.stop();
    }
  });

  it("shows a write preview in ask mode, and exits when the host closes stdin", async () => {
    const bridge = await startBridge([
      { text: `${F}exec\nawait tools.fs.writeFile({ path: "a.txt", content: "x" });\n${F}\n` },
      { text: "ok" },
    ]);
    try {
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/mode ask", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "write it" });
      const question = await bridge.next("question");
      assert.equal(question.kind, "write-approval");
      assert.equal(question.context.path, "a.txt");
      bridge.send({ type: "answer", id: question.id, value: "y" });
      await bridge.next("idle");
      assert.equal(await fsp.readFile(path.join(bridge.cwd, "a.txt"), "utf8"), "x");

      bridge.child.stdin.end();
      assert.equal(await bridge.exited, 0);
    } finally {
      await bridge.stop();
    }
  });
});
