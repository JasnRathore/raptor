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
      settled: false,
    };
    assert.equal(formatSessionLine(s, 1, now), " 1. 20261221-090000-abcd  3 h ago  2 exchanges  fix parser");
    assert.match(formatSessionLine({ ...s, exchanges: 1, title: "" }, 12, now, s.id), /^12\. .* 1 exchange  \(no messages\)  \(current\)$/);
    assert.match(formatSessionLine({ ...s, settled: true }, 3, now), /  \(settled\)$/);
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

  it("tracks settle and unsettle events without changing the last activity time", () => {
    const text =
      row({ type: "session", v: 1, id: "s1", workspace: "/w", createdAt: "2026-12-21T10:00:00Z", model: "m" }) +
      row({ type: "user", text: "hello", at: "2026-12-21T10:00:01Z" }) +
      row({ type: "settle", settled: true, at: "2026-12-24T10:00:00Z" });
    const settled = parseSession(text);
    assert.equal(settled.settled, true);
    assert.equal(settled.settledChangedAt, "2026-12-24T10:00:00Z");
    assert.equal(settled.updatedAt, "2026-12-21T10:00:01Z", "settling is not new activity");

    const active = parseSession(text + row({ type: "settle", settled: false, at: "2026-12-24T11:00:00Z" }));
    assert.equal(active.settled, false);
    assert.equal(active.settledChangedAt, "2026-12-24T11:00:00Z");
    assert.equal(active.updatedAt, "2026-12-21T10:00:01Z");

    const reopened = parseSession(
      text + row({ type: "user", text: "one more thing", at: "2026-12-25T10:00:00Z" }),
    );
    assert.equal(reopened.settled, false, "new user activity reopens a settled session");
    assert.equal(reopened.updatedAt, "2026-12-25T10:00:00Z");
    assert.equal(reopened.settledChangedAt, "2026-12-24T10:00:00Z");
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

  it("settles and unsettles sessions without moving them in the recency list", async () => {
    const d = path.join(base, "settle");
    const store = new SessionStore(d, WS);
    const w = store.create("m", new Date("2026-12-01T10:00:00Z"));
    w.append({ type: "user", text: "hello" });
    w.append({ type: "exchange", user: "hello", assistant: "hi" });
    await w.flush();
    const file = path.join(d, w.id + ".jsonl");
    const t = new Date("2026-12-01T10:00:05Z");
    await fsp.utimes(file, t, t);

    const before = await store.load(w.id);
    assert.equal(await store.settle(w.id, true), true);
    const after = await store.load(w.id);
    assert.equal(after?.parsed.settled, true);
    assert.notEqual(after?.parsed.settledChangedAt, null);
    assert.equal(after?.parsed.updatedAt, before?.parsed.updatedAt);
    const st = await fsp.stat(file);
    assert.ok(Math.abs(st.mtimeMs - t.getTime()) < 100, "settling preserves file recency");
    const listed = await store.list();
    assert.equal(listed[0]?.settled, true);
    assert.equal(await store.settle("missing", true), false);

    assert.equal(await store.settle(w.id, false), true);
    const off = await store.load(w.id);
    assert.equal(off?.parsed.settled, false);
    assert.ok(Date.parse(off!.parsed.settledChangedAt!) >= Date.parse(after!.parsed.settledChangedAt!));
    assert.equal((await store.list())[0]?.settled, false);
  });

  it("auto-settles inactive sessions, respects the exclusion list and unsettle grace period", async () => {
    const d = path.join(base, "auto");
    const store = new SessionStore(d, WS);
    const DAY = 86_400_000;
    const now = Date.parse("2026-12-24T12:00:00Z");
    const write = async (id: string, at: string, extra: Record<string, unknown>[] = []): Promise<void> => {
      const lines = [{ type: "session", v: 1, id, workspace: WS, createdAt: at, model: "m" }, { type: "user", text: id, at }, ...extra];
      await fsp.mkdir(d, { recursive: true });
      await fsp.writeFile(path.join(d, id + ".jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8");
      const t = new Date(at);
      await fsp.utimes(path.join(d, id + ".jsonl"), t, t);
    };
    await write("20261210-000000-old1", "2026-12-10T00:00:00Z");
    await write("20261220-000000-new1", "2026-12-20T00:00:00Z");
    await write("20261101-000000-done", "2026-11-01T00:00:00Z", [
      { type: "settle", settled: true, at: "2026-11-02T00:00:00Z" },
    ]);
    await write("20261101-000000-back", "2026-11-01T00:00:00Z", [
      { type: "settle", settled: false, at: "2026-12-20T00:00:00Z" },
    ]);
    await write("20261101-000000-wait", "2026-11-01T00:00:00Z", [
      { type: "settle", settled: false, at: "2026-12-01T00:00:00Z" },
    ]);

    const settled = await store.autoSettle(7 * DAY, now, ["20261210-000000-old1"]);
    assert.deepEqual(settled, ["20261101-000000-wait"]);

    const list = await store.list(10, true);
    const byId = new Map(list.map((s) => [s.id, s]));
    assert.equal(byId.get("20261210-000000-old1")?.settled, false, "excluded id waits");
    assert.equal(byId.get("20261220-000000-new1")?.settled, false, "recent session stays active");
    assert.equal(byId.get("20261101-000000-done")?.settled, true, "already settled stays settled");
    assert.equal(byId.get("20261101-000000-back")?.settled, false, "freshly unsettled session gets a grace period");
    assert.equal(byId.get("20261101-000000-wait")?.settled, true, "unsettled long ago can settle again");

    assert.deepEqual(await store.autoSettle(7 * DAY, now), ["20261210-000000-old1"]);
    assert.deepEqual(await store.autoSettle(7 * DAY, now), []);
    assert.deepEqual(await store.autoSettle(0, now), [], "zero days disables auto-settling");
  });

  it("exports every saved session with transcript history and settling state", async () => {
    const d = path.join(base, "export");
    const store = new SessionStore(d, WS);
    const other = new SessionStore(d, OTHER);
    const a = store.create("m", new Date("2026-12-01T10:00:00Z"));
    a.append({ type: "user", text: "first task" });
    a.append({ type: "assistant", text: "first answer" });
    a.append({ type: "exchange", user: "first task", assistant: "first answer" });
    await a.flush();
    await store.settle(a.id, true);
    const b = other.create("m", new Date("2026-12-02T10:00:00Z"));
    b.append({ type: "user", text: "other task" });
    await b.flush();

    const exported = await store.exportAll();
    assert.equal(exported.length, 2);
    const rowA = exported.find((s) => s.id === a.id);
    assert.ok(rowA);
    assert.equal(rowA.workspace, WS);
    assert.equal(rowA.title, "first task");
    assert.equal(rowA.settled, true);
    assert.equal(rowA.model, "m");
    assert.deepEqual(rowA.exchanges, [{ user: "first task", assistant: "first answer" }]);
    assert.deepEqual(rowA.history, [
      { kind: "user", text: "first task" },
      { kind: "assistant", text: "first answer" },
    ]);
    const rowB = exported.find((s) => s.id === b.id);
    assert.equal(rowB?.workspace, OTHER);
    assert.equal(rowB?.settled, false);
  });
});
