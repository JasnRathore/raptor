import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { defaultWebFetch, nodeFetch } from "../src/node-fetch.js";

let server: http.Server;
let base = "";
let lastRequest: { method: string; headers: http.IncomingHttpHeaders; body: string } | null = null;

before(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      lastRequest = { method: req.method ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      const path = req.url ?? "/";
      if (path === "/echo") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } else if (path === "/gzip") {
        const body = gzipSync(Buffer.from("hello gzip"));
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip", "content-length": String(body.length) });
        res.end(body);
      } else if (path === "/cookies") {
        res.writeHead(200, { "set-cookie": ["a=1; Path=/; HttpOnly", "b=2; Path=/"] });
        res.end("ok");
      } else if (path === "/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        setTimeout(() => {
          res.write("data: two\n\n");
          res.end();
        }, 40);
      } else if (path === "/hang") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: start\n\n");
      } else if (path === "/nocontent") {
        res.writeHead(204);
        res.end();
      } else {
        res.writeHead(403, { "content-type": "text/html", "cf-mitigated": "challenge" });
        res.end("<html>blocked</html>");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("nodeFetch", () => {
  it("sends method, headers and a string body, and parses JSON", async () => {
    const res = await nodeFetch(`${base}/echo`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test": "yes" },
      body: JSON.stringify({ hi: "there" }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(lastRequest?.method, "POST");
    assert.equal(lastRequest?.headers["x-test"], "yes");
    assert.equal(lastRequest?.body, '{"hi":"there"}');
    assert.equal(lastRequest?.headers["content-length"], String(Buffer.byteLength('{"hi":"there"}')));
  });

  it("decompresses gzip bodies and drops the encoding headers", async () => {
    const res = await nodeFetch(`${base}/gzip`);
    assert.equal(res.headers.get("content-encoding"), null);
    assert.equal(res.headers.get("content-length"), null);
    assert.equal(await res.text(), "hello gzip");
    assert.match(String(lastRequest?.headers["accept-encoding"]), /gzip/);
  });

  it("keeps multiple Set-Cookie headers separate", async () => {
    const res = await nodeFetch(`${base}/cookies`);
    const getSetCookie = (res.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
    assert.equal(typeof getSetCookie, "function");
    const cookies = getSetCookie!.call(res.headers);
    assert.equal(cookies.length, 2);
    assert.ok(cookies[0]?.startsWith("a=1"));
    assert.ok(cookies[1]?.startsWith("b=2"));
  });

  it("streams the response body in pieces", async () => {
    const res = await nodeFetch(`${base}/stream`);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const pieces: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      pieces.push(decoder.decode(value));
    }
    assert.equal(pieces.join(""), "data: one\n\ndata: two\n\n");
    assert.ok(pieces.length >= 2, "expected the body to arrive in more than one chunk");
  });

  it("returns non-2xx responses as data, not errors", async () => {
    const res = await nodeFetch(`${base}/blocked`);
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("cf-mitigated"), "challenge");
    assert.match(await res.text(), /blocked/);
  });

  it("handles responses with no body", async () => {
    const res = await nodeFetch(`${base}/nocontent`);
    assert.equal(res.status, 204);
    assert.equal(res.body, null);
  });

  it("rejects when the abort signal fires mid-stream", async () => {
    const controller = new AbortController();
    const res = await nodeFetch(`${base}/hang`, { signal: controller.signal });
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();
    await assert.rejects(async () => {
      for (;;) {
        const { done } = await reader.read();
        if (done) return;
      }
    });
  });

  it("rejects a non-string body", async () => {
    await assert.rejects(
      nodeFetch(`${base}/echo`, { method: "POST", body: new Uint8Array([1, 2, 3]) }),
      TypeError,
    );
  });
});

describe("defaultWebFetch", () => {
  it("honours CODEMODE_FETCH overrides", () => {
    assert.equal(defaultWebFetch({ CODEMODE_FETCH: "node" }), nodeFetch);
    assert.equal(defaultWebFetch({ CODEMODE_FETCH: "native" }), fetch);
    assert.equal(defaultWebFetch({ CODEMODE_FETCH: " NODE " }), nodeFetch);
  });

  it("defaults by runtime when no override is set", () => {
    const expected = typeof process.versions.bun === "string" ? nodeFetch : fetch;
    assert.equal(defaultWebFetch({}), expected);
  });
});
