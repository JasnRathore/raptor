import assert from "node:assert/strict";
import http from "node:http";
import { after, before, describe, it } from "node:test";
import { createWebNamespace, decodeHtmlEntities, htmlToText } from "../src/tools/web.js";
import type { ToolSpec } from "../src/tools/types.js";

const pick = (getSignal?: () => AbortSignal | undefined): ToolSpec => {
  const ns = createWebNamespace(getSignal ? { getSignal } : {});
  const found = ns.tools.find((t) => t.name === "fetch");
  assert.ok(found, "web.fetch exists");
  return found;
};

describe("htmlToText", () => {
  it("extracts readable text, drops scripts/styles/comments and turns blocks into lines", () => {
    const html = `<!doctype html>
      <html><head>
        <title>My Page</title>
        <style>body { color: red; }</style>
        <script>alert("evil")</script>
      </head>
      <body>
        <h1>Hello &amp; welcome</h1>
        <p>First <b>bold</b> paragraph.<br>Second line</p>
        <!-- a comment with secret words -->
        <ul><li>One</li><li>Two &lt;tag&gt;</li></ul>
        <div>Nested <span>span</span> text &mdash; done &#65;&#x42;</div>
      </body></html>`;
    const text = htmlToText(html);
    assert.equal(
      text,
      [
        "My Page",
        "Hello & welcome",
        "First bold paragraph.",
        "Second line",
        "- One",
        "- Two <tag>",
        "Nested span text — done AB",
      ].join("\n"),
    );
    assert.ok(!text.includes("evil"));
    assert.ok(!text.includes("color"));
    assert.ok(!text.includes("secret words"));
  });

  it("removes unclosed scripts, keeps table cells apart and collapses blank lines", () => {
    const html = "<div>  a   b  </div><div></div><div></div><div>c</div><table><tr><td>x</td><td>y</td></tr></table><script>var x = 1;";
    assert.equal(htmlToText(html), "a b\nc\nx\ty");
  });

  it("decodes named and numeric entities and leaves unknown ones alone", () => {
    assert.equal(decodeHtmlEntities("&amp; &lt; &#65; &#x42; &nbsp; &bogus; &#x110000;"), "& < A B   &bogus; &#x110000;");
  });
});

