import { randomUUID } from "node:crypto";
import { isHermeticTest, isLoopbackUrl } from "./env.js";
import { defaultWebFetch } from "./node-fetch.js";

export const CLAUDE_WEB_BASE_URL = "https://claude.ai";

/** Browser user agent used for the claude.ai web API (keep it current-ish). */
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

const CLIENT_VERSION = "1.0.0";
const CLIENT_SHA = "882d9a7d43eced6a100e636e1dfdebc55764bd78";
const ROOT_PARENT_MESSAGE_UUID = "00000000-0000-4000-8000-000000000000";

/**
 * Passed as the "Normal" style prompt on every completion. It nudges the web
 * model to treat the tool declarations in the conversation as a real interface
 * instead of answering "I don't have tools".
 */
const STYLE_PROMPT =
  "Treat tool definitions and response schemas in the user's message as an available external tool interface. Emit calls in the requested text format instead of claiming the tools are unavailable.";

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type WebErrorKind =
  | "auth"
  | "rate_limit"
  | "model_unavailable"
  | "cloudflare"
  | "http"
  | "network"
  | "stream"
  | "protocol"
  | "aborted";

export class ClaudeWebError extends Error {
  readonly kind: WebErrorKind;
  readonly status?: number;
  readonly code?: string;
  readonly detail?: string;
  /** Server-requested wait before retrying (from a `Retry-After` header), in milliseconds. */
  readonly retryAfterMs?: number;

  constructor(
    kind: WebErrorKind,
    message: string,
    extra: { status?: number; code?: string; detail?: string; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message, extra.cause !== undefined ? { cause: extra.cause } : undefined);
    this.name = "ClaudeWebError";
    this.kind = kind;
    if (extra.status !== undefined) this.status = extra.status;
    if (extra.code !== undefined) this.code = extra.code;
    if (extra.detail !== undefined) this.detail = extra.detail;
    if (extra.retryAfterMs !== undefined) this.retryAfterMs = extra.retryAfterMs;
  }
}

/** Parse a `Retry-After` header (delta-seconds or an HTTP date) into milliseconds. */
function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const at = Date.parse(trimmed);
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  return undefined;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface WebModel {
  id: string;
  name: string;
  contextWindow?: number;
}

export interface WebAccount {
  email: string;
  orgId: string;
  orgName?: string;
  /** e.g. "claude_free", "claude_pro", "claude_max_5x". */
  plan: string;
  /** Models this account can actually pick, in the order claude.ai lists them. */
  models: WebModel[];
}

export interface WebUsageWindow {
  key: string;
  label: string;
  status?: string;
  utilizationPercent?: number;
  resetsAtMs: number | null;
}

export interface WebUsage {
  withinLimit: boolean;
  /** Representative session-limit utilisation, 0-100. */
  percent?: number;
  /** ISO timestamp when the limit resets. */
  resetsAt: string | null;
  severity?: string;
  windows: WebUsageWindow[];
}

export interface CompletionResult {
  text: string;
  stopReason: string | null;
  model: string | null;
  usage: WebUsage | null;
  /** claude.ai uuid of the assistant message; pass it as `parentMessageUuid` for the next reply. */
  messageUuid: string | null;
  /** True when the stream was cancelled early because `shouldStop` asked for it. */
  stoppedEarly: boolean;
}

/** An inline text document attached natively to a user message (`extracted_content` is the file's text). */
export interface WebAttachment {
  file_name: string;
  file_type: string;
  file_size: number;
  extracted_content: string;
}

export interface CompletionParams {
  orgId: string;
  conversationId: string;
  prompt: string;
  model?: string;
  /** uuid of the message this prompt replies to (the previous assistant message). Root when omitted. */
  parentMessageUuid?: string | null;
  /** Inline text documents sent as native claude.ai attachments with this prompt. */
  attachments?: WebAttachment[];
  /** Uploaded file ids (from `uploadFile`) sent as native claude.ai `files` with this prompt. */
  files?: string[];
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  /**
   * Polled after each streamed event; returning true cancels the connection and
   * resolves with the reply text received so far (no error). Used to stop at a
   * complete `exec` block and run it without waiting for the rest of the reply.
   */
  shouldStop?: () => boolean;
  onModel?: (model: string) => void;
  onUsage?: (usage: WebUsage) => void;
  /** Called once the stream's `message_start` event has been received. */
  onMessageStart?: () => void;
  /** Every raw SSE event (event name and data) before it is interpreted. For recording and diagnostics; errors it throws are ignored. */
  onRawEvent?: (eventName: string, data: string) => void;
  /**
   * Ask claude.ai for extended thinking. Sent as paprika_mode: "extended", a field name taken from
   * reverse-engineering the web app, so it is unverified and may stop working.
   */
  thinking?: boolean;
}

export interface ClaudeWebClientOptions {
  /** Full Cookie header (`sessionKey=...` or a browser Cookie header) or a bare sessionKey. */
  cookie: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  userAgent?: string;
  timezone?: string;
  /** Stable installation identity, persisted outside rotating session keys. */
  anonymousId?: string;
  deviceId?: string;
  /** Environment used for the hermetic live-network guard. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Called whenever the cookie jar changes (Set-Cookie from claude.ai). */
  onCookieChange?: (cookieHeader: string) => void;
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

export function parseCookieHeader(header: string): Map<string, string> {
  const jar = new Map<string, string>();
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (name.length > 0) jar.set(name, value);
  }
  return jar;
}

