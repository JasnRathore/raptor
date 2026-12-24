import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  SessionStore,
  clipText,
  formatAge,
  formatSessionLine,
  newSessionId,
  parseSession,
  sameWorkspace,
  type SessionSummary,
} from "../src/sessions.js";

const row = (o: Record<string, unknown>): string => JSON.stringify(o) + "\n";

describe("session ids and helpers", () => {
  it("builds time-sortable ids", () => {
    const id = newSessionId(new Date("2026-12-21T15:30:12Z"));
    assert.match(id, /^20261221-153012-[0-9a-f]{4}$/);
  });

  it("clips long text and leaves short text alone", () => {
    assert.equal(clipText("abc", 5), "abc");
    assert.equal(clipText("abcdefgh", 3), "abc\u2026[+5 chars]");
  });

  it("compares workspaces by resolved path", () => {
    const base = path.resolve(os.tmpdir(), "ws");
    assert.ok(sameWorkspace(base, path.join(base, "sub", "..")));
    assert.ok(!sameWorkspace(base, path.join(base, "other")));
    if (process.platform === "win32") assert.ok(sameWorkspace(base, base.toUpperCase()));
  });

  it("formats ages and list lines", () => {
    assert.equal(formatAge(10_000), "just now");
    assert.equal(formatAge(5 * 60_000), "5 min ago");
    assert.equal(formatAge(3 * 3_600_000), "3 h ago");
    assert.equal(formatAge(5 * 86_400_000), "5 d ago");
    const now = Date.parse("2026-12-21T12:00:00Z");
    const s: SessionSummary = {
      id: "20261221-090000-abcd",
      workspace: "w",
      createdAt: "2026-12-21T09:00:00Z",
      updatedAt: "2026-12-21T09:00:00Z",
      title: "fix parser",
      exchanges: 2,
      userMessages: 2,
    };
    assert.equal(formatSessionLine(s, 1, now), " 1. 20261221-090000-abcd  3 h ago  2 exchanges  fix parser");
    assert.match(formatSessionLine({ ...s, exchanges: 1, title: "" }, 12, now, s.id), /^12\. .* 1 exchange  \(no messages\)  \(current\)$/);
  });
});

