import { ToolError, type ToolNamespace, type ToolSpec } from "./types.js";
import { asObject, errorMessage, getOptionalPositiveInt, getString } from "./validate.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_BODY_BYTES = 2_000_000;
const DEFAULT_MAX_CHARS = 20_000;
const MAX_MAX_CHARS = 100_000;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  trade: "™",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  times: "×",
  divide: "÷",
  laquo: "«",
  raquo: "»",
};

export function decodeHtmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named ?? match;
  });
}

/** Convert HTML to compact readable text: scripts/styles/comments removed, blocks on their own lines. */
export function htmlToText(html: string): string {
  let text = html.replace(/<!--[\s\S]*?-->/g, " ");
  // Drop elements whose contents are not page text.
  text = text.replace(/<(script|style|noscript|template|svg|canvas|iframe)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  text = text.replace(/<(script|style|noscript|template|svg|canvas|iframe)\b[^>]*\/>/gi, " ");
  text = text.replace(/<(script|style|noscript|template|svg|canvas|iframe)\b[^>]*>[\s\S]*$/gi, " ");
  text = text.replace(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/gi, (_m, title: string) => `\n${title}\n`);
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<hr\b[^>]*\/?>/gi, "\n\n");
  text = text.replace(/<li\b[^>]*>/gi, "\n- ");
  text = text.replace(/<\/(li|p|div|h[1-6]|tr|blockquote|pre|section|article|header|footer|main|nav|ul|ol|table|dl|dt|dd|figure|figcaption|form|fieldset|address|aside)\s*>/gi, "\n");
  text = text.replace(/<(p|div|h[1-6]|tr|blockquote|pre|section|article|header|footer|main|nav|ul|ol|table|dl|dt|dd|figure|figcaption|form|fieldset|address|aside)\b[^>]*>/gi, "\n");
  text = text.replace(/<\/t[dh]\s*>/gi, "\t");
  // Any remaining tag: drop it. Generic tags like <span> just disappear.
  text = text.replace(/<[^>]*>/g, "");
  text = decodeHtmlEntities(text);
  text = text.replace(/\r\n?/g, "\n");
  // Collapse whitespace on each line; blank lines and leading/trailing blanks are dropped.
  const lines = text
    .split("\n")
    .map((line) =>
      line
        .replace(/[ \f\v]+/g, " ")
        .replace(/\t+/g, "\t")
        .replace(/^[ \t]+|[ \t]+$/g, ""),
    );
  const out: string[] = [];
  for (const line of lines) {
    if (line.length > 0) out.push(line);
  }
  return out.join("\n");
}

function isTextualContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase();
  if (lower.length === 0) return true;
  if (lower.startsWith("text/")) return true;
  return /(json|xml|javascript|ecmascript|x-www-form-urlencoded|yaml|csv|markdown)/.test(lower);
}

function isHtmlContentType(contentType: string): boolean {
  return /text\/html|application\/xhtml\+xml/i.test(contentType);
}

function looksLikeHtml(body: string): boolean {
  return /^\s*(<!doctype\s+html|<html\b)/i.test(body);
}

function detectCharset(contentType: string): string {
  const match = /charset\s*=\s*"?([a-zA-Z0-9._-]+)"?/i.exec(contentType);
  return match?.[1] ?? "utf-8";
}

function fetchErrorDetail(err: unknown): string {
  if (err instanceof Error) {
    const cause = (err as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message.length > 0) return cause.message;
    if (cause !== null && typeof cause === "object" && "code" in cause) {
      const code = (cause as { code?: unknown }).code;
      if (typeof code === "string" && code.length > 0) return code;
    }
    return err.message;
  }
  return String(err);
}

async function readBodyCapped(res: Response): Promise<{ buf: Uint8Array; truncated: boolean }> {
  const reader = res.body?.getReader();
  if (reader === undefined) {
    const all = new Uint8Array(await res.arrayBuffer());
    if (all.length <= MAX_BODY_BYTES) return { buf: all, truncated: false };
    return { buf: all.subarray(0, MAX_BODY_BYTES), truncated: true };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined || value.length === 0) continue;
    if (total + value.length > MAX_BODY_BYTES) {
      const remaining = MAX_BODY_BYTES - total;
      if (remaining > 0) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
      }
      truncated = true;
      try {
        await reader.cancel();
      } catch {
        /* body already closed */
      }
      break;
    }
    chunks.push(value);
    total += value.length;
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.length;
  }
  return { buf, truncated };
}