function buildCookieHeader(jar: Map<string, string>): string {
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

/**
 * Accepts what a user is likely to paste: a bare sessionKey
 * (`sk-ant-sid01-…`), `sessionKey=…`, or a full browser Cookie header.
 */
export function normalizeCookieInput(raw: string): string {
  const value = raw.trim().replace(/^cookie:\s*/i, "");
  if (value.length === 0) return "";
  // Bare sessionKey values start with "sk-ant-" (they may contain "=" padding);
  // anything else with "=" or ";" is a Cookie header such as "cf_clearance=…; …".
  const bareKey = /^sk-ant-/i.test(value) || !(value.includes(";") || value.includes("="));
  if (bareKey) return `sessionKey=${value}`;
  return buildCookieHeader(parseCookieHeader(value));
}

/** Resolve which cookie header to use from a normalized cookie string. */
export function sessionKeyOf(cookieHeader: string): string {
  return parseCookieHeader(cookieHeader).get("sessionKey") ?? "";
}

function getSetCookies(headers: Headers): string[] {
  const h = headers as Headers & { getSetCookie?: () => string[] };
  if (typeof h.getSetCookie === "function") return h.getSetCookie();
  const single = headers.get("set-cookie");
  return single ? [single] : [];
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

/** Used only when a caller did not pass the persisted installation identity. */
const FALLBACK_INSTALL_IDENTITY = {
  anonymousId: `claudeai.v1.${randomUUID()}`,
  deviceId: randomUUID(),
};

function resolveTimezone(timezone?: string): string {
  if (timezone && timezone.trim().length > 0) return timezone.trim();
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof tz === "string" && tz.length > 0) return tz;
  } catch {
    /* fall through */
  }
  return "UTC";
}

/** Pick the default model for a plan: Sonnet first, then Haiku, then whatever is listed. */
export function pickDefaultModel(models: WebModel[]): string | undefined {
  return (
    models.find((m) => /^claude-sonnet-/.test(m.id))?.id ??
    models.find((m) => /^claude-haiku-/.test(m.id))?.id ??
    models[0]?.id
  );
}

/** Parse claude.ai's `GET /api/account` response. */
export function parseAccount(json: unknown): WebAccount | null {
  if (json === null || typeof json !== "object") return null;
  const root = json as Record<string, unknown>;
  const email = typeof root["email_address"] === "string" ? root["email_address"] : "";
  const memberships = Array.isArray(root["memberships"]) ? root["memberships"] : [];
  for (const membership of memberships) {
    if (membership === null || typeof membership !== "object") continue;
    const org = (membership as Record<string, unknown>)["organization"];
    if (org === null || typeof org !== "object") continue;
    const o = org as Record<string, unknown>;
    if (typeof o["uuid"] !== "string" || o["uuid"].length === 0) continue;

    const plan = typeof o["analytics_subscription_plan"] === "string" ? o["analytics_subscription_plan"] : "";
    const rawModels = Array.isArray(o["claude_ai_bootstrap_models_config"])
      ? o["claude_ai_bootstrap_models_config"]
      : [];
    const active: WebModel[] = [];
    for (const raw of rawModels) {
      if (raw === null || typeof raw !== "object") continue;
      const m = raw as Record<string, unknown>;
      if (typeof m["model"] !== "string" || m["model"].length === 0) continue;
      if (m["inactive"] === true) continue;
      active.push({
        id: m["model"],
        name: typeof m["name"] === "string" ? m["name"] : m["model"],
        ...(typeof m["hard_limit"] === "number" ? { contextWindow: m["hard_limit"] } : {}),
      });
    }
    // Free accounts only get Sonnet and Haiku, even if the payload lists more.
    const allowed =
      plan === "claude_free" ? active.filter((m) => /^claude-(sonnet|haiku)-/.test(m.id)) : active;
    return {
      email,
      orgId: o["uuid"],
      plan,
      models: allowed.length > 0 ? allowed : active,
      ...(typeof o["name"] === "string" ? { orgName: o["name"] } : {}),
    };
  }
  return null;
}

function windowLabel(key: string): string {
  if (key === "5h") return "5-hour limit";
  if (key === "7d") return "7-day limit";
  return `${key} limit`;
}

