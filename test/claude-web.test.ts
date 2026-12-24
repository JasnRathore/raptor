import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ClaudeWebClient,
  ClaudeWebError,
  DEFAULT_USER_AGENT,
  describeWebError,
  noCredentialsMessage,
  normalizeCookieInput,
  parseAccount,
  parseMessageLimit,
  pickDefaultModel,
  sessionKeyOf,
  usageWarning,
} from "../src/claude-web.js";
import { startFakeClaude, type FakeTurn } from "./fake-claude.js";

const usagePayload = {
  type: "within_limit",
  representativeClaim: "five_hour",
  windows: {
    "5h": { status: "ok", resets_at: 1790000000, utilization: 0.25 },
    "7d": { status: "ok", resets_at: 1790500000, utilization: 0.1 },
  },
  resolved: {
    status: "ok",
    limit: { kind: "session", percent: 25, severity: "normal", resets_at: "2026-12-21T00:00:00.000Z" },
  },
};

describe("cookie helpers", () => {
  it("normalizes bare keys, prefixed keys and full Cookie headers", () => {
    assert.equal(normalizeCookieInput("sk-ant-sid01-abc"), "sessionKey=sk-ant-sid01-abc");
    assert.equal(normalizeCookieInput("sessionKey=sk-ant-sid01-abc"), "sessionKey=sk-ant-sid01-abc");
    assert.equal(
      normalizeCookieInput("Cookie: cf_clearance=x; sessionKey=sk-ant-sid01-abc"),
      "cf_clearance=x; sessionKey=sk-ant-sid01-abc",
    );
    assert.equal(normalizeCookieInput("   "), "");
    assert.equal(sessionKeyOf("cf_clearance=x; sessionKey=abc"), "abc");
    assert.equal(sessionKeyOf("cf_clearance=x"), "");
  });
});

describe("account payload", () => {
  const payload = {
    email_address: "free@example.com",
    memberships: [
      { organization: { uuid: "", name: "Broken" } },
      {
        organization: {
          uuid: "org-1",
          name: "Personal",
          analytics_subscription_plan: "claude_free",
          claude_ai_bootstrap_models_config: [
            { model: "claude-opus-5-5", name: "Opus 5.5" },
            { model: "claude-sonnet-5-5", name: "Sonnet 5.5", hard_limit: 200000 },
            { model: "claude-fable-5-1", name: "Fable 5.1", inactive: true },
            { model: "claude-haiku-5-5", name: "Haiku 5.5" },
          ],
        },
      },
    ],
  };

  it("parses the first usable organization and limits free plans to Sonnet/Haiku", () => {
    const account = parseAccount(payload);
    assert.ok(account);
    assert.equal(account.email, "free@example.com");
    assert.equal(account.orgId, "org-1");
    assert.equal(account.plan, "claude_free");
    assert.deepEqual(account.models, [
      { id: "claude-sonnet-5-5", name: "Sonnet 5.5", contextWindow: 200000 },
      { id: "claude-haiku-5-5", name: "Haiku 5.5" },
    ]);
    assert.equal(pickDefaultModel(account.models), "claude-sonnet-5-5");
  });

  it("keeps every active model on paid plans", () => {
    const paid = {
      email_address: "pro@example.com",
      memberships: [
        {
          organization: {
            ...payload.memberships[1]!.organization,
            analytics_subscription_plan: "claude_pro",
          },
        },
      ],
    };
    const account = parseAccount(paid);
    assert.deepEqual(
      account?.models.map((m) => m.id),
      ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"],
    );
    assert.equal(pickDefaultModel(account?.models ?? []), "claude-sonnet-5-5");
  });

  it("returns null for unusable payloads", () => {
    assert.equal(parseAccount(null), null);
    assert.equal(parseAccount({}), null);
    assert.equal(parseAccount({ memberships: [{ organization: {} }] }), null);
  });
});

