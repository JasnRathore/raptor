import { envVar } from "./env.js";
import https from "node:https";
import http from "node:http";
import { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/**
 * A minimal `fetch` built on node:http(s). Bun's own fetch has a TLS
 * fingerprint that claude.ai's Cloudflare protection challenges (HTTP 403), so
 * under Bun the web client uses this instead. Supports what ClaudeWebClient
 * needs: method, string body, header record, abort signal, streamed response
 * bodies and multiple Set-Cookie headers.
 */
export const nodeFetch: typeof fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : (input as Request).url);
  const method = (init?.method ?? "GET").toUpperCase();
  const headers: Record<string, string> = {};
  new Headers(init?.headers as ConstructorParameters<typeof Headers>[0]).forEach((value, name) => {
    headers[name] = value;
  });
  if (headers["accept-encoding"] === undefined) headers["accept-encoding"] = "gzip, deflate, br";
  const body = init?.body;
  if (body !== undefined && body !== null && typeof body !== "string") {
    return Promise.reject(new TypeError("nodeFetch only supports string request bodies"));
  }
  if (typeof body === "string") headers["content-length"] = String(Buffer.byteLength(body));

  return new Promise<Response>((resolve, reject) => {
    const lib = url.protocol === "http:" ? http : https;
    const req = lib.request(
      url,
      { method, headers, ...(init?.signal ? { signal: init.signal } : {}) },
      (res) => {
        const outHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          if (Array.isArray(value)) for (const v of value) outHeaders.append(name, v);
          else outHeaders.set(name, value);
        }
        let stream: Readable = res;
        const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
        if (encoding === "gzip" || encoding === "x-gzip") stream = res.pipe(createGunzip());
        else if (encoding === "deflate") stream = res.pipe(createInflate());
        else if (encoding === "br") stream = res.pipe(createBrotliDecompress());
        if (encoding !== "") {
          outHeaders.delete("content-encoding");
          outHeaders.delete("content-length");
        }
        res.on("error", (err) => stream.destroy(err));
        const status = res.statusCode ?? 0;
        const noBody = method === "HEAD" || status === 204 || status === 205 || status === 304;
        if (noBody) res.resume();
        const webBody = noBody ? null : (Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>);
        resolve(new Response(webBody, { status, statusText: res.statusMessage ?? "", headers: outHeaders }));
      },
    );
    req.on("error", reject);
    if (typeof body === "string") req.write(body);
    req.end();
  });
};

/** Pick the fetch the claude.ai client should use. RAPTOR_FETCH=native|node overrides. */
export function defaultWebFetch(env: NodeJS.ProcessEnv = process.env): typeof fetch {
  const forced = (envVar(env, "FETCH") ?? "").trim().toLowerCase();
  if (forced === "native") return fetch;
  if (forced === "node") return nodeFetch;
  return typeof process.versions.bun === "string" ? nodeFetch : fetch;
}