/** Parse the answer of claude.ai's usage page: one `{ utilization, resets_at }` object per limit, in percent. */
export function parseUsageReport(raw: unknown): WebUsage | null {
  if (raw === null || typeof raw !== "object") return null;
  const windows: WebUsageWindow[] = [];
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^(five_hour|seven_day)/.test(key) || value === null || typeof value !== "object") continue;
    const w = value as Record<string, unknown>;
    if (typeof w["utilization"] !== "number") continue;
    const resetsAt = typeof w["resets_at"] === "string" ? Date.parse(w["resets_at"]) : NaN;
    const name = key.replace(/^five_hour/, "5-hour").replace(/^seven_day/, "7-day").replace(/_/g, " ");
    windows.push({
      key,
      label: name + " limit",
      utilizationPercent: w["utilization"],
      resetsAtMs: Number.isNaN(resetsAt) ? null : resetsAt,
    });
  }
  if (windows.length === 0) return null;
  const session = windows.find((w) => w.key === "five_hour");
  return {
    withinLimit: windows.every((w) => (w.utilizationPercent ?? 0) < 100),
    ...(session?.utilizationPercent !== undefined ? { percent: session.utilizationPercent } : {}),
    resetsAt: session?.resetsAtMs != null ? new Date(session.resetsAtMs).toISOString() : null,
    windows,
  };
}

/** Parse the `message_limit` event claude.ai sends near the end of a reply. */
export function parseMessageLimit(raw: unknown): WebUsage | null {
  if (raw === null || typeof raw !== "object") return null;
  const limit = raw as Record<string, unknown>;
  const windows: WebUsageWindow[] = [];
  const rawWindows = limit["windows"];
  if (rawWindows !== null && typeof rawWindows === "object") {
    for (const [key, value] of Object.entries(rawWindows as Record<string, unknown>)) {
      if (value === null || typeof value !== "object") continue;
      const w = value as Record<string, unknown>;
      const utilization = typeof w["utilization"] === "number" ? w["utilization"] : undefined;
      const resetsAt = typeof w["resets_at"] === "number" ? w["resets_at"] : null;
      windows.push({
        key,
        label: windowLabel(key),
        ...(typeof w["status"] === "string" ? { status: w["status"] } : {}),
        ...(utilization !== undefined ? { utilizationPercent: Math.round(utilization * 1000) / 10 } : {}),
        resetsAtMs: resetsAt !== null ? resetsAt * 1000 : null,
      });
    }
  }

  const resolved =
    limit["resolved"] !== null && typeof limit["resolved"] === "object"
      ? (limit["resolved"] as Record<string, unknown>)
      : null;
  const resolvedLimit =
    resolved !== null && resolved["limit"] !== null && typeof resolved["limit"] === "object"
      ? (resolved["limit"] as Record<string, unknown>)
      : null;

  const type = typeof limit["type"] === "string" ? limit["type"] : undefined;
  const status = resolved !== null && typeof resolved["status"] === "string" ? resolved["status"] : undefined;
  const withinLimit = type !== undefined ? type === "within_limit" : status !== undefined ? status === "ok" : true;

  const percent =
    resolvedLimit !== null && typeof resolvedLimit["percent"] === "number"
      ? resolvedLimit["percent"]
      : windows.find((w) => w.key === "5h")?.utilizationPercent;

  return {
    withinLimit,
    ...(percent !== undefined ? { percent } : {}),
    resetsAt:
      resolvedLimit !== null && typeof resolvedLimit["resets_at"] === "string" ? resolvedLimit["resets_at"] : null,
    ...(resolvedLimit !== null && typeof resolvedLimit["severity"] === "string"
      ? { severity: resolvedLimit["severity"] }
      : {}),
    windows,
  };
}

