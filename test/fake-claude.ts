import http from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeTurn {
  /** Raw assistant reply text (may contain ```exec blocks). */
  text?: string;
  /** Split text into deltas of this many characters (default: one delta). */
  textChunkSize?: number;
  /** Thinking text streamed before the answer; clients must ignore it. */
  thinking?: string;
  stopReason?: string;
  model?: string;
  /** Leave `message.uuid` out of message_start (to exercise the conversation-lookup fallback). */
  omitMessageUuid?: boolean;
  /** `message_limit` payload sent before message_stop. */
  usage?: Record<string, unknown>;
  /** Return an HTTP error instead of streaming. */
  httpError?: { status: number; body?: unknown; headers?: Record<string, string> };
  /** Emit an SSE `error` event before closing the stream. */
  streamError?: { type?: string; message: string };
  /** Rotate the sessionKey with a Set-Cookie header on this completion. */
  rotateTo?: string;
  /** After serving this completion, stop accepting this sessionKey (simulates an expired session). */
  revokeSessionKey?: string;
  /** Delay between SSE events, in milliseconds. */
  delayMs?: number;
  /** Raw SSE body to send instead of the generated stream. */
  rawSse?: string;
}

export interface FakeClaudeOptions {
  /** sessionKey values the fake accepts (default: ["sk-ant-sid01-test"]). */
  sessionKeys?: string[];
  email?: string;
  plan?: string;
  orgId?: string;
  orgName?: string;
  models?: Array<Record<string, unknown>>;
  /** If set, `/api/account` answers with this status/body/headers instead. */
  accountError?: { status: number; body?: unknown; headers?: Record<string, string> };
  /** If set, `/api/account` rotates the sessionKey via Set-Cookie. */
  rotateOnAccountTo?: string;
  /** If set, uploads answer with this status/body instead of a file_uuid. */
  uploadError?: { status: number; body?: unknown };
}

export interface FakeUpload {
  url: string;
  fileName: string;
  contentType: string;
  bytes: Buffer;
  fileUuid: string;
}

export interface FakeRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  // Request JSON is deliberately untyped test data.
  body: any;
}

export interface FakeClaude {
  /** Base URL to pass as CLAUDE_BASE_URL. */
  url: string;
  requests: FakeRequest[];
  /** Requests to the completion endpoint, in order. */
  completions(): FakeRequest[];
  /** Multipart file uploads received on `/api/{org}/upload`, in order. */
  uploads: FakeUpload[];
  close(): Promise<void>;
}

interface ParsedMultipart {
  fileName: string;
  contentType: string;
  bytes: Buffer;
}