describe("parseSession", () => {
  it("rebuilds exchanges, the latest state and the title, and skips damaged lines", () => {
    const text =
      row({ type: "session", v: 1, id: "s1", workspace: "/w", createdAt: "2026-12-21T10:00:00Z", model: "m" }) +
      row({ type: "user", text: "fix the\nbug in parser", at: "2026-12-21T10:00:01Z" }) +
      row({ type: "exec", code: "text(1)", at: "2026-12-21T10:00:02Z" }) +
      row({ type: "exchange", user: "a", assistant: "A", at: "2026-12-21T10:00:03Z" }) +
      row({ type: "exchange", user: "b", assistant: "B", at: "2026-12-21T10:00:04Z" }) +
      row({ type: "new", at: "2026-12-21T10:00:05Z" }) +
      row({ type: "exchange", user: "c", assistant: "C", at: "2026-12-21T10:00:06Z" }) +
      row({ type: "state", conversationId: "c1", lastMessageUuid: "u1", orgId: "o", model: "m", pending: [], carryOver: null, at: "2026-12-21T10:00:07Z" }) +
      row({ type: "state", conversationId: "c2", lastMessageUuid: "u2", orgId: "o", model: "m2", pending: [{ ok: true, content: "r" }], carryOver: "sum", at: "2026-12-21T10:00:08Z" }) +
      "{not json\n" +
      '{"type":"exchange","user":"partial';
    const p = parseSession(text);
    assert.equal(p.header?.id, "s1");
    assert.equal(p.header?.workspace, "/w");
    assert.deepEqual(p.exchanges, [{ user: "c", assistant: "C" }]);
    assert.equal(p.state?.conversationId, "c2");
    assert.equal(p.state?.model, "m2");
    assert.deepEqual(p.state?.pending, [{ ok: true, content: "r" }]);
    assert.equal(p.state?.carryOver, "sum");
    assert.equal(p.title, "fix the bug in parser");
    assert.equal(p.userMessages, 1);
    assert.equal(p.updatedAt, "2026-12-21T10:00:08Z");
  });

  it("ignores states without an organization and drops malformed pending entries", () => {
    const p = parseSession(
      row({ type: "session", id: "s", workspace: "/w", createdAt: "t0" }) +
        row({ type: "state", conversationId: "c", orgId: "", pending: [] }) +
        row({ type: "state", conversationId: "", orgId: "o", pending: [{ ok: "yes", content: 1 }, { ok: false, content: "e" }, null, 5] }),
    );
    assert.equal(p.state?.conversationId, null);
    assert.deepEqual(p.state?.pending, [{ ok: false, content: "e" }]);
    assert.equal(p.updatedAt, "t0");
  });

  it("restores per-account conversation maps, the web ledger and thread sequence", () => {
    const p = parseSession(
      row({ type: "session", id: "s", workspace: "/w", createdAt: "t0" }) +
        row({ type: "exchange", user: "a", assistant: "A", seq: 4 }) +
        row({
          type: "state",
          conversationId: "c1",
          lastMessageUuid: "m1",
          orgId: "o1",
          model: "m",
          pending: [],
          carryOver: null,
          threadSeq: 4,
          conversations: [
            {
              orgId: "o1",
              accountName: "first",
              conversationId: "c1",
              lastMessageUuid: "m1",
              syncedThroughSeq: 4,
              contextChars: 12,
              rewound: true,
            },
            { orgId: "o2", conversationId: "", lastMessageUuid: "bad", syncedThroughSeq: -1 },
            "bad",
          ],
          webConversations: [
            { orgId: "o1", accountName: "first", conversationId: "c1", kind: "main" },
            { orgId: "o2", accountName: "second", conversationId: "sub-1", kind: "subagent" },
            { orgId: "o2", conversationId: "" },
          ],
        }),
    );
    assert.deepEqual(p.exchanges, [{ user: "a", assistant: "A", seq: 4 }]);
    assert.equal(p.state?.threadSeq, 4);
    assert.deepEqual(p.state?.conversations, [
      {
        orgId: "o1",
        accountName: "first",
        conversationId: "c1",
        lastMessageUuid: "m1",
        syncedThroughSeq: 4,
        contextChars: 12,
        rewound: true,
      },
    ]);
    assert.deepEqual(p.state?.webConversations, [
      { orgId: "o1", accountName: "first", conversationId: "c1", kind: "main" },
      { orgId: "o2", accountName: "second", conversationId: "sub-1", kind: "subagent" },
    ]);
  });

  it("returns an empty session for empty or unrelated text", () => {
    const p = parseSession("\n\n[1,2]\n42\n");
    assert.equal(p.header, null);
    assert.equal(p.state, null);
    assert.deepEqual(p.exchanges, []);
  });

  it("keeps attachment paths on user history entries", () => {
    const p = parseSession(
      row({ type: "session", id: "s", workspace: "/w", createdAt: "t0" }) +
        row({ type: "user", text: "see these", attachments: ["notes.md", "/tmp/outside.pdf", "", 3] }) +
        row({ type: "user", text: "plain message" }),
    );
    assert.deepEqual(p.history, [
      { kind: "user", text: "see these", attachments: ["notes.md", "/tmp/outside.pdf"] },
      { kind: "user", text: "plain message" },
    ]);
  });
});

