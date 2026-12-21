import assert from "node:assert/strict";
import { test } from "node:test";
import { findBrowser, loginViaBrowser, type BrowserSession } from "../src/browser-login.js";

function fakeBrowser(replies: unknown[]): { closed: () => boolean; launch: () => Promise<BrowserSession> } {
  let closed = false;
  return {
    closed: () => closed,
    launch: async () => ({
      send: async () => {
        const reply = replies.length > 1 ? replies.shift() : replies[0];
        if (reply instanceof Error) throw reply;
        return { cookies: reply };
      },
      close: async () => {
        closed = true;
      },
    }),
  };
}

const cookie = (value: string, domain = ".claude.ai") => ({ name: "sessionKey", value, domain });

test("waits for the sessionKey cookie, then closes the browser", async () => {
  const browser = fakeBrowser([[], [cookie("sk-new")]]);
  assert.equal(await loginViaBrowser({ launch: browser.launch, pollMs: 1 }), "sk-new");
  assert.ok(browser.closed());
});

test("ignores a sessionKey belonging to another site", async () => {
  const browser = fakeBrowser([[cookie("other", "evil-claude.ai")]]);
  await assert.rejects(loginViaBrowser({ launch: browser.launch, pollMs: 1, timeoutMs: 5 }), /Timed out/);
  assert.ok(browser.closed());
});

test("cancelling or closing the window rejects and cleans up", async () => {
  const aborted = fakeBrowser([[]]);
  await assert.rejects(loginViaBrowser({ launch: aborted.launch, signal: AbortSignal.abort() }), /cancelled/);
  assert.ok(aborted.closed());
  const gone = fakeBrowser([new Error("The sign-in window was closed.")]);
  await assert.rejects(loginViaBrowser({ launch: gone.launch }), /window was closed/);
  assert.ok(gone.closed());
});

test("findBrowser honours CODEMODE_BROWSER and searches the usual install paths", () => {
  assert.equal(findBrowser({ CODEMODE_BROWSER: "/x/browser" }, "linux", () => true), "/x/browser");
  assert.equal(findBrowser({ CODEMODE_BROWSER: "/missing" }, "linux", () => false), null);
  assert.match(findBrowser({ ProgramFiles: "C:\\PF" }, "win32", () => true) ?? "", /msedge\.exe$/);
  assert.equal(findBrowser({ PATH: "/usr/bin" }, "linux", () => false), null);
});
