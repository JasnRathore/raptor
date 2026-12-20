import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ClaudeWebClient } from "../src/claude-web.js";
import { doctorExitCode, eventType, formatDoctor, runDoctor, type DoctorCheck } from "../src/doctor.js";
import { startFakeClaude } from "./fake-claude.js";

const KEY = "sk-ant-sid01-test";
const find = (checks: DoctorCheck[], name: string): DoctorCheck | undefined => checks.find((c) => c.name === name);

function sse(events: Array<[string, Record<string, unknown>]>): string {
  return events.map(([name, data]) => "event: " + name + "\ndata: " + JSON.stringify(data) + "\n\n").join("");
}

describe("eventType", () => {
  it("prefers the JSON type, then the event name", () => {
    assert.equal(eventType("x", '{"type":"message_start"}'), "message_start");
    assert.equal(eventType("ping", "not json"), "ping");
    assert.equal(eventType("", "not json"), "(unnamed)");
  });
});

describe("runDoctor", () => {
  it("fails fast and skips the rest when there are no credentials", async () => {
    const checks = await runDoctor({ credentialSource: null, client: null, ping: false });
    assert.equal(find(checks, "credentials")?.status, "fail");
    assert.equal(find(checks, "account")?.status, "skip");
    assert.equal(doctorExitCode(checks), 1);
  });

  it("checks the account without sending a message by default", async () => {
    const fake = await startFakeClaude([]);
    try {
      const client = new ClaudeWebClient({ cookie: "sessionKey=" + KEY, baseUrl: fake.url });
      const checks = await runDoctor({ credentialSource: "config", client, ping: false });
      assert.equal(find(checks, "account")?.status, "ok");
      assert.match(find(checks, "account")?.detail ?? "", /free@example\.com/);
      assert.equal(find(checks, "models")?.status, "ok");
      assert.equal(find(checks, "stream")?.status, "skip");
      assert.equal(fake.completions().length, 0, "no completion was requested");
      assert.equal(doctorExitCode(checks), 0);
    } finally {
      await fake.close();
    }
  });

  it("reports a rejected session key as a failed account check", async () => {
    const fake = await startFakeClaude([]);
    try {
      const client = new ClaudeWebClient({ cookie: "sessionKey=sk-ant-sid01-wrong", baseUrl: fake.url });
      const checks = await runDoctor({ credentialSource: "env:CLAUDE_SESSION_KEY", client, ping: false });
      assert.equal(find(checks, "account")?.status, "fail");
      assert.equal(find(checks, "models")?.status, "skip");
      assert.equal(doctorExitCode(checks), 1);
    } finally {
      await fake.close();
    }
  });

  it("--ping sends one message, inspects the stream and deletes the test chat", async () => {
    const fake = await startFakeClaude([{ text: "pong" }]);
    try {
      const client = new ClaudeWebClient({ cookie: "sessionKey=" + KEY, baseUrl: fake.url });
      const checks = await runDoctor({ credentialSource: "config", client, ping: true });
      assert.equal(find(checks, "stream")?.status, "ok");
      assert.equal(find(checks, "reply")?.status, "ok");
      assert.equal(find(checks, "event types")?.status, "ok");
      assert.equal(find(checks, "cleanup")?.status, "ok");
      assert.equal(fake.completions().length, 1);
      assert.ok(fake.requests.some((r) => r.method === "DELETE"), "the test chat was deleted");
      assert.equal(doctorExitCode(checks), 0);
    } finally {
      await fake.close();
    }
  });

  it("warns about event types it does not recognise and a missing message id", async () => {
    const stream = sse([
      ["message_start", { type: "message_start", message: { model: "claude-sonnet-5-5" } }],
      ["brand_new_event", { type: "brand_new_event", n: 1 }],
      ["content_block_delta", { type: "content_block_delta", delta: { type: "text_delta", text: "pong" } }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" } }],
      ["message_stop", { type: "message_stop" }],
    ]);
    const fake = await startFakeClaude([{ rawSse: stream }]);
    try {
      const client = new ClaudeWebClient({ cookie: "sessionKey=" + KEY, baseUrl: fake.url });
      const checks = await runDoctor({ credentialSource: "config", client, ping: true });
      assert.equal(find(checks, "stream")?.status, "ok");
      const types = find(checks, "event types");
      assert.equal(types?.status, "warn");
      assert.match(types?.detail ?? "", /brand_new_event/);
      assert.equal(find(checks, "threading")?.status, "warn");
      assert.equal(doctorExitCode(checks), 0, "warnings alone do not fail the run");
    } finally {
      await fake.close();
    }
  });

  it("fails the stream check when the reply has no text", async () => {
    const stream = sse([
      ["message_start", { type: "message_start", message: { model: "claude-sonnet-5-5" } }],
      ["message_stop", { type: "message_stop" }],
    ]);
    const fake = await startFakeClaude([{ rawSse: stream }]);
    try {
      const client = new ClaudeWebClient({ cookie: "sessionKey=" + KEY, baseUrl: fake.url });
      const checks = await runDoctor({ credentialSource: "config", client, ping: true });
      assert.equal(find(checks, "stream")?.status, "fail");
      assert.equal(doctorExitCode(checks), 1);
    } finally {
      await fake.close();
    }
  });
});

describe("formatDoctor", () => {
  it("lists every check and ends with a summary", () => {
    const text = formatDoctor([
      { name: "node", status: "ok", detail: "Node 22" },
      { name: "stream", status: "warn", detail: "slow", ms: 1200 },
    ]);
    assert.match(text, /codemode doctor/);
    assert.match(text, /node\s+Node 22/);
    assert.match(text, /\(1200 ms\)/);
    assert.match(text, /Works, with 1 warning\./);
    assert.match(formatDoctor([{ name: "a", status: "fail", detail: "x" }]), /1 problem found\./);
  });
});