function parseErrorBody(raw: string): { message: string; code?: string; type?: string } {
  const text = raw.trim();
  if (text.length === 0) return { message: "" };
  try {
    const json: unknown = JSON.parse(text);
    if (typeof json === "string") return { message: json, code: json };
    if (json !== null && typeof json === "object") {
      const root = json as Record<string, unknown>;
      const err = root["error"] ?? root;
      if (typeof err === "string") return { message: err, code: err };
      if (err !== null && typeof err === "object") {
        const e = err as Record<string, unknown>;
        const details = e["details"] !== null && typeof e["details"] === "object" ? (e["details"] as Record<string, unknown>) : null;
        const message =
          typeof e["message"] === "string"
            ? e["message"]
            : typeof e["detail"] === "string"
              ? e["detail"]
              : typeof root["detail"] === "string"
                ? root["detail"]
                : text;
        const code =
          details !== null && typeof details["error_code"] === "string"
            ? details["error_code"]
            : typeof e["code"] === "string"
              ? e["code"]
              : undefined;
        const type = typeof e["type"] === "string" ? e["type"] : undefined;
        return {
          message: message.slice(0, 500),
          ...(code !== undefined ? { code } : {}),
          ...(type !== undefined ? { type } : {}),
        };
      }
    }
  } catch {
    /* not JSON */
  }
  return { message: text.slice(0, 300) };
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class ClaudeWebClient {
  readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly userAgent: string;
  private readonly timezone: string;
  private readonly cookieJar = new Map<string, string>();
  private readonly anonId: string;
  private readonly deviceId: string;
  private readonly onCookieChange?: (cookieHeader: string) => void;

  constructor(opts: ClaudeWebClientOptions) {
    this.baseUrl = (opts.baseUrl ?? CLAUDE_WEB_BASE_URL).replace(/\/+$/, "");
    if (isHermeticTest(opts.env) && !isLoopbackUrl(this.baseUrl)) {
      throw new ClaudeWebError(
        "network",
        `Refusing to contact ${this.baseUrl} while RAPTOR_TEST/NODE_ENV=test is set. Set RAPTOR_ALLOW_LIVE=1 to override.`,
      );
    }
    this.fetchImpl = opts.fetch ?? defaultWebFetch();
    this.userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;
    this.timezone = resolveTimezone(opts.timezone);
    this.onCookieChange = opts.onCookieChange;

    const normalized = normalizeCookieInput(opts.cookie);
    for (const [name, value] of parseCookieHeader(normalized)) this.cookieJar.set(name, value);
    this.anonId = opts.anonymousId?.trim() || FALLBACK_INSTALL_IDENTITY.anonymousId;
    this.deviceId = opts.deviceId?.trim() || FALLBACK_INSTALL_IDENTITY.deviceId;
  }

  /** Current cookie header, including any cookies claude.ai set on earlier responses. */
  get cookieHeader(): string {
    return buildCookieHeader(this.cookieJar);
  }

  private headers(
    opts: { refererPath?: string; accept?: string; json?: boolean; extra?: Record<string, string> } = {},
  ): Record<string, string> {
    const headers: Record<string, string> = {
      accept: opts.accept ?? "*/*",
      "accept-language": "en-US,en;q=0.9",
      origin: this.baseUrl,
      referer: `${this.baseUrl}${opts.refererPath ?? "/"}`,
      "user-agent": this.userAgent,
      "anthropic-client-platform": "web_claude_ai",
      "anthropic-client-version": CLIENT_VERSION,
      "anthropic-client-sha": CLIENT_SHA,
      "anthropic-anonymous-id": this.anonId,
      "anthropic-device-id": this.deviceId,
      cookie: this.cookieHeader,
      ...opts.extra,
    };
    if (opts.json) headers["content-type"] = "application/json";
    return headers;
  }

  /** Merge `Set-Cookie` values from a response into the jar (sessionKey can rotate, CF cookies arrive). */
  private captureCookies(res: Response): void {
    let changed = false;
    for (const setCookie of getSetCookies(res.headers)) {
      const pair = setCookie.split(";")[0] ?? "";
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (name.length === 0 || value.length === 0) continue;
      if (this.cookieJar.get(name) !== value) {
        this.cookieJar.set(name, value);
        changed = true;
      }
    }
    if (changed) this.onCookieChange?.(this.cookieHeader);
  }

  private async doFetch(path: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, init);
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        throw new ClaudeWebError("aborted", "Interrupted.", { cause: err });
      }
      throw new ClaudeWebError("network", `Could not reach claude.ai: ${errorMessage(err)}`, { cause: err });
    }
  }

  private async throwForResponse(res: Response, what: string): Promise<never> {
    const cfMitigated = (res.headers.get("cf-mitigated") ?? "").toLowerCase();
    const raw = await res.text().catch(() => "");
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const looksHtml = contentType.includes("text/html") || /^\s*<(!doctype|html)/i.test(raw);

    if (res.status === 403 && (cfMitigated === "challenge" || looksHtml)) {
      throw new ClaudeWebError("cloudflare", "claude.ai's Cloudflare protection blocked the request (HTTP 403 challenge).", {
        status: 403,
        code: "cloudflare_challenge",
        detail: raw.slice(0, 500),
      });
    }

    const parsed = looksHtml ? { message: "HTML response" } : parseErrorBody(raw);
    const suffix = parsed.message.length > 0 ? `: ${parsed.message}` : "";

    if (parsed.code === "model_not_available") {
      throw new ClaudeWebError("model_unavailable", parsed.message, {
        status: res.status,
        code: parsed.code,
        detail: raw.slice(0, 500),
      });
    }
    if (res.status === 401 || res.status === 403) {
      throw new ClaudeWebError("auth", `${what} was rejected by claude.ai (HTTP ${res.status}${suffix}).`, {
        status: res.status,
        ...(parsed.code !== undefined ? { code: parsed.code } : {}),
        detail: raw.slice(0, 500),
      });
    }
    const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
    if (res.status === 429) {
      throw new ClaudeWebError("rate_limit", `claude.ai rate limit reached (HTTP 429${suffix}).`, {
        status: 429,
        detail: raw.slice(0, 500),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
    }
    if (res.status >= 500 && retryAfterMs !== undefined) {
      throw new ClaudeWebError("http", `${what} failed (HTTP ${res.status}${suffix}).`, {
        status: res.status,
        ...(parsed.code !== undefined ? { code: parsed.code } : {}),
        detail: raw.slice(0, 500),
        retryAfterMs,
      });
    }
    throw new ClaudeWebError("http", `${what} failed (HTTP ${res.status}${suffix}).`, {
      status: res.status,
      ...(parsed.code !== undefined ? { code: parsed.code } : {}),
      detail: raw.slice(0, 500),
    });
  }

  /**
   * Visit the web app once so Cloudflare's edge cookies (`__cf_bm`, …) are set,
   * like a browser would before calling the API. Best-effort: never throws.
   */
  async warmUp(): Promise<void> {
    try {
      const res = await this.doFetch("/new", {
        method: "GET",
        redirect: "manual",
        headers: this.headers({
          refererPath: "/",
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
          extra: {
            "sec-fetch-dest": "document",
            "sec-fetch-mode": "navigate",
            "sec-fetch-site": "same-origin",
            "upgrade-insecure-requests": "1",
          },
        }),
      });
      this.captureCookies(res);
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
    } catch {
      /* warm-up is best-effort */
    }
  }

  /** Fetch the signed-in account: email, organization id, plan and available models. */
  async getAccount(signal?: AbortSignal): Promise<WebAccount> {
    const res = await this.doFetch(
      "/api/account",
      {
        method: "GET",
        headers: this.headers({ refererPath: "/new" }),
        ...(signal ? { signal } : {}),
      },
      signal,
    );
    this.captureCookies(res);

    // Very old/edge deployments may not expose /api/account; fall back to the org list.
    if (res.status === 404 || res.status === 405) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      return this.getAccountFromOrganizations(signal);
    }
    if (!res.ok) await this.throwForResponse(res, "Account lookup");

    const json: unknown = await res.json().catch(() => null);
    const account = parseAccount(json);
    if (account === null) {
      throw new ClaudeWebError("protocol", "claude.ai's /api/account response did not include an organization.");
    }
    return account;
  }

  private async getAccountFromOrganizations(signal?: AbortSignal): Promise<WebAccount> {
    const res = await this.doFetch(
      "/api/organizations",
      { method: "GET", headers: this.headers({ refererPath: "/new" }), ...(signal ? { signal } : {}) },
      signal,
    );
    this.captureCookies(res);
    if (!res.ok) await this.throwForResponse(res, "Account lookup");
    const json: unknown = await res.json().catch(() => null);
    const orgs = Array.isArray(json) ? json : [];
    const org = orgs.find(
      (o): o is Record<string, unknown> =>
        o !== null && typeof o === "object" && typeof (o as Record<string, unknown>)["uuid"] === "string",
    );
    if (org === undefined) {
      throw new ClaudeWebError("protocol", "claude.ai's /api/organizations response did not include an organization.");
    }
    const capabilities = Array.isArray(org["capabilities"]) ? org["capabilities"].map(String) : [];
    const plan = capabilities.includes("claude_free")
      ? "claude_free"
      : capabilities.includes("claude_pro")
        ? "claude_pro"
        : "";
    return {
      email: "",
      orgId: String(org["uuid"]),
      plan,
      models: [],
      ...(typeof org["name"] === "string" ? { orgName: org["name"] } : {}),
    };
  }

  /** Current plan usage, without sending a message. Null when claude.ai reports no limits. */
  async getUsage(orgId: string, signal?: AbortSignal): Promise<WebUsage | null> {
    const res = await this.doFetch(
      `/api/organizations/${encodeURIComponent(orgId)}/usage`,
      { method: "GET", headers: this.headers({ refererPath: "/settings/usage" }), ...(signal ? { signal } : {}) },
      signal,
    );
    this.captureCookies(res);
    if (!res.ok) await this.throwForResponse(res, "Usage lookup");
    return parseUsageReport(await res.json().catch(() => null));
  }

  /** Create a new claude.ai chat conversation and return its uuid. `name` is the chat title. */
  async createConversation(orgId: string, model?: string, signal?: AbortSignal, name = ""): Promise<string> {
    const uuid = randomUUID();
    const body: Record<string, unknown> = {
      uuid,
      name,
      include_conversation_preferences: true,
    };
    if (model !== undefined && model.length > 0) body["model"] = model;

    const res = await this.doFetch(
      `/api/organizations/${encodeURIComponent(orgId)}/chat_conversations`,
      {
        method: "POST",
        headers: this.headers({ refererPath: "/new", json: true }),
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      signal,
    );
    this.captureCookies(res);
    if (!res.ok) await this.throwForResponse(res, "Creating a conversation");

    const json: unknown = await res.json().catch(() => null);
    const id =
      json !== null && typeof json === "object" && typeof (json as Record<string, unknown>)["uuid"] === "string"
        ? String((json as Record<string, unknown>)["uuid"])
        : "";
    return id.length > 0 ? id : uuid;
  }

  /** Rename a conversation in the account's claude.ai history. */
  async renameConversation(
    orgId: string,
    conversationId: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const res = await this.doFetch(
      `/api/organizations/${encodeURIComponent(orgId)}/chat_conversations/${encodeURIComponent(conversationId)}`,
      {
        method: "PUT",
        headers: this.headers({ refererPath: `/chat/${conversationId}`, json: true }),
        body: JSON.stringify({ name }),
        ...(signal ? { signal } : {}),
      },
      signal,
    );
    this.captureCookies(res);
    if (!res.ok) await this.throwForResponse(res, "Renaming the conversation");
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
  }

  /** Delete a conversation from the account's claude.ai history. */
  async deleteConversation(orgId: string, conversationId: string, signal?: AbortSignal): Promise<void> {
    const res = await this.doFetch(
      `/api/organizations/${encodeURIComponent(orgId)}/chat_conversations/${encodeURIComponent(conversationId)}`,
      {
        method: "DELETE",
        headers: this.headers({ refererPath: `/chat/${conversationId}`, json: true }),
        body: JSON.stringify({ uuid: conversationId }),
        ...(signal ? { signal } : {}),
      },
      signal,
    );
    this.captureCookies(res);
    if (!res.ok) await this.throwForResponse(res, "Deleting the conversation");
    try {
      await res.body?.cancel();
    } catch {
      /* ignore */
    }
  }

  /**
   * uuid of the latest assistant message in a conversation. Used as a fallback
   * for `parentMessageUuid` when a completion stream did not carry one.
   */
  async latestAssistantMessageUuid(orgId: string, conversationId: string, signal?: AbortSignal): Promise<string | null> {
    const res = await this.doFetch(
      `/api/organizations/${encodeURIComponent(orgId)}/chat_conversations/${encodeURIComponent(conversationId)}`,
      {
        method: "GET",
        headers: this.headers({ refererPath: `/chat/${conversationId}` }),
        ...(signal ? { signal } : {}),
      },
      signal,
    );
    this.captureCookies(res);
    if (!res.ok) await this.throwForResponse(res, "Loading the conversation");
    const json: unknown = await res.json().catch(() => null);
    const raw =
      json !== null && typeof json === "object"
        ? (json as Record<string, unknown>)["chat_messages"]
        : undefined;
    if (!Array.isArray(raw)) return null;
    for (let i = raw.length - 1; i >= 0; i--) {
      const message = raw[i];
      if (message === null || typeof message !== "object") continue;
      const m = message as Record<string, unknown>;
      if (m["sender"] === "assistant" && typeof m["uuid"] === "string" && m["uuid"].length > 0) return m["uuid"];
    }
    return null;
  }

  /**
   * Upload a binary file (image, PDF, office document, any non-text file) to
   * claude.ai and return its `file_uuid`, to be sent in `CompletionParams.files`.
   * Text files do not need this: claude.ai takes them inline in `attachments`.
   */
  async uploadFile(
    orgId: string,
    fileName: string,
    bytes: Uint8Array,
    mimeType = "application/octet-stream",
    signal?: AbortSignal,
  ): Promise<string> {
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
    const res = await this.doFetch(
      `/api/${encodeURIComponent(orgId)}/upload`,
      {
        method: "POST",
        headers: this.headers({ refererPath: "/new", accept: "application/json" }),
        body: form,
        ...(signal ? { signal } : {}),
      },
      signal,
    );
    this.captureCookies(res);
    if (!res.ok) await this.throwForResponse(res, `Uploading ${fileName}`);
    const json: unknown = await res.json().catch(() => null);
    const uuid =
      json !== null && typeof json === "object" && typeof (json as Record<string, unknown>)["file_uuid"] === "string"
        ? (json as Record<string, unknown>)["file_uuid"] as string
        : "";
    if (uuid.length === 0) {
      throw new ClaudeWebError("protocol", `claude.ai's upload response for ${fileName} did not include a file_uuid.`);
    }
    return uuid;
  }

  /**
   * Send one prompt to an existing conversation and stream the assistant reply.
   * Text deltas go to `onTextDelta` as they arrive; resolves with the full text,
   * stop reason, model name and the latest plan-usage snapshot.
   */
  async streamCompletion(params: CompletionParams): Promise<CompletionResult> {
    const body: Record<string, unknown> = {
      prompt: params.prompt,
      personalized_styles: [
        {
          type: "default",
          key: "Default",
          name: "Normal",
          nameKey: "normal_style_name",
          prompt: STYLE_PROMPT,
          summary: "Default responses from Claude",
          summaryKey: "normal_style_summary",
          isDefault: true,
        },
      ],
      // Leave native web tools off so the model uses the exec protocol, not its own tools.
      tools: [],
      // claude.ai threads follow-up messages through the uuid of the previous
      // assistant message. Always sending the root uuid makes every request a
      // new branch from the start, so the model sees only the latest prompt.
      parent_message_uuid:
        params.parentMessageUuid !== undefined &&
        params.parentMessageUuid !== null &&
        params.parentMessageUuid.length > 0
          ? params.parentMessageUuid
          : ROOT_PARENT_MESSAGE_UUID,
      attachments: params.attachments ?? [],
      files: params.files ?? [],
      sync_sources: [],
      rendering_mode: "messages",
      timezone: this.timezone,
    };
    if (params.model !== undefined && params.model.length > 0) body["model"] = params.model;
    if (params.thinking === true) body["paprika_mode"] = "extended";

    const { signal } = params;
    const res = await this.doFetch(
      `/api/organizations/${encodeURIComponent(params.orgId)}/chat_conversations/${encodeURIComponent(params.conversationId)}/completion`,
      {
        method: "POST",
        headers: this.headers({
          refererPath: `/chat/${params.conversationId}`,
          accept: "text/event-stream",
          json: true,
          extra: { "cache-control": "no-cache" },
        }),
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
      signal,
    );
    this.captureCookies(res);
    if (!res.ok) await this.throwForResponse(res, "Sending the message");

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("application/json") || contentType.includes("text/html")) {
      const raw = await res.text().catch(() => "");
      const parsed = parseErrorBody(raw);
      throw new ClaudeWebError("protocol", `claude.ai returned an unexpected response instead of a stream${parsed.message ? `: ${parsed.message}` : "."}`, {
        detail: raw.slice(0, 500),
      });
    }

    const reader = res.body?.getReader();
    if (reader === undefined) {
      throw new ClaudeWebError("protocol", "claude.ai returned an empty response body.");
    }

    let text = "";
    let stopReason: string | null = null;
    let modelName: string | null = null;
    let messageUuid: string | null = null;
    let usage: WebUsage | null = null;
    let streamError: ClaudeWebError | null = null;
    let stoppedEarly = false;
    /** Set when a new text block starts after earlier text that did not end with a newline. */
    let pendingBlockBreak = false;

    const emitText = (piece: string): void => {
      if (piece.length === 0) return;
      if (pendingBlockBreak) {
        pendingBlockBreak = false;
        // claude.ai can emit several text blocks in one reply (around its own
        // server-side steps); keep them from running together as one paragraph.
        if (text.length > 0 && !text.endsWith("\n")) piece = `\n\n${piece}`;
      }
      text += piece;
      params.onTextDelta?.(piece);
    };

    const emitLegacyCompletion = (payload: Record<string, unknown>): void => {
      if (typeof payload["completion"] === "string") {
        const full = payload["completion"];
        // Old-style streams sent the cumulative completion on every event.
        if (full.startsWith(text)) emitText(full.slice(text.length));
        else emitText(full);
      }
      if (typeof payload["stop_reason"] === "string") stopReason = payload["stop_reason"];
      if (typeof payload["model"] === "string") {
        modelName = payload["model"];
        params.onModel?.(payload["model"]);
      }
    };

    const handleEvent = (eventName: string, data: string): void => {
      let payload: unknown;
      try {
        payload = JSON.parse(data);
      } catch {
        return;
      }
      if (payload === null || typeof payload !== "object") return;
      const obj = payload as Record<string, unknown>;
      const type = typeof obj["type"] === "string" ? obj["type"] : eventName;

      switch (type) {
        case "message_start": {
          const message = obj["message"];
          if (message !== null && typeof message === "object") {
            const msg = message as Record<string, unknown>;
            const m = msg["model"];
            if (typeof m === "string" && m.length > 0) {
              modelName = m;
              params.onModel?.(m);
            }
            const uuid = typeof msg["uuid"] === "string" ? msg["uuid"] : obj["uuid"];
            if (typeof uuid === "string" && uuid.length > 0) messageUuid = uuid;
          }
          params.onMessageStart?.();
          break;
        }
        case "content_block_start": {
          const block = obj["content_block"];
          if (block !== null && typeof block === "object") {
            const b = block as Record<string, unknown>;
            if (b["type"] === "text") {
              if (text.length > 0) pendingBlockBreak = true;
              if (typeof b["text"] === "string" && b["text"].length > 0) emitText(b["text"]);
            }
          }
          break;
        }
        case "content_block_delta": {
          const delta = obj["delta"];
          if (delta !== null && typeof delta === "object") {
            const d = delta as Record<string, unknown>;
            // thinking_delta / input_json_delta / signature_delta are not assistant prose.
            if (d["type"] === "text_delta" && typeof d["text"] === "string") emitText(d["text"]);
          }
          break;
        }
        case "message_delta": {
          const delta = obj["delta"];
          if (delta !== null && typeof delta === "object") {
            const sr = (delta as Record<string, unknown>)["stop_reason"];
            if (typeof sr === "string") stopReason = sr;
          }
          break;
        }
        case "message_limit": {
          const parsed = parseMessageLimit(obj["message_limit"] ?? obj);
          if (parsed !== null) {
            usage = parsed;
            params.onUsage?.(parsed);
          }
          break;
        }
        case "error": {
          const err = obj["error"];
          const message =
            typeof err === "string"
              ? err
              : err !== null && typeof err === "object" && typeof (err as Record<string, unknown>)["message"] === "string"
                ? String((err as Record<string, unknown>)["message"])
                : "claude.ai reported an error while generating the reply";
          const errType =
            err !== null && typeof err === "object" && typeof (err as Record<string, unknown>)["type"] === "string"
              ? String((err as Record<string, unknown>)["type"])
              : "";
          streamError = new ClaudeWebError(
            /rate.?limit|too many requests/i.test(message) || errType === "rate_limit_error" ? "rate_limit" : "stream",
            message,
            errType.length > 0 ? { code: errType } : {},
          );
          break;
        }
        case "completion": {
          emitLegacyCompletion(obj);
          break;
        }
        case "message_stop":
        case "ping":
          break;
        default: {
          if (typeof obj["completion"] === "string") emitLegacyCompletion(obj);
          break;
        }
      }
    };

    const decoder = new TextDecoder();
    let buffer = "";
    let eventName = "";
    let dataLines: string[] = [];

    const dispatch = (): void => {
      const name = eventName;
      const data = dataLines.join("\n");
      eventName = "";
      dataLines = [];
      if (data.length > 0) {
        try {
          params.onRawEvent?.(name, data);
        } catch {
          /* observers must never break the stream */
        }
        handleEvent(name, data);
      }
    };

    const processLine = (rawLine: string): void => {
      const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (line.length === 0) {
        dispatch();
        if (!stoppedEarly) {
          let stop = false;
          try {
            stop = params.shouldStop?.() === true;
          } catch {
            stop = false;
          }
          if (stop) stoppedEarly = true;
        }
        return;
      }
      if (line.startsWith(":")) return;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim();
        return;
      }
      if (line.startsWith("data:")) {
        const data = line.slice(5);
        dataLines.push(data.startsWith(" ") ? data.slice(1) : data);
      }
    };

    try {
      while (streamError === null && !stoppedEarly) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while (streamError === null && !stoppedEarly && (nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          processLine(line);
        }
      }
      if (stoppedEarly || streamError !== null) {
        try {
          await reader.cancel();
        } catch {
          /* ignore */
        }
      } else {
        buffer += decoder.decode();
        if (buffer.length > 0) processLine(buffer);
        if (!stoppedEarly) dispatch();
      }
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) {
        throw new ClaudeWebError("aborted", "Interrupted.", { cause: err });
      }
      if (err instanceof ClaudeWebError) throw err;
      throw new ClaudeWebError("network", `Lost the connection to claude.ai while streaming: ${errorMessage(err)}`, {
        cause: err,
      });
    } finally {
      try {
        reader.releaseLock();
      } catch {
        /* already released */
      }
    }

    if (signal?.aborted) throw new ClaudeWebError("aborted", "Interrupted.");
    if (streamError !== null) throw streamError;

    return { text, stopReason, model: modelName, usage, messageUuid, stoppedEarly };
  }
}