async function fetchImpl(args: unknown, getSignal?: () => AbortSignal | undefined) {
  const tool = "web.fetch";
  const o = asObject(args, tool);
  const rawUrl = getString(o, "url", tool);
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ToolError(`${tool}: invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ToolError(`${tool}: only http and https URLs are supported (got "${parsed.protocol}")`);
  }
  const format = o["format"];
  if (format !== undefined && format !== null && format !== "text" && format !== "raw") {
    throw new ToolError(`${tool}: "format" must be "text" or "raw" when provided`);
  }
  const maxChars = Math.min(getOptionalPositiveInt(o, "maxChars", tool) ?? DEFAULT_MAX_CHARS, MAX_MAX_CHARS);
  const timeoutMs = Math.min(getOptionalPositiveInt(o, "timeoutMs", tool) ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);

  const outerSignal = getSignal?.();
  if (outerSignal?.aborted) throw new ToolError(`${tool}: interrupted`);
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = () => controller.abort();
  outerSignal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    let res: Response;
    try {
      res = await fetch(parsed.toString(), {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: {
          "User-Agent": "freecode-cli/0.1 (+https://claude.ai)",
          Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5",
        },
      });
    } catch (err) {
      if (timedOut) throw new ToolError(`${tool}: timed out after ${timeoutMs} ms fetching ${rawUrl}`);
      if (outerSignal?.aborted) throw new ToolError(`${tool}: interrupted`);
      throw new ToolError(`${tool}: request failed for ${rawUrl}: ${fetchErrorDetail(err)}`);
    }

    const contentType = res.headers.get("content-type") ?? "";
    if (!isTextualContentType(contentType)) {
      try {
        await res.body?.cancel();
      } catch {
        /* ignore */
      }
      throw new ToolError(`${tool}: unsupported content type "${contentType}"; only text responses are returned`);
    }

    let raw: { buf: Uint8Array; truncated: boolean };
    try {
      raw = await readBodyCapped(res);
    } catch (err) {
      if (timedOut) throw new ToolError(`${tool}: timed out after ${timeoutMs} ms fetching ${rawUrl}`);
      if (outerSignal?.aborted) throw new ToolError(`${tool}: interrupted`);
      throw new ToolError(`${tool}: response body failed for ${rawUrl}: ${fetchErrorDetail(err)}`);
    }

    if (raw.buf.includes(0)) {
      throw new ToolError(`${tool}: response looks binary (contains NUL bytes); only text responses are returned`);
    }

    let decoded: string;
    try {
      decoded = new TextDecoder(detectCharset(contentType)).decode(raw.buf);
    } catch {
      decoded = new TextDecoder("utf-8").decode(raw.buf);
    }

    let text = decoded;
    const html = isHtmlContentType(contentType) || looksLikeHtml(decoded);
    if (format !== "raw" && html) text = htmlToText(decoded);
    const cutByChars = text.length > maxChars;
    if (cutByChars) text = text.slice(0, maxChars);
    const truncated = raw.truncated || cutByChars;

    return {
      status: res.status,
      url: res.url || parsed.toString(),
      contentType,
      text,
      truncated,
      bytes: raw.buf.length,
    };
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

export function createWebNamespace(opts: {
  /** Signal for the current turn, so an interrupt cancels an in-flight fetch. */
  getSignal?: () => AbortSignal | undefined;
} = {}): ToolNamespace {
  const tools: ToolSpec[] = [
    {
      name: "fetch",
      description:
        "Fetch an http(s) URL with GET and return its text. HTML is converted to readable text unless format is \"raw\" (then the body is returned unchanged). Returns status, final url, contentType, text, bytes and truncated. Non-2xx responses are returned as data, not thrown. Bodies are capped at 2 MB and text at maxChars (default 20000, max 100000); default timeout 15000 ms (max 60000). Only textual content types are returned; binary responses throw.",
      signature:
        "function fetch(args: { url: string; format?: \"text\" | \"raw\"; maxChars?: number; timeoutMs?: number }): Promise<{ status: number; url: string; contentType: string; text: string; truncated: boolean; bytes: number }>;",
      run: (args) => fetchImpl(args, opts.getSignal),
    },
  ];
  return { name: "web", tools };
}
