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
  activeAccount?: string;
  args?: string[];
  setup?: (home: string, cwd: string) => Promise<void>;
}

const convIdFromUrl = (url: string): string | null => {
  const m = /\/chat_conversations\/([^/]+)(?:\/completion)?$/.exec(url);
  return m !== null && m[1] !== undefined ? decodeURIComponent(m[1]) : null;
};

async function startBridge(script: FakeTurn[], opts: BridgeOptions = {}) {
  const fake = await startFakeClaude(script, opts.sessionKeys ? { sessionKeys: opts.sessionKeys } : {});
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "bridge-home-"));
  const cwd = await fsp.mkdtemp(path.join(os.tmpdir(), "bridge-work-"));
  if (opts.accounts !== undefined) {
    await fsp.writeFile(
      path.join(home, "config.json"),
      JSON.stringify({
        accounts: opts.accounts,
        ...(opts.activeAccount !== undefined ? { activeAccount: opts.activeAccount } : {}),
      }),
      "utf8",
    );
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

  it("runs model, effort, thinking and account commands while a turn is still running", async () => {
    const secondKey = "sk-ant-sid01-second";
    const bridge = await startBridge([{ text: "Working slowly on it.", textChunkSize: 1, delayMs: 150 }], {
      sessionKeys: ["sk-ant-sid01-test", secondKey],
    });
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "start the task" });
      await bridge.next("busy");

      bridge.send({ type: "submit", text: "/model claude-haiku-5-5", silent: true });
      assert.equal((await bridge.next("catalog")).model, "claude-haiku-5-5");
      bridge.send({ type: "submit", text: "/effort high", silent: true });
      assert.equal((await bridge.next("catalog")).effort, "high");
      bridge.send({ type: "submit", text: "/thinking on", silent: true });
      assert.equal((await bridge.next("catalog")).thinking, true);

      bridge.send({ type: "submit", text: "/account add second", silent: true });
      const question = await bridge.next("question");
      assert.equal(question.kind, "secret");
      bridge.send({ type: "answer", id: question.id, value: secondKey });
      let accountCatalog = await bridge.next("catalog");
      while (!accountCatalog.accounts.includes("second")) accountCatalog = await bridge.next("catalog");
      assert.deepEqual(accountCatalog.accounts, ["second"]);
      assert.equal(bridge.events.filter((event) => event.type === "idle").length, 1, "the turn had not finished yet");

      await bridge.next("idle");
      const lastCatalog = [...bridge.events].reverse().find((event) => event.type === "catalog");
      assert.equal(lastCatalog?.model, "claude-haiku-5-5", "the old reply's model does not undo the choice");
      const cfg = JSON.parse(await fsp.readFile(path.join(bridge.home, "config.json"), "utf8")) as {
        accounts?: Record<string, string>;
      };
      assert.equal(cfg.accounts?.second, secondKey);
    } finally {
      await bridge.stop();
    }
  });

  it("names claude.ai chats after the local session and renames them with the session", async () => {
    const bridge = await startBridge([{ text: "First answer." }, { text: "Second answer." }]);
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "Fix the parser" });
      assert.equal((await bridge.next("delta")).text, "First answer.");
      await bridge.next("idle");

      const creates = bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
      assert.equal(creates.length, 1);
      assert.equal(creates[0]!.body.name, "Fix the parser");
      const convId = String(creates[0]!.body.uuid);
      const catalog = [...bridge.events].reverse().find((event) => event.type === "catalog" && typeof event.sessionId === "string");
      const sessionId = String(catalog!.sessionId);

      bridge.send({ type: "request", id: 21, method: "renameSession", params: { id: sessionId, title: "Better name" } });
      const renamed = await bridge.next("response");
      assert.equal(renamed.id, 21);
      assert.equal(renamed.result.sessions[0].title, "Better name");
      assert.equal(renamed.result.sessionId, sessionId);
      const puts = bridge.fake.requests.filter((r) => r.method === "PUT");
      assert.equal(puts.length, 1);
      assert.equal(puts[0]!.url, `/api/organizations/org-free-1/chat_conversations/${convId}`);
      assert.equal(puts[0]!.headers.referer, `${bridge.fake.url}/chat/${convId}`);
      assert.deepEqual(puts[0]!.body, { name: "Better name" });

      bridge.send({ type: "submit", text: "/new", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "next task" });
      assert.equal((await bridge.next("delta")).text, "Second answer.");
      await bridge.next("idle");
      const after = bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
      assert.equal(after.length, 2);
      assert.equal(after[1]!.body.name, "Better name", "a /new conversation keeps the local session title");
    } finally {
      await bridge.stop();
    }
  });

  it("reuses each account's existing chat with catch-up instead of creating one per switch", async () => {
    const bridge = await startBridge(
      [{ text: "A one." }, { text: "B one." }, { text: "A two." }, { text: "B two." }],
      {
        sessionKey: null,
        accounts: { first: "sk-ant-sid01-test", second: "sk-ant-sid01-second" },
        activeAccount: "first",
        sessionKeys: ["sk-ant-sid01-test", "sk-ant-sid01-second"],
      },
    );
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "first on A" });
      assert.equal((await bridge.next("delta")).text, "A one.");
      await bridge.next("idle");

      bridge.send({ type: "submit", text: "/account use second", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "second on B" });
      assert.equal((await bridge.next("delta")).text, "B one.");
      await bridge.next("idle");

      bridge.send({ type: "submit", text: "/account use first", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "third on A" });
      assert.equal((await bridge.next("delta")).text, "A two.");
      await bridge.next("idle");

      bridge.send({ type: "submit", text: "/account use second", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "fourth on B" });
      assert.equal((await bridge.next("delta")).text, "B two.");
      await bridge.next("idle");

      const creates = bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
      assert.equal(creates.length, 2, "one chat per account, not one per switch");
      const convA = String(creates[0]!.body.uuid);
      const convB = String(creates[1]!.body.uuid);
      assert.notEqual(convA, convB);
      assert.equal(creates[0]!.body.name, "first on A");
      assert.equal(creates[1]!.body.name, "first on A", "new chats still use the local session title");

      const completions = bridge.fake.completions();
      assert.equal(completions.length, 4);
      assert.equal(convIdFromUrl(completions[2]!.url), convA, "returning to A continues A's chat");
      assert.equal(convIdFromUrl(completions[3]!.url), convB, "returning to B continues B's chat");
      assert.equal(completions[2]!.body.parent_message_uuid, "msg-uuid-1", "A's branch continues from A's last reply");
      assert.equal(completions[3]!.body.parent_message_uuid, "msg-uuid-2", "B's branch continues from B's last reply");

      const thirdPrompt = String(completions[2]!.body.prompt);
      assert.match(thirdPrompt, /<conversation_catch_up>/);
      assert.match(thirdPrompt, /second on B/);
      assert.match(thirdPrompt, /B one\./);
      assert.ok(!thirdPrompt.includes("first on A"), "turns A already had are not repeated");
      assert.match(thirdPrompt, /third on A/);

      const fourthPrompt = String(completions[3]!.body.prompt);
      assert.match(fourthPrompt, /<conversation_catch_up>/);
      assert.match(fourthPrompt, /third on A/);
      assert.match(fourthPrompt, /A two\./);
      assert.ok(!fourthPrompt.includes("B one."), "turns B already had are not repeated");
    } finally {
      await bridge.stop();
    }
  });

  it("compaction clears reusable chats on every account but keeps the ledger for deletion", async () => {
    const bridge = await startBridge(
      [{ text: "A one." }, { text: "B one." }, { text: "SUMMARY: carry on." }, { text: "A after." }, { text: "B after." }],
      {
        sessionKey: null,
        accounts: { first: "sk-ant-sid01-test", second: "sk-ant-sid01-second" },
        activeAccount: "first",
        sessionKeys: ["sk-ant-sid01-test", "sk-ant-sid01-second"],
      },
    );
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "first on A" });
      assert.equal((await bridge.next("delta")).text, "A one.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use second", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "first on B" });
      assert.equal((await bridge.next("delta")).text, "B one.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use first", silent: true });
      await bridge.next("idle");

      bridge.send({ type: "submit", text: "/compact", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "after compact A" });
      assert.equal((await bridge.next("delta")).text, "A after.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use second", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "after compact B" });
      assert.equal((await bridge.next("delta")).text, "B after.");
      await bridge.next("idle");

      const creates = bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
      assert.equal(creates.length, 4, "each account starts a fresh chat after compaction");
      const ids = creates.map((r) => String(r.body.uuid));
      assert.notEqual(ids[2], ids[0]);
      assert.notEqual(ids[3], ids[1]);
      const completions = bridge.fake.completions();
      assert.match(String(completions[3]!.body.prompt), /SUMMARY: carry on\./);
      assert.match(String(completions[4]!.body.prompt), /SUMMARY: carry on\./);

      // The compacted chats stay in the session ledger so deleting the session removes them.
      const sessionId = String(
        [...bridge.events].reverse().find((event) => event.type === "catalog" && typeof event.sessionId === "string")!.sessionId,
      );
      bridge.send({ type: "request", id: 31, method: "deleteSession", params: { id: sessionId } });
      const deleted = await bridge.next("response");
      assert.equal(deleted.id, 31);
      assert.equal(deleted.result.deletedConversations, 4);
      const deleteIds = bridge.fake.requests.filter((r) => r.method === "DELETE").map((r) => convIdFromUrl(r.url));
      assert.deepEqual(new Set(deleteIds), new Set(ids));
    } finally {
      await bridge.stop();
    }
  });

  it("rewinds a conversation in place, preserves the branch across switches, and keeps other accounts' chats", async () => {
    const bridge = await startBridge(
      [{ text: "First." }, { text: "Second." }, { text: "B one." }, { text: "Third." }, { text: "B two." }],
      {
        sessionKey: null,
        accounts: { first: "sk-ant-sid01-test", second: "sk-ant-sid01-second" },
        activeAccount: "first",
        sessionKeys: ["sk-ant-sid01-test", "sk-ant-sid01-second"],
      },
    );
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "one" });
      assert.equal((await bridge.next("delta")).text, "First.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "two" });
      assert.equal((await bridge.next("delta")).text, "Second.");
      await bridge.next("idle");

      // Rewind to just before "two", then switch away and back before sending.
      bridge.send({ type: "submit", text: "/rewind 1", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use second", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "B first" });
      assert.equal((await bridge.next("delta")).text, "B one.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use first", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "two again" });
      assert.equal((await bridge.next("delta")).text, "Third.");
      await bridge.next("idle");

      const creates = bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
      assert.equal(creates.length, 2);
      const completions = bridge.fake.completions();
      assert.equal(completions.length, 4);
      assert.equal(convIdFromUrl(completions[3]!.url), convIdFromUrl(completions[0]!.url));
      assert.equal(completions[3]!.body.parent_message_uuid, "msg-uuid-1", "rewound branch parents on the earlier reply");
      const prompt = String(completions[3]!.body.prompt);
      assert.match(prompt, /<conversation_catch_up>/);
      assert.match(prompt, /B first/);
      assert.ok(!prompt.includes("Second."), "the dropped exchange is not resent");

      // Back on B still reuses B's chat.
      bridge.send({ type: "submit", text: "/account use second", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "B second" });
      assert.equal((await bridge.next("delta")).text, "B two.");
      await bridge.next("idle");
      assert.equal(
        bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations")).length,
        2,
      );
      const after = bridge.fake.completions();
      assert.equal(after.length, 5);
      assert.equal(convIdFromUrl(after[4]!.url), convIdFromUrl(after[2]!.url));
      assert.equal(after[4]!.body.parent_message_uuid, "msg-uuid-3", "B continues its own branch");
    } finally {
      await bridge.stop();
    }
  });

  it("rewinding to before a new account's first chat removes that chat from reuse but keeps other accounts", async () => {
    const bridge = await startBridge(
      [{ text: "A one." }, { text: "B first." }, { text: "B second." }, { text: "A again." }],
      {
        sessionKey: null,
        accounts: { first: "sk-ant-sid01-test", second: "sk-ant-sid01-second" },
        activeAccount: "first",
        sessionKeys: ["sk-ant-sid01-test", "sk-ant-sid01-second"],
      },
    );
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "first on A" });
      assert.equal((await bridge.next("delta")).text, "A one.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use second", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "first on B" });
      assert.equal((await bridge.next("delta")).text, "B first.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/rewind 1", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "second on B" });
      assert.equal((await bridge.next("delta")).text, "B second.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use first", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "third on A" });
      assert.equal((await bridge.next("delta")).text, "A again.");
      await bridge.next("idle");

      const creates = bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
      assert.equal(creates.length, 3, "B starts a fresh chat after the rewind, A still reuses its own");
      const ids = creates.map((r) => String(r.body.uuid));
      const completions = bridge.fake.completions();
      assert.equal(convIdFromUrl(completions[2]!.url), ids[2], "post-rewind B message used a new chat");
      assert.notEqual(ids[2], ids[1]);
      assert.equal(convIdFromUrl(completions[3]!.url), ids[0], "A's original chat survived the rewind on B");
    } finally {
      await bridge.stop();
    }
  });

  it("deletes sub-agent chats along with the session", async () => {
    const parentCode = 'const r = await tools.agent.run({ prompt: "Sub task" }); text(r.text);';
    const bridge = await startBridge([{ text: `${F}exec\n${parentCode}\n${F}\n` }, { text: "Sub report." }, { text: "Parent done." }]);
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "delegate" });
      await bridge.next("exec_result");
      assert.equal((await bridge.next("delta")).text, "Parent done.");
      await bridge.next("idle");
      const creates = bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
      assert.equal(creates.length, 2);
      const sessionId = String(
        [...bridge.events].reverse().find((event) => event.type === "catalog" && typeof event.sessionId === "string")!.sessionId,
      );
      bridge.send({ type: "request", id: 42, method: "deleteSession", params: { id: sessionId } });
      const response = await bridge.next("response");
      assert.equal(response.id, 42);
      assert.equal(response.result.deletedConversations, 2);
      assert.deepEqual(
        new Set(bridge.fake.requests.filter((r) => r.method === "DELETE").map((r) => convIdFromUrl(r.url))),
        new Set(creates.map((r) => String(r.body.uuid))),
      );
    } finally {
      await bridge.stop();
    }
  });

  it("deletes another saved session's chats without touching the active session", async () => {
    const bridge = await startBridge([{ text: "Current." }], {
      sessionKey: null,
      accounts: { first: "sk-ant-sid01-test" },
      activeAccount: "first",
    });
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "current work" });
      assert.equal((await bridge.next("delta")).text, "Current.");
      await bridge.next("idle");
      const currentCreates = bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
      assert.equal(currentCreates.length, 1);
      const currentConv = String(currentCreates[0]!.body.uuid);

      const oldId = "20260101-000000-abcd";
      const oldConv = "11111111-1111-4111-8111-111111111111";
      const file = path.join(bridge.home, "sessions", oldId + ".jsonl");
      const lines = [
        { type: "session", v: 1, id: oldId, workspace: bridge.cwd, createdAt: "2026-01-01T00:00:00.000Z", model: "claude-sonnet-5-5" },
        { type: "user", text: "old task", at: "2026-01-01T00:00:01.000Z" },
        {
          type: "state",
          conversationId: null,
          lastMessageUuid: null,
          orgId: "org-free-1",
          model: "claude-sonnet-5-5",
          pending: [],
          carryOver: null,
          conversations: [],
          webConversations: [{ orgId: "org-free-1", accountName: "first", conversationId: oldConv, kind: "main" }],
          threadSeq: 0,
        },
      ];
      await fsp.writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
      bridge.send({ type: "request", id: 43, method: "deleteSession", params: { id: oldId } });
      const response = await bridge.next("response");
      assert.equal(response.id, 43);
      assert.equal(response.result.deletedConversations, 1);
      const deletes = bridge.fake.requests.filter((r) => r.method === "DELETE");
      assert.equal(deletes.length, 1);
      assert.equal(convIdFromUrl(deletes[0]!.url), oldConv);
      assert.ok(!deletes.some((r) => convIdFromUrl(r.url) === currentConv), "active session's chat is untouched");
      assert.ok(response.result.sessions.some((s: { id: string }) => s.id !== oldId));
    } finally {
      await bridge.stop();
    }
  });

  it("reports chats on a removed account as failed but still deletes the local session", async () => {
    const bridge = await startBridge([{ text: "A one." }, { text: "B one." }], {
      sessionKey: null,
      accounts: { first: "sk-ant-sid01-test", second: "sk-ant-sid01-second" },
      activeAccount: "first",
      sessionKeys: ["sk-ant-sid01-test", "sk-ant-sid01-second"],
    });
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "first on A" });
      assert.equal((await bridge.next("delta")).text, "A one.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use second", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "first on B" });
      assert.equal((await bridge.next("delta")).text, "B one.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use first", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account remove second", silent: true });
      await bridge.next("idle");
      const creates = bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
      const ids = creates.map((r) => String(r.body.uuid));
      const sessionId = String(
        [...bridge.events].reverse().find((event) => event.type === "catalog" && typeof event.sessionId === "string")!.sessionId,
      );
      bridge.send({ type: "request", id: 44, method: "deleteSession", params: { id: sessionId } });
      const response = await bridge.next("response");
      assert.equal(response.id, 44);
      assert.equal(response.result.deletedConversations, 1);
      assert.equal(response.result.failedConversations, 1);
      const deletes = bridge.fake.requests.filter((r) => r.method === "DELETE");
      assert.equal(deletes.length, 1);
      assert.equal(convIdFromUrl(deletes[0]!.url), ids[0], "only the active account's chat is deleted");
      assert.ok(
        bridge.events.some((event) => event.type === "note" && /could not delete 1 claude\.ai conversation/i.test(String(event.text))),
      );
      await assert.rejects(fsp.access(path.join(bridge.home, "sessions", sessionId + ".jsonl")));
    } finally {
      await bridge.stop();
    }
  });

  it("deletes a session's chats across accounts and generations when the session is deleted", async () => {
    const bridge = await startBridge(
      [{ text: "A one." }, { text: "B one." }, { text: "A two." }],
      {
        sessionKey: null,
        accounts: { first: "sk-ant-sid01-test", second: "sk-ant-sid01-second" },
        activeAccount: "first",
        sessionKeys: ["sk-ant-sid01-test", "sk-ant-sid01-second"],
      },
    );
    try {
      await bridge.next("idle");
      await bridge.next("catalog");
      bridge.send({ type: "submit", text: "first on A" });
      assert.equal((await bridge.next("delta")).text, "A one.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use second", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "first on B" });
      assert.equal((await bridge.next("delta")).text, "B one.");
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/account use first", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "/new", silent: true });
      await bridge.next("idle");
      bridge.send({ type: "submit", text: "second on A" });
      assert.equal((await bridge.next("delta")).text, "A two.");
      await bridge.next("idle");

      const creates = bridge.fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
      assert.equal(creates.length, 3);
      const ids = creates.map((r) => String(r.body.uuid));
      const sessionId = String(
        [...bridge.events].reverse().find((event) => event.type === "catalog" && typeof event.sessionId === "string")!.sessionId,
      );
      bridge.send({ type: "request", id: 41, method: "deleteSession", params: { id: sessionId } });
      const response = await bridge.next("response");
      assert.equal(response.id, 41);
      assert.equal(response.result.deletedConversations, 3);
      assert.equal(response.result.failedConversations, 0);
      assert.notEqual(response.result.sessionId, sessionId);
      const deletes = bridge.fake.requests.filter((r) => r.method === "DELETE");
      assert.equal(deletes.length, 3);
      assert.deepEqual(new Set(deletes.map((r) => convIdFromUrl(r.url))), new Set(ids));
      const cookies = deletes.map((r) => String(r.headers.cookie));
      assert.equal(cookies.filter((c) => c.includes("sk-ant-sid01-test")).length, 2);
      assert.equal(cookies.filter((c) => c.includes("sk-ant-sid01-second")).length, 1);
      await assert.rejects(fsp.access(path.join(bridge.home, "sessions", sessionId + ".jsonl")));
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

  it("settles sessions, saves settling settings, auto-settles old sessions and exports session data", async () => {
    const oldId = "20260101-000000-abcd";
    const recentId = "20261223-000000-recent";
    const recentAt = new Date(Date.now() - 86_400_000).toISOString();
    const bridge = await startBridge([{ text: "unused" }], {
      setup: async (home, cwd) => {
        const dir = path.join(home, "sessions");
        await fsp.mkdir(dir, { recursive: true });
        const write = async (id: string, at: string) => {
          const lines = [
            { type: "session", v: 1, id, workspace: cwd, createdAt: at, model: "claude-sonnet-5-5" },
            { type: "user", text: "task " + id, at },
            { type: "assistant", text: "answer " + id, at },
            { type: "exchange", user: "task " + id, assistant: "answer " + id, at },
          ];
          const file = path.join(dir, id + ".jsonl");
          await fsp.writeFile(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
          const t = new Date(at);
          await fsp.utimes(file, t, t);
        };
        await write(oldId, "2026-01-01T00:00:00.000Z");
        await write(recentId, recentAt);
      },
    });
    try {
      await bridge.next("idle");
      const catalog = await bridge.next("catalog");
      assert.equal(catalog.sessions.find((s: { id: string }) => s.id === oldId)?.settled, true, "old session auto-settled");
      assert.equal(catalog.sessions.find((s: { id: string }) => s.id === recentId)?.settled, false);

      bridge.send({ type: "request", id: 21, method: "settleSession", params: { id: recentId, settled: true } });
      const settled = await bridge.next("response");
      assert.equal(settled.id, 21);
      assert.equal(settled.result.id, recentId);
      assert.equal(settled.result.settled, true);
      assert.equal(settled.result.sessions.find((s: { id: string }) => s.id === recentId)?.settled, true);

      bridge.send({ type: "request", id: 22, method: "settleSession", params: { id: oldId, settled: false } });
      const unsettled = await bridge.next("response");
      assert.equal(unsettled.result.sessions.find((s: { id: string }) => s.id === oldId)?.settled, false);

      bridge.send({ type: "request", id: 23, method: "settleSession", params: { id: "missing-session", settled: true } });
      const missing = await bridge.next("response");
      assert.equal(missing.id, 23);
      assert.match(missing.error, /no longer exists/);

      bridge.send({ type: "request", id: 24, method: "getSessionSettings" });
      const defaults = await bridge.next("response");
      assert.deepEqual(defaults.result, { autoSettleDays: 7 });

      bridge.send({ type: "request", id: 25, method: "saveSessionSettings", params: { autoSettleDays: 30 } });
      const saved = await bridge.next("response");
      assert.equal(saved.id, 25);
      assert.deepEqual(saved.result.settings, { autoSettleDays: 30 });
      const cfg = JSON.parse(await fsp.readFile(path.join(bridge.home, "config.json"), "utf8")) as {
        sessionSettings?: { autoSettleDays?: number };
      };
      assert.deepEqual(cfg.sessionSettings, { autoSettleDays: 30 });

      bridge.send({ type: "request", id: 26, method: "exportSessions" });
      const exported = await bridge.next("response");
      assert.equal(exported.id, 26);
      assert.equal(exported.result.version, 1);
      assert.deepEqual(exported.result.settings, { autoSettleDays: 30 });
      const oldExport = exported.result.sessions.find((s: { id: string }) => s.id === oldId);
      assert.ok(oldExport);
      assert.equal(oldExport.workspace, bridge.cwd);
      assert.equal(oldExport.settled, false);
      assert.deepEqual(oldExport.history, [
        { kind: "user", text: "task " + oldId },
        { kind: "assistant", text: "answer " + oldId },
      ]);
      assert.ok(!JSON.stringify(exported.result).includes("sk-ant-sid01-test"));
    } finally {
      await bridge.stop();
    }
  });

  it("unsettles a settled session when it is resumed", async () => {
    const id = "20260101-000000-abcd";
    const bridge = await startBridge([{ text: "unused" }], {
      args: ["--resume", id],
      setup: async (home, cwd) => {
        const dir = path.join(home, "sessions");
        await fsp.mkdir(dir, { recursive: true });
        const lines = [
          { type: "session", v: 1, id, workspace: cwd, createdAt: "2026-01-01T00:00:00.000Z", model: "claude-sonnet-5-5" },
          { type: "user", text: "old task", at: "2026-01-01T00:00:01.000Z" },
          { type: "assistant", text: "old answer", at: "2026-01-01T00:00:02.000Z" },
          { type: "exchange", user: "old task", assistant: "old answer", at: "2026-01-01T00:00:02.000Z" },
          { type: "settle", settled: true, at: "2026-01-08T00:00:00.000Z" },
        ];
        await fsp.writeFile(path.join(dir, id + ".jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
      },
    });
    try {
      await bridge.next("idle");
      const catalog = await bridge.next("catalog");
      assert.equal(catalog.sessions.find((s: { id: string }) => s.id === id)?.settled, false);
      const file = await fsp.readFile(path.join(bridge.home, "sessions", id + ".jsonl"), "utf8");
      assert.match(file, /"type":"settle","settled":false/);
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