describe("message_limit payload", () => {
  it("parses windows and the resolved session limit", () => {
    const usage = parseMessageLimit(usagePayload);
    assert.deepEqual(usage, {
      withinLimit: true,
      percent: 25,
      resetsAt: "2026-12-21T00:00:00.000Z",
      severity: "normal",
      windows: [
        { key: "5h", label: "5-hour limit", status: "ok", utilizationPercent: 25, resetsAtMs: 1790000000000 },
        { key: "7d", label: "7-day limit", status: "ok", utilizationPercent: 10, resetsAtMs: 1790500000000 },
      ],
    });
    assert.equal(usageWarning(usage), null);
    assert.match(usageWarning({ ...usage!, percent: 93 }) ?? "", /93% of your claude\.ai usage limit/);
    assert.match(usageWarning({ ...usage!, withinLimit: false }) ?? "", /limit is reached/);
    assert.equal(usageWarning(null), null);
  });

  it("falls back to the 5h window when resolved is missing", () => {
    const usage = parseMessageLimit({ type: "within_limit", windows: { "5h": { utilization: 0.4, resets_at: 100 } } });
    assert.equal(usage?.percent, 40);
    assert.equal(usage?.withinLimit, true);
    const over = parseMessageLimit({ type: "limit_reached", windows: {} });
    assert.equal(over?.withinLimit, false);
  });
});