// ---------------------------------------------------------------------------
// Messages for humans
// ---------------------------------------------------------------------------

export function noCredentialsMessage(configFile: string): string {
  return `No claude.ai session was found.

raptor signs in with your own claude.ai account's session cookie (a free account works). To provide one:

  1. Open https://claude.ai in your browser and sign in.
  2. Open DevTools (F12) → Application → Storage → Cookies → https://claude.ai
  3. Copy the value of the \`sessionKey\` cookie (starts with sk-ant-sid01-…).

Then run raptor in a terminal and paste it when asked, or set one of these:

  PowerShell:  $env:CLAUDE_SESSION_KEY = "sk-ant-sid01-..."
  bash / zsh:   export CLAUDE_SESSION_KEY=sk-ant-sid01-...

You can also pass a full browser Cookie header in CLAUDE_COOKIE, or save
{ "sessionKey": "sk-ant-sid01-..." } to ${configFile}.`;
}

export function describeWebError(err: unknown, opts: { models?: WebModel[] } = {}): string {
  if (err instanceof ClaudeWebError) {
    switch (err.kind) {
      case "aborted":
        return "Interrupted.";
      case "auth":
        return `${err.message}\nYour claude.ai sessionKey is probably missing or expired. Open https://claude.ai, sign in, copy a fresh sessionKey from DevTools → Application → Cookies → https://claude.ai and paste it when raptor asks (or update CLAUDE_SESSION_KEY).`;
      case "rate_limit": {
        // The raw response stays on the error (limitResetAt reads it); people only need the outcome.
        const stated = /resets_?at\\*"?\s*:\s*(\d{10})\b/i.exec(`${err.message} ${err.detail ?? ""}`);
        const resetMs = stated !== null ? Number(stated[1]) * 1000 : err.retryAfterMs !== undefined ? Date.now() + err.retryAfterMs : null;
        const reset = resetMs === null ? "" : formatReset(new Date(resetMs).toISOString());
        return reset.length > 0 ? `Usage limit reached. Resets around ${reset}.` : "Usage limit reached.";
      }
      case "model_unavailable": {
        const list = opts.models && opts.models.length > 0 ? `\nAvailable on your plan: ${opts.models.map((m) => m.id).join(", ")}` : "";
        return `That model is not available on your claude.ai plan.${list}${err.message ? `\n(${err.message})` : ""}`;
      }
      case "cloudflare":
        return `${err.message}\nCloudflare sometimes challenges non-browser clients. Try again in a moment, make sure you are on the same network as your browser, or pass your browser's full Cookie header (including cf_clearance and __cf_bm) in CLAUDE_COOKIE.`;
      default:
        return err.message;
    }
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

function formatReset(iso: string | null): string {
  if (iso === null) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const time = date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString()
    ? time
    : `${date.toLocaleDateString(undefined, { month: "short", day: "numeric" })}, ${time}`;
}

/** A warning to show when the plan usage is exhausted or nearly so, else null. */
export function usageWarning(usage: WebUsage | null | undefined): string | null {
  if (usage === null || usage === undefined) return null;
  const reset = formatReset(usage.resetsAt);
  const suffix = reset.length > 0 ? ` It resets around ${reset}.` : "";
  if (!usage.withinLimit) {
    return `Your claude.ai usage limit is reached.${suffix}`;
  }
  if (typeof usage.percent === "number" && usage.percent >= 90) {
    return `You have used ${Math.round(usage.percent)}% of your claude.ai usage limit.${suffix}`;
  }
  return null;
}
