import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { ClaudeWebClient } from "../src/claude-web.js";
import { StreamRecorder, formatSseEvent, sanitizeSse } from "../src/record.js";
import { startFakeClaude } from "./fake-claude.js";

const KEY = "sk-ant-sid01-test";
const U1 = "11111111-2222-4333-8444-555555555555";
const U2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("sanitizeSse", () => {
  it("redacts session keys and maps each uuid to a stable placeholder", () => {
    const ids = new Map<string, string>();
    const out = sanitizeSse("data: {\"a\":\"" + U1 + "\",\"k\":\"" + KEY + "\"}\ndata: {\"b\":\"" + U2 + "\",\"again\":\"" + U1.toUpperCase() + "\"}\n", ids);
    assert.ok(!out.includes(KEY));
    assert.ok(!out.includes(U1) && !out.includes(U2));
    assert.match(out, /sk-ant-REDACTED/);
    const placeholders = out.match(/00000000-0000-4000-8000-\d{12}/g) ?? [];
    assert.equal(placeholders.length, 3);
    assert.equal(placeholders[0], placeholders[2], "the same id maps to the same placeholder");
    assert.notEqual(placeholders[0], placeholders[1]);
  });

  it("uses one mapping across calls that share the map", () => {
    const ids = new Map<string, string>();
    const a = sanitizeSse(U1, ids);
    const b = sanitizeSse(U1, ids);
    assert.equal(a, b);
  });
});

describe("formatSseEvent", () => {
  it("writes the event name and splits multi-line data", () => {
    assert.equal(formatSseEvent("ping", "{}"), "event: ping\ndata: {}\n\n");
    assert.equal(formatSseEvent("", "a\nb"), "data: a\ndata: b\n\n");
  });
});

describe("StreamRecorder", () => {
  const dirs: string[] = [];
  after(async () => {
    for (const d of dirs) await fsp.rm(d, { recursive: true, force: true });
  });

  it("records a real client stream and the file replays to the same reply", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "freecode-rec-"));
    dirs.push(dir);
    const out = path.join(dir, "streams");

    const first = await startFakeClaude([{ text: "Hello from the recorder.", usage: { type: "within_limit", representativeClaim: "five_hour", windows: {}, resolved: { status: "ok", limit: { kind: "session", percent: 12, severity: "normal" } } } }]);
    let recorded: string | null = null;
    let live;
    try {
      const client = new ClaudeWebClient({ cookie: "sessionKey=" + KEY, baseUrl: first.url });
      const account = await client.getAccount();
      const conv = await client.createConversation(account.orgId, "claude-sonnet-5-5");
      const recorder = new StreamRecorder(out);
      const rec = recorder.begin();
      live = await client.streamCompletion({ orgId: account.orgId, conversationId: conv, prompt: "hi", onRawEvent: rec.push });
      recorded = await rec.end();
    } finally {
      await first.close();
    }

    assert.ok(recorded !== null, "a file was written");
    assert.match(path.basename(recorded as string), /-001\.sse$/);
    const body = await fsp.readFile(recorded as string, "utf8");
    assert.ok(body.includes("message_start"));
    assert.ok(!body.includes("sk-ant-sid01"), "no session key in the file");
    assert.equal(live.text, "Hello from the recorder.");

    // Replay the saved file through a second fake server.
    const second = await startFakeClaude([{ rawSse: body }]);
    try {
      const client = new ClaudeWebClient({ cookie: "sessionKey=" + KEY, baseUrl: second.url });
      const account = await client.getAccount();
      const conv = await client.createConversation(account.orgId, "claude-sonnet-5-5");
      const replayed = await client.streamCompletion({ orgId: account.orgId, conversationId: conv, prompt: "hi" });
      assert.equal(replayed.text, live.text);
      assert.equal(replayed.stopReason, live.stopReason);
      assert.equal(replayed.usage?.percent, live.usage?.percent);
    } finally {
      await second.close();
    }
  });

  it("writes nothing for a stream with no events and numbers files per request", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "freecode-rec-"));
    dirs.push(dir);
    const recorder = new StreamRecorder(path.join(dir, "s"));
    assert.equal(await recorder.begin().end(), null);
    const rec = recorder.begin();
    rec.push("ping", "{}");
    const file = await rec.end();
    assert.match(path.basename(file ?? ""), /-002\.sse$/);
  });
});