/** Pull the first file part out of a multipart/form-data body (enough for the client's single `file` field). */
function parseMultipartFile(contentTypeHeader: string, raw: Buffer): ParsedMultipart | null {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentTypeHeader);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2] ?? "";
  if (boundary.length === 0) return null;
  const delimiter = Buffer.from("--" + boundary);
  const start = raw.indexOf(delimiter);
  if (start === -1) return null;
  const headerStart = start + delimiter.length + 2; // skip leading CRLF
  const headerEnd = raw.indexOf("\r\n\r\n", headerStart);
  if (headerEnd === -1) return null;
  const headers = raw.subarray(headerStart, headerEnd).toString("utf8");
  const fileNameMatch = /filename="([^"]*)"/i.exec(headers) ?? /filename=([^;\r\n]+)/i.exec(headers);
  const partTypeMatch = /content-type:\s*([^\r\n]+)/i.exec(headers);
  const next = raw.indexOf(Buffer.from("\r\n--" + boundary), headerEnd + 4);
  if (next === -1) return null;
  return {
    fileName: fileNameMatch?.[1] ?? "",
    contentType: partTypeMatch?.[1]?.trim() ?? "application/octet-stream",
    bytes: raw.subarray(headerEnd + 4, next),
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sessionKeyFromCookie(header: string | string[] | undefined): string {
  const raw = Array.isArray(header) ? header.join("; ") : (header ?? "");
  const m = /(?:^|;\s*)sessionKey=([^;]+)/.exec(raw);
  return m?.[1] ?? "";
}

/**
 * A tiny local stand-in for claude.ai's web API: account lookup, conversation
 * creation, and the completion SSE stream. It speaks the same shapes the real
 * site does (as far as the client needs), so the CLI can be tested end-to-end
 * without a sessionKey or network access.
 */
export async function startFakeClaude(script: FakeTurn[], options: FakeClaudeOptions = {}): Promise<FakeClaude> {
  const acceptedKeys = new Set(options.sessionKeys ?? ["sk-ant-sid01-test"]);
  const requests: FakeRequest[] = [];
  const uploads: FakeUpload[] = [];
  const conversations = new Map<string, { uuid: string; name: string; model?: string }>();
  const messagesByConversation = new Map<string, Array<{ uuid: string; sender: string; text: string }>>();
  const orgId = options.orgId ?? "org-free-1";
  let turn = 0;

  const accountBody = () => ({
    email_address: options.email ?? "free@example.com",
    memberships: [
      {
        organization: {
          uuid: orgId,
          name: options.orgName ?? "Personal",
          analytics_subscription_plan: options.plan ?? "claude_free",
          claude_ai_bootstrap_models_config: options.models ?? [
            { model: "claude-sonnet-5-5", name: "Sonnet 5.5", hard_limit: 200000 },
            { model: "claude-haiku-5-5", name: "Haiku 5.5", hard_limit: 200000 },
            { model: "claude-opus-5-5", name: "Opus 5.5", hard_limit: 200000 },
            { model: "claude-fable-5-1", name: "Fable 5.1", inactive: true },
          ],
        },
      },
    ],
  });

  const unauthorized = (res: http.ServerResponse) => {
    res.writeHead(401, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: "authentication_error",
          message: "Invalid session key",
          details: { error_code: "account_session_invalid" },
        },
      }),
    );
  };

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const rawBuf = Buffer.concat(chunks);
    const raw = rawBuf.toString("utf8");
    let body: unknown = raw;
    try {
      body = raw.length > 0 ? JSON.parse(raw) : null;
    } catch {
      /* keep raw text */
    }
    const method = req.method ?? "";
    const url = req.url ?? "";
    requests.push({ method, url, headers: req.headers, body });

    if (method === "GET" && url === "/new") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "set-cookie": ["__cf_bm=cfbm-1; Path=/; HttpOnly; Secure; SameSite=None"],
      });
      res.end("<!doctype html><html><body>claude.ai fake</body></html>");
      return;
    }

    if (method === "GET" && url === "/api/account") {
      if (options.accountError) {
        res.writeHead(options.accountError.status, options.accountError.headers ?? { "content-type": "application/json" });
        res.end(
          typeof options.accountError.body === "string"
            ? options.accountError.body
            : JSON.stringify(options.accountError.body ?? {}),
        );
        return;
      }
      const key = sessionKeyFromCookie(req.headers.cookie);
      if (!acceptedKeys.has(key)) {
        unauthorized(res);
        return;
      }
      const headers: Record<string, string | string[]> = { "content-type": "application/json" };
      if (options.rotateOnAccountTo) {
        acceptedKeys.add(options.rotateOnAccountTo);
        headers["set-cookie"] = [`sessionKey=${options.rotateOnAccountTo}; Path=/; HttpOnly; Secure`];
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify(accountBody()));
      return;
    }

    if (method === "GET" && url === "/api/organizations") {
      const key = sessionKeyFromCookie(req.headers.cookie);
      if (!acceptedKeys.has(key)) return unauthorized(res);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ uuid: orgId, name: options.orgName ?? "Personal" }]));
      return;
    }

    const uploadMatch = /^\/api\/([^/]+)\/upload$/.exec(url);
    if (method === "POST" && uploadMatch) {
      const key = sessionKeyFromCookie(req.headers.cookie);
      if (!acceptedKeys.has(key)) return unauthorized(res);
      if (options.uploadError) {
        res.writeHead(options.uploadError.status, { "content-type": "application/json" });
        res.end(
          typeof options.uploadError.body === "string"
            ? options.uploadError.body
            : JSON.stringify(options.uploadError.body ?? { error: { type: "error", message: `HTTP ${options.uploadError.status}` } }),
        );
        return;
      }
      const header = req.headers["content-type"];
      const parsed = parseMultipartFile(Array.isArray(header) ? header.join("; ") : (header ?? ""), rawBuf);
      if (parsed === null) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "invalid_request_error", message: "missing file part" } }));
        return;
      }
      const fileUuid = `file-uuid-${uploads.length + 1}`;
      uploads.push({ url, fileName: parsed.fileName, contentType: parsed.contentType, bytes: Buffer.from(parsed.bytes), fileUuid });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ file_uuid: fileUuid }));
      return;
    }

    const createMatch = /^\/api\/organizations\/([^/]+)\/chat_conversations$/.exec(url);
    if (method === "POST" && createMatch) {
      const key = sessionKeyFromCookie(req.headers.cookie);
      if (!acceptedKeys.has(key)) return unauthorized(res);
      const b = (body ?? {}) as Record<string, unknown>;
      const uuid = typeof b["uuid"] === "string" ? b["uuid"] : `conv-${conversations.size + 1}`;
      const conv = {
        uuid,
        name: typeof b["name"] === "string" ? b["name"] : "",
        ...(typeof b["model"] === "string" ? { model: b["model"] } : {}),
      };
      conversations.set(uuid, conv);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(conv));
      return;
    }

    const completionMatch = /^\/api\/organizations\/([^/]+)\/chat_conversations\/([^/]+)\/completion$/.exec(url);
    if (method === "POST" && completionMatch) {
      const key = sessionKeyFromCookie(req.headers.cookie);
      if (!acceptedKeys.has(key)) return unauthorized(res);
      const convId = completionMatch[2] ?? "";
      if (!conversations.has(convId)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "not_found_error", message: "conversation not found" } }));
        return;
      }
      const step = script[turn++];
      if (!step) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "api_error", message: "fake script exhausted" } }));
        return;
      }
      if (step.httpError) {
        res.writeHead(step.httpError.status, {
          "content-type": "application/json",
          ...(step.httpError.headers ?? {}),
        });
        res.end(
          typeof step.httpError.body === "string"
            ? step.httpError.body
            : JSON.stringify(step.httpError.body ?? { error: { type: "error", message: `HTTP ${step.httpError.status}` } }),
        );
        return;
      }
      if (step.revokeSessionKey !== undefined) acceptedKeys.delete(step.revokeSessionKey);

      const headers: Record<string, string | string[]> = {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      };
      if (step.rotateTo) {
        acceptedKeys.add(step.rotateTo);
        headers["set-cookie"] = [`sessionKey=${step.rotateTo}; Path=/; HttpOnly; Secure`];
      }
      res.writeHead(200, headers);
      res.on("error", () => {});

      if (step.rawSse !== undefined) {
        res.end(step.rawSse);
        return;
      }

      const delay = step.delayMs ?? 0;
      const send = async (payload: Record<string, unknown>, event?: string) => {
        if (res.destroyed || res.writableEnded) return;
        const prefix = event ? `event: ${event}\n` : "";
        try {
          res.write(`${prefix}data: ${JSON.stringify(payload)}\n\n`);
        } catch {
          return;
        }
        if (delay > 0) await sleep(delay);
      };

      const requestedModel = body !== null && typeof body === "object" ? (body as { model?: unknown }).model : undefined;
      const model = step.model ?? (typeof requestedModel === "string" ? requestedModel : "claude-sonnet-5-5");
      const reqParent =
        body !== null && typeof body === "object" && typeof (body as { parent_message_uuid?: unknown }).parent_message_uuid === "string"
          ? (body as { parent_message_uuid: string }).parent_message_uuid
          : "00000000-0000-4000-8000-000000000000";
      const assistantUuid = `msg-uuid-${turn}`;
      const history = messagesByConversation.get(convId) ?? [];
      history.push({
        uuid: `user-uuid-${turn}`,
        sender: "human",
        text:
          body !== null && typeof body === "object" && typeof (body as { prompt?: unknown }).prompt === "string"
            ? (body as { prompt: string }).prompt
            : "",
      });
      history.push({ uuid: assistantUuid, sender: "assistant", text: step.text ?? "" });
      messagesByConversation.set(convId, history);

      await send({ type: "ping" });
      await send({
        type: "message_start",
        message: {
          id: `msg_fake_${turn}`,
          type: "message",
          role: "assistant",
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          ...(step.omitMessageUuid ? {} : { uuid: assistantUuid }),
          parent_uuid: reqParent,
        },
      });

      let index = 0;
      if (step.thinking !== undefined && step.thinking.length > 0) {
        await send({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
        await send({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: step.thinking } });
        await send({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: "sig" } });
        await send({ type: "content_block_stop", index });
        index++;
      }

      if (step.text !== undefined && step.text.length > 0) {
        await send({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
        const size = step.textChunkSize ?? step.text.length;
        for (let offset = 0; offset < step.text.length; offset += size) {
          await send({
            type: "content_block_delta",
            index,
            delta: { type: "text_delta", text: step.text.slice(offset, offset + size) },
          });
        }
        await send({ type: "content_block_stop", index });
        index++;
      }

      if (step.streamError) {
        await send({
          type: "error",
          error: { type: step.streamError.type ?? "api_error", message: step.streamError.message },
        });
        res.end();
        return;
      }

      await send({
        type: "message_delta",
        delta: { stop_reason: step.stopReason ?? "end_turn", stop_sequence: null },
      });
      if (step.usage) {
        await send({ type: "message_limit", message_limit: step.usage });
      }
      await send({ type: "message_stop" });
      res.end();
      return;
    }

    const getMatch = /^\/api\/organizations\/([^/]+)\/chat_conversations\/([^/]+)$/.exec(url);
    if (method === "GET" && getMatch) {
      const key = sessionKeyFromCookie(req.headers.cookie);
      if (!acceptedKeys.has(key)) return unauthorized(res);
      const convId = getMatch[2] ?? "";
      const conv = conversations.get(convId);
      if (!conv) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "not_found_error", message: "conversation not found" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...conv, chat_messages: messagesByConversation.get(convId) ?? [] }));
      return;
    }

    const updateMatch = /^\/api\/organizations\/([^/]+)\/chat_conversations\/([^/]+)$/.exec(url);
    if (method === "PUT" && updateMatch) {
      const key = sessionKeyFromCookie(req.headers.cookie);
      if (!acceptedKeys.has(key)) return unauthorized(res);
      const convId = updateMatch[2] ?? "";
      const conv = conversations.get(convId);
      if (!conv) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "not_found_error", message: "conversation not found" } }));
        return;
      }
      const b = (body ?? {}) as Record<string, unknown>;
      if (typeof b["name"] === "string") conv.name = b["name"];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(conv));
      return;
    }

    const deleteMatch = /^\/api\/organizations\/([^/]+)\/chat_conversations\/([^/]+)$/.exec(url);
    if (method === "DELETE" && deleteMatch) {
      const key = sessionKeyFromCookie(req.headers.cookie);
      if (!acceptedKeys.has(key)) return unauthorized(res);
      const convId = deleteMatch[2] ?? "";
      if (!conversations.has(convId)) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { type: "not_found_error", message: "conversation not found" } }));
        return;
      }
      conversations.delete(convId);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ uuid: convId }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { type: "not_found_error", message: `no fake route for ${method} ${url}` } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    completions: () => requests.filter((r) => r.method === "POST" && r.url.endsWith("/completion")),
    uploads,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
