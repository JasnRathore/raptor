import assert from "node:assert/strict";
import { test } from "node:test";
import { browserLaunchArgs, findBrowser, findBrowsers, loginViaBrowser, type BrowserSession } from "../src/browser-login.js";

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

test("hides the remote-debugging automation signal from human verification", () => {
  const args = browserLaunchArgs("/tmp/profile", "https://claude.ai/login", ["--window-size=1200,900"]);
  assert.ok(args.includes("--remote-debugging-pipe"));
  assert.ok(args.includes("--disable-blink-features=AutomationControlled"));
  assert.ok(args.includes("--window-size=1200,900"));
  assert.equal(args.at(-1), "https://claude.ai/login");
});

test("findBrowser honours CODEMODE_BROWSER and searches the usual install paths", () => {
  assert.equal(findBrowser({ CODEMODE_BROWSER: "/x/browser" }, "linux", () => true), "/x/browser");
  assert.equal(findBrowser({ CODEMODE_BROWSER: "/missing" }, "linux", () => false), null);
  assert.match(findBrowser({ ProgramFiles: "C:\\PF" }, "win32", () => true) ?? "", /msedge\.exe$/);
  assert.equal(findBrowser({ PATH: "/usr/bin" }, "linux", () => false), null);
});

test("findBrowsers covers Chromium browsers across Windows, macOS and Linux", () => {
  assert.deepEqual(findBrowsers({ CODEMODE_BROWSER: " /x/browser " }, "linux", () => true), ["/x/browser"]);

  const onWindows = findBrowsers(
    { "ProgramFiles(x86)": "C:\\PF86", ProgramFiles: "C:\\PF", LOCALAPPDATA: "C:\\Local" },
    "win32",
    (file) => file.endsWith("msedge.exe") || file.endsWith("chrome.exe") || file.endsWith("brave.exe"),
  );
  assert.match(onWindows[0] ?? "", /Microsoft[\\/]Edge[\\/]Application[\\/]msedge\.exe$/);
  assert.ok(onWindows.some((file) => /Google[\\/]Chrome[\\/]Application[\\/]chrome\.exe$/.test(file)));
  assert.ok(onWindows.some((file) => /Brave-Browser[\\/]Application[\\/]brave\.exe$/.test(file)));

  const onMac = findBrowsers(
    { HOME: "/Users/me" },
    "darwin",
    (file) =>
      file === "/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" ||
      file === "/Users/me/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  );
  assert.deepEqual(onMac, [
    "/Users/me/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Users/me/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ]);

  const onLinux = findBrowsers(
    { PATH: "/usr/bin" },
    "linux",
    (file) => file === "/usr/bin/chromium" || file === "/opt/google/chrome/google-chrome",
  );
  assert.deepEqual(onLinux, ["/usr/bin/chromium", "/opt/google/chrome/google-chrome"]);
});