describe("web.fetch", () => {
  let server: http.Server;
  let base: string;
  const sockets = new Set<import("node:net").Socket>();

  before(async () => {
    const big = "abcdefghij".repeat(250_000);
    server = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      switch (url.pathname) {
        case "/html":
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            '<!doctype html><html><head><title>Doc</title><style>.x{}</style><script>evil()</script></head><body><h1>Hello &amp; welcome</h1><p>Body text</p><ul><li>One</li><li>Two</li></ul></body></html>',
          );
          return;
        case "/raw":
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<p>Hello <b>world</b></p>");
          return;
        case "/plain":
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("plain\n  text\n");
          return;
        case "/five":
          res.writeHead(200, { "content-type": "text/plain" });
          res.end("hello");
          return;
        case "/json":
          res.writeHead(200, { "content-type": "application/json" });
          res.end('{"ok":true}');
          return;
        case "/redirect":
          res.writeHead(302, { location: "/plain" });
          res.end();
          return;
        case "/missing":
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("not here");
          return;
        case "/binary":
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end(Buffer.from([0, 1, 2, 3]));
          return;
        case "/nul":
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(Buffer.from("a\0b", "binary"));
          return;
        case "/large":
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(big);
          return;
        case "/latin1":
          res.writeHead(200, { "content-type": "text/plain; charset=iso-8859-1" });
          res.end(Buffer.from([0x63, 0x61, 0x66, 0xe9]));
          return;
        case "/no-type":
          res.writeHead(200);
          res.end("<!doctype html><p>Sniffed <b>html</b></p>");
          return;
        case "/empty":
          res.writeHead(204);
          res.end();
          return;
        case "/slow":
          // Leave the response open; the timeout or abort should cancel it.
          return;
        default:
          res.writeHead(404, { "content-type": "text/plain" });
          res.end("unknown");
      }
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    base = `http://127.0.0.1:${address.port}`;
  });

  after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("fetches HTML and converts it to readable text", async () => {
    const res = (await pick().run({ url: base + "/html" })) as {
      status: number;
      url: string;
      contentType: string;
      text: string;
      truncated: boolean;
      bytes: number;
    };
    assert.equal(res.status, 200);
    assert.equal(res.url, base + "/html");
    assert.match(res.contentType, /^text\/html/);
    assert.equal(res.text, "Doc\nHello & welcome\nBody text\n- One\n- Two");
    assert.equal(res.truncated, false);
    assert.ok(res.bytes > 0);
  });

  it("returns raw HTML when format is raw and leaves plain text and JSON unchanged", async () => {
    const raw = (await pick().run({ url: base + "/raw", format: "raw" })) as { text: string };
    assert.equal(raw.text, "<p>Hello <b>world</b></p>");
    const plain = (await pick().run({ url: base + "/plain" })) as { text: string };
    assert.equal(plain.text, "plain\n  text\n");
    const json = (await pick().run({ url: base + "/json" })) as { text: string; contentType: string };
    assert.equal(json.text, '{"ok":true}');
    assert.equal(json.contentType, "application/json");
  });

  it("follows redirects and reports the final URL", async () => {
    const res = (await pick().run({ url: base + "/redirect" })) as { status: number; url: string; text: string };
    assert.equal(res.status, 200);
    assert.equal(res.url, base + "/plain");
    assert.equal(res.text, "plain\n  text\n");
  });

  it("returns non-2xx responses as data", async () => {
    const res = (await pick().run({ url: base + "/missing" })) as { status: number; text: string };
    assert.equal(res.status, 404);
    assert.equal(res.text, "not here");
  });

  it("rejects binary content types and bodies with NUL bytes", async () => {
    await assert.rejects(() => pick().run({ url: base + "/binary" }), /unsupported content type "application\/octet-stream"/);
    await assert.rejects(() => pick().run({ url: base + "/nul" }), /looks binary/);
  });

  it("caps response bytes at 2 MB and text at maxChars", async () => {
    const res = (await pick().run({ url: base + "/large" })) as { text: string; bytes: number; truncated: boolean };
    assert.equal(res.bytes, 2_000_000);
    assert.equal(res.text.length, 20_000);
    assert.equal(res.truncated, true);

    const cut = (await pick().run({ url: base + "/five", maxChars: 3 })) as { text: string; truncated: boolean };
    assert.equal(cut.text, "hel");
    assert.equal(cut.truncated, true);
    const exact = (await pick().run({ url: base + "/five", maxChars: 5 })) as { text: string; truncated: boolean };
    assert.equal(exact.text, "hello");
    assert.equal(exact.truncated, false);
  });

  it("honours the charset, sniffs HTML without a content type and handles empty responses", async () => {
    const latin = (await pick().run({ url: base + "/latin1" })) as { text: string };
    assert.equal(latin.text, "café");
    const sniffed = (await pick().run({ url: base + "/no-type" })) as { text: string };
    assert.equal(sniffed.text, "Sniffed html");
    const empty = (await pick().run({ url: base + "/empty" })) as { status: number; text: string; bytes: number };
    assert.equal(empty.status, 204);
    assert.equal(empty.text, "");
    assert.equal(empty.bytes, 0);
  });

  it("times out slow responses and honours an abort signal", async () => {
    await assert.rejects(() => pick().run({ url: base + "/slow", timeoutMs: 60 }), /timed out after 60 ms/);
    const aborted = pick(() => AbortSignal.abort());
    await assert.rejects(() => aborted.run({ url: base + "/plain" }), /web\.fetch: interrupted/);
  });

  it("validates its arguments", async () => {
    const tool = pick();
    await assert.rejects(() => tool.run({}), /"url" is required/);
    await assert.rejects(() => tool.run({ url: "" }), /must not be empty/);
    await assert.rejects(() => tool.run({ url: "not a url" }), /invalid URL/);
    await assert.rejects(() => tool.run({ url: "file:///etc/passwd" }), /only http and https/);
    await assert.rejects(() => tool.run({ url: "ftp://example.com/" }), /only http and https/);
    await assert.rejects(() => tool.run({ url: base + "/plain", format: "markdown" }), /"format" must be "text" or "raw"/);
    await assert.rejects(() => tool.run({ url: base + "/plain", maxChars: 0 }), /"maxChars" must be a positive integer/);
    await assert.rejects(() => tool.run({ url: base + "/plain", timeoutMs: -1 }), /"timeoutMs" must be a positive integer/);
  });
});