describe("ClaudeWebClient against a fake claude.ai", () => {
  it("warm-up, account lookup, conversation creation and streaming completion", async () => {
    const fake = await startFakeClaude([
      {
        thinking: "secret chain of thought",
        text: "Hello world",
        textChunkSize: 3,
        model: "claude-sonnet-5-5",
        usage: usagePayload,
      },
    ]);
    try {
      const cookieChanges: string[] = [];
      const client = new ClaudeWebClient({
        cookie: "sk-ant-sid01-test",
        baseUrl: fake.url,
        timezone: "UTC",
        onCookieChange: (h) => cookieChanges.push(h),
      });

      await client.warmUp();
      assert.ok(client.cookieHeader.includes("__cf_bm=cfbm-1"), "CF cookie from /new is kept");

      const account = await client.getAccount();
      assert.equal(account.email, "free@example.com");
      assert.equal(account.orgId, "org-free-1");
      assert.equal(account.plan, "claude_free");
      assert.deepEqual(
        account.models.map((m) => m.id),
        ["claude-sonnet-5-5", "claude-haiku-5-5"],
      );

      const convId = await client.createConversation(account.orgId, "claude-sonnet-5-5");
      assert.match(convId, /^[0-9a-f-]{36}$/);

      const deltas: string[] = [];
      const result = await client.streamCompletion({
        orgId: account.orgId,
        conversationId: convId,
        prompt: "hi",
        model: "claude-sonnet-5-5",
        onTextDelta: (d) => deltas.push(d),
      });

      assert.equal(result.text, "Hello world");
      assert.equal(deltas.join(""), "Hello world");
      assert.ok(deltas.length > 1, "streamed in several deltas");
      assert.equal(result.stopReason, "end_turn");
      assert.equal(result.model, "claude-sonnet-5-5");
      assert.equal(result.usage?.percent, 25);
      assert.equal(result.usage?.withinLimit, true);
      assert.equal(result.messageUuid, "msg-uuid-1", "assistant message uuid comes from message_start");

      // Warm-up request looks like a browser navigating to the app.
      const warm = fake.requests.find((r) => r.url === "/new")!;
      assert.equal(warm.method, "GET");
      assert.match(String(warm.headers.accept), /text\/html/);
      assert.equal(warm.headers["sec-fetch-dest"], "document");
      assert.equal(warm.headers.cookie, "sessionKey=sk-ant-sid01-test");

      // Every API call carries the browser-ish headers and the cookie jar.
      const accountReq = fake.requests.find((r) => r.url === "/api/account")!;
      assert.equal(accountReq.headers.cookie, "sessionKey=sk-ant-sid01-test; __cf_bm=cfbm-1");
      assert.equal(accountReq.headers["user-agent"], DEFAULT_USER_AGENT);
      assert.equal(accountReq.headers.origin, fake.url);
      assert.equal(accountReq.headers.referer, `${fake.url}/new`);
      assert.equal(accountReq.headers["anthropic-client-platform"], "web_claude_ai");
      assert.equal(accountReq.headers["anthropic-client-version"], "1.0.0");
      assert.match(String(accountReq.headers["anthropic-anonymous-id"]), /^claudeai\.v1\.[0-9a-f-]{36}$/);
      assert.match(String(accountReq.headers["anthropic-device-id"]), /^[0-9a-f-]{36}$/);

      const createReq = fake.requests.find((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"))!;
      assert.equal(createReq.url, "/api/organizations/org-free-1/chat_conversations");
      assert.equal(createReq.headers["content-type"], "application/json");
      assert.deepEqual(createReq.body, {
        uuid: convId,
        name: "",
        include_conversation_preferences: true,
        model: "claude-sonnet-5-5",
      });

      const completion = fake.completions()[0]!;
      assert.equal(completion.url, `/api/organizations/org-free-1/chat_conversations/${convId}/completion`);
      assert.equal(completion.headers.accept, "text/event-stream");
      assert.equal(completion.headers["cache-control"], "no-cache");
      assert.equal(completion.headers.referer, `${fake.url}/chat/${convId}`);
      assert.equal(completion.body.prompt, "hi");
      assert.equal(completion.body.model, "claude-sonnet-5-5");
      assert.equal(completion.body.tools.length, 0);
      assert.equal(completion.body.rendering_mode, "messages");
      assert.equal(completion.body.timezone, "UTC");
      assert.equal(completion.body.parent_message_uuid, "00000000-0000-4000-8000-000000000000");
      assert.deepEqual(completion.body.attachments, []);
      assert.deepEqual(completion.body.files, []);
      assert.deepEqual(completion.body.sync_sources, []);
      assert.equal("max_tokens" in completion.body, false);
      assert.equal(completion.body.personalized_styles[0].type, "default");
      assert.equal(completion.body.personalized_styles[0].key, "Default");
      assert.match(completion.body.personalized_styles[0].prompt, /external tool interface/);

      // No sessionKey rotation happened here, only the CF cookie was new.
      assert.ok(cookieChanges.length >= 1);
      assert.ok(cookieChanges.every((h) => h.includes("sessionKey=sk-ant-sid01-test")));
    } finally {
      await fake.close();
    }
  });

  it("persists a rotated sessionKey from Set-Cookie and uses it on later requests", async () => {
    const fake = await startFakeClaude(
      [
        { text: "first" , rotateTo: "sk-ant-sid01-rotated" },
        { text: "second" },
      ],
      { rotateOnAccountTo: "sk-ant-sid01-rotated" },
    );
    try {
      const changes: string[] = [];
      const client = new ClaudeWebClient({
        cookie: "sessionKey=sk-ant-sid01-test",
        baseUrl: fake.url,
        onCookieChange: (h) => changes.push(h),
      });
      const account = await client.getAccount();
      assert.equal(sessionKeyOf(changes.at(-1) ?? ""), "sk-ant-sid01-rotated");
      assert.equal(sessionKeyOf(client.cookieHeader), "sk-ant-sid01-rotated");

      const convId = await client.createConversation(account.orgId);
      const firstResult = await client.streamCompletion({ orgId: account.orgId, conversationId: convId, prompt: "one" });
      const secondResult = await client.streamCompletion({
        orgId: account.orgId,
        conversationId: convId,
        prompt: "two",
        model: "claude-sonnet-5-5",
        parentMessageUuid: firstResult.messageUuid,
      });

      const [first, second] = fake.completions();
      assert.ok(String(first!.headers.cookie).includes("sessionKey=sk-ant-sid01-rotated"));
      assert.ok(String(second!.headers.cookie).includes("sessionKey=sk-ant-sid01-rotated"));
      // No model -> omitted from the payload.
      assert.equal("model" in first!.body, false);
      assert.equal(second!.body.prompt, "two");
      // Follow-ups are threaded through the previous assistant message uuid.
      assert.equal(firstResult.messageUuid, "msg-uuid-1");
      assert.equal(secondResult.messageUuid, "msg-uuid-2");
      assert.equal(first!.body.parent_message_uuid, "00000000-0000-4000-8000-000000000000");
      assert.equal(second!.body.parent_message_uuid, "msg-uuid-1");
    } finally {
      await fake.close();
    }
  });

  it("separates consecutive text blocks and ignores thinking between them", async () => {
    const events: Array<Record<string, unknown>> = [
      { type: "message_start", message: { id: "m", model: "claude-sonnet-5-5", uuid: "m-1", content: [] } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "secret" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "I'll take a look." } },
      { type: "content_block_stop", index: 1 },
      // The model's own server-side step (tool_use) happens here; no text is sent.
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t1", name: "analysis", input: {} } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"code":"ls"}' } },
      { type: "content_block_stop", index: 2 },
      { type: "content_block_start", index: 3, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 3, delta: { type: "text_delta", text: "Here is what I found." } },
      { type: "content_block_stop", index: 3 },
      { type: "message_delta", delta: { stop_reason: "end_turn" } },
      { type: "message_stop" },
    ];
    const rawSse = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    const fake = await startFakeClaude([{ rawSse }]);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: fake.url });
      const conv = await client.createConversation("org-free-1");
      const deltas: string[] = [];
      const result = await client.streamCompletion({
        orgId: "org-free-1",
        conversationId: conv,
        prompt: "hi",
        onTextDelta: (d) => deltas.push(d),
      });
      assert.equal(result.text, "I'll take a look.\n\nHere is what I found.");
      assert.equal(deltas.join(""), result.text, "the paragraph break is streamed too");
      assert.equal(result.messageUuid, "m-1");
    } finally {
      await fake.close();
    }
  });

  it("can look up the latest assistant message uuid from the conversation when the stream omits it", async () => {
    const fake = await startFakeClaude([{ text: "reply without uuid", omitMessageUuid: true }]);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: fake.url });
      const conv = await client.createConversation("org-free-1");
      const result = await client.streamCompletion({ orgId: "org-free-1", conversationId: conv, prompt: "hello" });
      assert.equal(result.messageUuid, null);
      assert.equal(await client.latestAssistantMessageUuid("org-free-1", conv), "msg-uuid-1");

      const lookup = fake.requests.find((r) => r.method === "GET" && r.url.endsWith(`/chat_conversations/${conv}`))!;
      assert.equal(lookup.headers.referer, `${fake.url}/chat/${conv}`);
    } finally {
      await fake.close();
    }
  });

  it("falls back to /api/organizations when /api/account is missing", async () => {
    const fake = await startFakeClaude([], { accountError: { status: 404, body: {} } });
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: fake.url });
      const account = await client.getAccount();
      assert.equal(account.orgId, "org-free-1");
      assert.equal(account.email, "");
      assert.deepEqual(account.models, []);
    } finally {
      await fake.close();
    }
  });

  it("sends a title when creating a conversation and can rename it later", async () => {
    const fake = await startFakeClaude([]);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: fake.url });
      const conv = await client.createConversation("org-free-1", "claude-sonnet-5-5", undefined, "Fix the parser");
      const create = fake.requests.find((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"))!;
      assert.equal(create.body.name, "Fix the parser");

      await client.renameConversation("org-free-1", conv, "Renamed chat");
      const put = fake.requests.find((r) => r.method === "PUT")!;
      assert.equal(put.url, `/api/organizations/org-free-1/chat_conversations/${conv}`);
      assert.equal(put.headers["content-type"], "application/json");
      assert.equal(put.headers.referer, `${fake.url}/chat/${conv}`);
      assert.equal(put.headers.cookie, "sessionKey=sk-ant-sid01-test");
      assert.deepEqual(put.body, { name: "Renamed chat" });

      await assert.rejects(
        client.renameConversation("org-free-1", "missing-conv", "x"),
        (err: unknown) => err instanceof ClaudeWebError && err.kind === "http" && err.status === 404,
      );
    } finally {
      await fake.close();
    }
  });

  it("deletes a conversation from history", async () => {
    const fake = await startFakeClaude([]);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: fake.url });
      const conv = await client.createConversation("org-free-1");
      await client.deleteConversation("org-free-1", conv);
      const del = fake.requests.find((r) => r.method === "DELETE")!;
      assert.equal(del.url, `/api/organizations/org-free-1/chat_conversations/${conv}`);
      assert.equal(del.headers.referer, `${fake.url}/chat/${conv}`);
      assert.deepEqual(del.body, { uuid: conv });
      // The conversation is gone, so a completion on it now fails.
      await assert.rejects(
        client.streamCompletion({ orgId: "org-free-1", conversationId: conv, prompt: "hi" }),
        (err: unknown) => err instanceof ClaudeWebError && err.kind === "http" && err.status === 404,
      );
    } finally {
      await fake.close();
    }
  });

  it("reports auth, Cloudflare, rate-limit, protocol, stream and network failures clearly", async () => {
    // 401 account_session_invalid
    const authFake = await startFakeClaude([]);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-wrong", baseUrl: authFake.url });
      await assert.rejects(client.getAccount(), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "auth");
        assert.equal(err.status, 401);
        assert.equal(err.code, "account_session_invalid");
        assert.match(describeWebError(err), /sessionKey is probably missing or expired/);
        return true;
      });
    } finally {
      await authFake.close();
    }

    const turns: FakeTurn[] = [
      { httpError: { status: 429, body: { error: { type: "rate_limit_error", message: "Too many requests" } } } },
      { httpError: { status: 403, headers: { "cf-mitigated": "challenge", "content-type": "text/html" }, body: "<html>challenge</html>" } },
      { httpError: { status: 200, headers: { "content-type": "text/html" }, body: "<html>unexpected</html>" } },
      { streamError: { type: "rate_limit_error", message: "Too many requests, slow down" } },
      { streamError: { type: "api_error", message: "Something broke" } },
      { text: "x".repeat(200), textChunkSize: 1, delayMs: 10 },
    ];
    const fake = await startFakeClaude(turns);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: fake.url });
      const conv = await client.createConversation("org-free-1");
      const base = { orgId: "org-free-1", conversationId: conv, model: "claude-sonnet-5-5" };

      await assert.rejects(client.streamCompletion({ ...base, prompt: "1" }), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "rate_limit");
        assert.equal(err.status, 429);
        assert.match(describeWebError(err), /usage limit/i);
        return true;
      });
      await assert.rejects(client.streamCompletion({ ...base, prompt: "2" }), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "cloudflare");
        assert.match(describeWebError(err), /CLAUDE_COOKIE/);
        return true;
      });
      await assert.rejects(client.streamCompletion({ ...base, prompt: "3" }), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "protocol");
        return true;
      });
      await assert.rejects(client.streamCompletion({ ...base, prompt: "4" }), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "rate_limit");
        assert.match(err.message, /slow down/);
        return true;
      });
      await assert.rejects(client.streamCompletion({ ...base, prompt: "5" }), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "stream");
        assert.equal(err.code, "api_error");
        return true;
      });

      const controller = new AbortController();
      let seen = "";
      await assert.rejects(
        client.streamCompletion({
          ...base,
          prompt: "6",
          signal: controller.signal,
          onTextDelta: (d) => {
            seen += d;
            if (seen.length >= 2) controller.abort();
          },
        }),
        (err: unknown) => {
          assert.ok(err instanceof ClaudeWebError);
          assert.equal(err.kind, "aborted");
          assert.equal(describeWebError(err), "Interrupted.");
          return true;
        },
      );
    } finally {
      await fake.close();
    }

    const offline = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: "http://127.0.0.1:9" });
    await assert.rejects(offline.getAccount(), (err: unknown) => {
      assert.ok(err instanceof ClaudeWebError);
      assert.equal(err.kind, "network");
      assert.match(describeWebError(err), /Could not reach claude\.ai/);
      return true;
    });
  });

  it("explains where to get a sessionKey", () => {
    const msg = noCredentialsMessage("C:\\Users\\me\\.raptor\\config.json");
    assert.match(msg, /sessionKey/);
    assert.match(msg, /CLAUDE_SESSION_KEY/);
    assert.match(msg, /CLAUDE_COOKIE/);
    assert.match(msg, /config\.json/);
  });

  it("exposes Retry-After on rate limits and fires onMessageStart when the stream opens", async () => {
    const fake = await startFakeClaude([
      {
        httpError: {
          status: 429,
          headers: { "retry-after": "7" },
          body: { error: { type: "rate_limit_error", message: "Too many requests" } },
        },
      },
      {
        httpError: { status: 429, body: { error: { type: "rate_limit_error", message: "Too many requests" } } },
      },
      {
        httpError: { status: 503, headers: { "retry-after": "3" }, body: "unavailable" },
      },
      { text: "hello" },
    ]);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: fake.url });
      const conv = await client.createConversation("org-free-1");
      const base = { orgId: "org-free-1", conversationId: conv, prompt: "hi" };

      await assert.rejects(client.streamCompletion({ ...base, prompt: "1" }), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "rate_limit");
        assert.equal(err.status, 429);
        assert.equal(err.retryAfterMs, 7000);
        return true;
      });
      await assert.rejects(client.streamCompletion({ ...base, prompt: "2" }), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "rate_limit");
        assert.equal(err.retryAfterMs, undefined);
        return true;
      });
      await assert.rejects(client.streamCompletion({ ...base, prompt: "3" }), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "http");
        assert.equal(err.status, 503);
        assert.equal(err.retryAfterMs, 3000);
        return true;
      });

      const events: string[] = [];
      const result = await client.streamCompletion({
        ...base,
        prompt: "4",
        onMessageStart: () => events.push("message-start"),
        onTextDelta: (d) => events.push(`delta:${d}`),
      });
      assert.equal(result.text, "hello");
      assert.equal(events[0], "message-start");
      assert.ok(events.includes("delta:hello"));
    } finally {
      await fake.close();
    }
  });

  it("stops reading the stream when shouldStop returns true and resolves with the text so far", async () => {
    const reply = "Start.\n```exec\ntext(1);\n```\nTRAILING PROSE THAT SHOULD NOT BE READ\n";
    const fake = await startFakeClaude([{ text: reply, textChunkSize: 5, delayMs: 2 }]);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: fake.url });
      const conv = await client.createConversation("org-free-1");
      const deltas: string[] = [];
      let polls = 0;
      const result = await client.streamCompletion({
        orgId: "org-free-1",
        conversationId: conv,
        prompt: "hi",
        onTextDelta: (d) => deltas.push(d),
        shouldStop: () => {
          polls++;
          return deltas.join("").includes("text(1);\n```\n");
        },
      });
      assert.equal(result.stoppedEarly, true);
      assert.ok(polls > 0);
      assert.equal(result.text, deltas.join(""));
      assert.match(result.text, /^Start\.\n```exec\ntext\(1\);\n```\n/);
      assert.ok(!result.text.includes("TRAILING PROSE"), "the rest of the reply is never read");
      assert.equal(result.messageUuid, "msg-uuid-1", "the message uuid from message_start is kept");
      assert.equal(result.stopReason, null, "stream end events after the stop point are not processed");
    } finally {
      await fake.close();
    }
  });

  it("reads the whole reply and reports stoppedEarly false without shouldStop or when it stays false", async () => {
    const reply = "All of it.\n```exec\ntext(1);\n```\nTrailing.\n";
    const fake = await startFakeClaude([
      { text: reply, textChunkSize: 6 },
      { text: reply, textChunkSize: 6 },
    ]);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: fake.url });
      const conv = await client.createConversation("org-free-1");
      const plain = await client.streamCompletion({ orgId: "org-free-1", conversationId: conv, prompt: "one" });
      assert.equal(plain.text, reply);
      assert.equal(plain.stoppedEarly, false);
      assert.equal(plain.stopReason, "end_turn");

      const watched = await client.streamCompletion({
        orgId: "org-free-1",
        conversationId: conv,
        prompt: "two",
        shouldStop: () => false,
      });
      assert.equal(watched.text, reply);
      assert.equal(watched.stoppedEarly, false);
      assert.equal(watched.stopReason, "end_turn");
    } finally {
      await fake.close();
    }
  });

  it("uploads binary files as multipart and sends inline attachments and uploaded file ids with a completion", async () => {
    const fake = await startFakeClaude([{ text: "seen" }]);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: fake.url });
      await client.warmUp();
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff]);
      const uuid = await client.uploadFile("org-free-1", "pixel shot.png", bytes, "image/png");
      assert.equal(uuid, "file-uuid-1");
      assert.equal(fake.uploads.length, 1);
      assert.equal(fake.uploads[0]!.url, "/api/org-free-1/upload");
      assert.equal(fake.uploads[0]!.fileName, "pixel shot.png");
      assert.equal(fake.uploads[0]!.contentType, "image/png");
      assert.deepEqual(fake.uploads[0]!.bytes, bytes, "multipart upload preserves the file bytes");

      const uploadReq = fake.requests.find((r) => r.url === "/api/org-free-1/upload")!;
      assert.match(String(uploadReq.headers["content-type"]), /^multipart\/form-data; boundary=/);
      assert.equal(uploadReq.headers.referer, `${fake.url}/new`);
      assert.match(String(uploadReq.headers.cookie), /sessionKey=sk-ant-sid01-test/);
      assert.match(String(uploadReq.headers.cookie), /__cf_bm=cfbm-1/);

      const conv = await client.createConversation("org-free-1");
      const attachment = {
        file_name: "notes.md",
        file_type: "text/markdown",
        file_size: 5,
        extracted_content: "hello",
      };
      const result = await client.streamCompletion({
        orgId: "org-free-1",
        conversationId: conv,
        prompt: "look at these",
        attachments: [attachment],
        files: [uuid],
      });
      assert.equal(result.text, "seen");
      const [completion] = fake.completions();
      assert.deepEqual(completion!.body.attachments, [attachment]);
      assert.deepEqual(completion!.body.files, [uuid]);
    } finally {
      await fake.close();
    }
  });

  it("reports upload failures and missing file ids as ClaudeWebError", async () => {
    const failing = await startFakeClaude([], {
      uploadError: { status: 413, body: { error: { type: "invalid_request_error", message: "file too large" } } },
    });
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: failing.url });
      await assert.rejects(client.uploadFile("org-free-1", "big.png", Buffer.from([0, 1]), "image/png"), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "http");
        assert.equal(err.status, 413);
        assert.match(err.message, /Uploading big\.png failed \(HTTP 413: file too large\)/);
        return true;
      });
      await assert.rejects(client.uploadFile("org-free-1", "big.png", Buffer.from([0, 1]), "image/png"), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.match(describeWebError(err), /Uploading big\.png failed/);
        return true;
      });
    } finally {
      await failing.close();
    }

    const unauth = await startFakeClaude([]);
    try {
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-wrong", baseUrl: unauth.url });
      await assert.rejects(client.uploadFile("org-free-1", "a.pdf", Buffer.from([0, 1]), "application/pdf"), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "auth");
        assert.equal(err.status, 401);
        return true;
      });
    } finally {
      await unauth.close();
    }

    // A 200 response without file_uuid is a protocol error.
    const http = await import("node:http");
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address() as import("node:net").AddressInfo;
      const client = new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: `http://127.0.0.1:${address.port}` });
      await assert.rejects(client.uploadFile("org-free-1", "a.bin", Buffer.from([0, 1])), (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "protocol");
        assert.match(err.message, /did not include a file_uuid/);
        return true;
      });
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("hermetic test guard", () => {
  it("refuses live claude.ai hosts under RAPTOR_TEST while allowing loopback and explicit opt-out", () => {
    assert.throws(
      () => new ClaudeWebClient({ cookie: "sk-ant-sid01-test", baseUrl: "https://claude.ai", env: { RAPTOR_TEST: "1" } }),
      (err: unknown) => {
        assert.ok(err instanceof ClaudeWebError);
        assert.equal(err.kind, "network");
        assert.match(err.message, /Refusing to contact/);
        return true;
      },
    );
    assert.doesNotThrow(
      () =>
        new ClaudeWebClient({
          cookie: "sk-ant-sid01-test",
          baseUrl: "http://127.0.0.1:9",
          env: { RAPTOR_TEST: "1" },
        }),
    );
    assert.doesNotThrow(
      () =>
        new ClaudeWebClient({
          cookie: "sk-ant-sid01-test",
          baseUrl: "https://claude.ai",
          env: { RAPTOR_TEST: "1", RAPTOR_ALLOW_LIVE: "1" },
        }),
    );
  });
});