describe("SessionWriter and SessionStore", () => {
  let base: string;
  let dir: string;
  const WS = path.resolve(os.tmpdir(), "raptor-sessions-ws");
  const OTHER = path.resolve(os.tmpdir(), "raptor-sessions-other");

  before(async () => {
    base = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-sess-"));
    dir = path.join(base, "sessions");
  });
  after(async () => {
    await fsp.rm(base, { recursive: true, force: true });
  });

  const exists = async (p: string): Promise<boolean> => fsp.access(p).then(() => true, () => false);

  it("creates the file lazily, header first, and open() adds no second header", async () => {
    const store = new SessionStore(dir, WS);
    const w = store.create("claude-sonnet-5-5", new Date("2026-12-21T15:30:12Z"));
    const file = path.join(dir, w.id + ".jsonl");
    assert.equal(await exists(file), false, "no file before the first event");
    assert.equal(w.wrote, false);

    w.append({ type: "user", text: "hello" });
    w.append({ type: "new" });
    await w.flush();
    assert.equal(w.wrote, true);
    const lines = (await fsp.readFile(file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(lines.length, 3);
    assert.equal(lines[0]?.["type"], "session");
    assert.equal(lines[0]?.["id"], w.id);
    assert.equal(lines[0]?.["workspace"], WS);
    assert.equal(lines[0]?.["v"], 1);
    assert.equal(lines[1]?.["type"], "user");
    assert.equal(typeof lines[1]?.["at"], "string");
    assert.equal(lines[2]?.["type"], "new");

    const again = store.open(w.id);
    again.append({ type: "user", text: "later" });
    await again.flush();
    const after = (await fsp.readFile(file, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.equal(after.filter((l) => l["type"] === "session").length, 1);
    assert.equal(after.length, 4);
  });

  it("never throws when the directory cannot be written and reports failed", async () => {
    const blocker = path.join(base, "blocker");
    await fsp.writeFile(blocker, "x", "utf8");
    const store = new SessionStore(path.join(blocker, "sessions"), WS);
    const w = store.create("m");
    assert.doesNotThrow(() => w.append({ type: "user", text: "x" }));
    await w.flush();
    assert.equal(w.failed, true);
    assert.doesNotThrow(() => w.append({ type: "new" }));
    await w.flush();
  });

  it("lists this workspace's sessions newest first and resolves references", async () => {
    const d = path.join(base, "list");
    const store = new SessionStore(d, WS);
    const other = new SessionStore(d, OTHER);
    const made: string[] = [];
    const dates = ["2026-12-21T09:00:00Z", "2026-12-21T10:00:00Z", "2026-12-21T11:00:00Z"];
    for (let i = 0; i < dates.length; i++) {
      const w = store.create("m", new Date(dates[i] as string));
      w.append({ type: "user", text: "task " + i });
      w.append({ type: "exchange", user: "task " + i, assistant: "done " + i });
      await w.flush();
      const t = new Date(dates[i] as string);
      await fsp.utimes(path.join(d, w.id + ".jsonl"), t, t);
      made.push(w.id);
    }
    const foreign = other.create("m", new Date("2026-12-21T12:00:00Z"));
    foreign.append({ type: "user", text: "elsewhere" });
    await foreign.flush();
    const t = new Date("2026-12-21T12:00:00Z");
    await fsp.utimes(path.join(d, foreign.id + ".jsonl"), t, t);

    const list = await store.list();
    assert.deepEqual(list.map((s) => s.id), [made[2], made[1], made[0]]);
    assert.equal(list[0]?.title, "task 2");
    assert.equal(list[0]?.exchanges, 1);
    assert.equal((await store.list(2)).length, 2);

    assert.deepEqual(await store.find(""), { id: made[2] });
    assert.deepEqual(await store.find("last"), { id: made[2] });
    assert.deepEqual(await store.find("2"), { id: made[1] });
    assert.ok("error" in (await store.find("9")));
    assert.deepEqual(await store.find(made[0] as string), { id: made[0] });
    assert.deepEqual(await store.find((made[1] as string).slice(0, 15)), { id: made[1] });
    const ambiguous = await store.find("20261221");
    assert.ok("error" in ambiguous && /matches 4 sessions/.test(ambiguous.error));
    const missing = await store.find("nope");
    assert.ok("error" in missing && /No session matches/.test(missing.error));
    assert.deepEqual(await store.find(foreign.id), { id: foreign.id }, "explicit ids work across workspaces");

    const loaded = await store.load(made[1] as string);
    assert.deepEqual(loaded?.parsed.exchanges, [{ user: "task 1", assistant: "done 1" }]);
    assert.equal(await store.load("missing"), null);
  });

  it("returns empty results for a store directory that does not exist", async () => {
    const store = new SessionStore(path.join(base, "nope"), WS);
    assert.deepEqual(await store.list(), []);
    const found = await store.find("");
    assert.ok("error" in found);
  });
});
