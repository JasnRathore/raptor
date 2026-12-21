/**
 * Sign in through a real browser window instead of pasting a cookie. Edge/Chrome is started with a
 * throwaway profile, the user signs in normally, and the sessionKey cookie is read over the DevTools
 * protocol. The protocol runs over a private pipe (--remote-debugging-pipe), so no port is opened.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

export const BROWSER_LOGIN_TIMEOUT_MS = 5 * 60_000;

/** The first installed Chromium-based browser, or CODEMODE_BROWSER when set. */
export function findBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync,
): string | null {
  const override = env.CODEMODE_BROWSER?.trim();
  if (override) return exists(override) ? override : null;
  let candidates: string[];
  if (platform === "win32") {
    const roots = [env["ProgramFiles(x86)"], env.ProgramFiles, env.LOCALAPPDATA].filter((r): r is string => !!r);
    const apps = ["Microsoft\\Edge\\Application\\msedge.exe", "Google\\Chrome\\Application\\chrome.exe"];
    candidates = apps.flatMap((app) => roots.map((root) => path.win32.join(root, app)));
  } else if (platform === "darwin") {
    candidates = ["Google Chrome", "Microsoft Edge", "Chromium"].map((n) => `/Applications/${n}.app/Contents/MacOS/${n}`);
  } else {
    const names = ["google-chrome", "chromium", "chromium-browser", "microsoft-edge"];
    const dirs = (env.PATH ?? "").split(":").filter(Boolean);
    candidates = names.flatMap((n) => dirs.map((d) => path.posix.join(d, n)));
  }
  return candidates.find((file) => exists(file)) ?? null;
}

export interface BrowserSession {
  /** Send one DevTools command and resolve with its result. */
  send(method: string): Promise<unknown>;
  close(): Promise<void>;
}

export async function launchBrowser(executable: string, url: string, extraArgs: string[] = []): Promise<BrowserSession> {
  const profile = await mkdtemp(path.join(tmpdir(), "codemode-login-"));
  const child = spawn(
    executable,
    [
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      ...extraArgs,
      url,
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] },
  );

  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  let closedError: Error | null = null;
  const fail = (message: string): void => {
    closedError ??= new Error(message);
    for (const p of pending.values()) p.reject(closedError);
    pending.clear();
  };
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      fail("The sign-in window was closed.");
      resolve();
    });
    child.once("error", (err) => {
      fail(`Could not start the browser: ${err.message}`);
      resolve();
    });
  });

  const input = child.stdio[3] as Writable | null | undefined;
  const output = child.stdio[4] as Readable | null | undefined;
  input?.on("error", () => fail("The sign-in window was closed."));
  output?.on("error", () => fail("The sign-in window was closed."));
  let buffer = "";
  output?.setEncoding("utf8");
  output?.on("data", (chunk: string) => {
    buffer += chunk;
    let end: number;
    while ((end = buffer.indexOf("\0")) !== -1) {
      const raw = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(raw) as typeof message;
      } catch {
        continue;
      }
      const waiter = message.id === undefined ? undefined : pending.get(message.id);
      if (!waiter) continue;
      pending.delete(message.id as number);
      if (message.error) waiter.reject(new Error(message.error.message ?? "DevTools command failed"));
      else waiter.resolve(message.result);
    }
  });

  let nextId = 0;
  const send = (method: string): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (closedError) return reject(closedError);
      if (!input || !output) return reject(new Error("This runtime cannot open a pipe to the browser."));
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("The browser did not respond."));
      }, 15_000);
      pending.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (err) => (clearTimeout(timer), reject(err)),
      });
      input.write(JSON.stringify({ id, method }) + "\0");
    });

  const close = async (): Promise<void> => {
    if (!closedError) await send("Browser.close").catch(() => {});
    const timer = setTimeout(() => child.kill(), 3_000);
    await exited;
    clearTimeout(timer);
    // Windows releases profile file locks a moment after the process exits.
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  };

  return { send, close };
}

interface Cookie {
  name: string;
  value: string;
  domain: string;
}

/**
 * Open a browser at `url` and wait until it holds a sessionKey cookie for that host.
 * The window and its temporary profile are removed before this returns or throws.
 */
export async function loginViaBrowser(opts: {
  url?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  pollMs?: number;
  launch?: (url: string) => Promise<BrowserSession>;
}): Promise<string> {
  const url = opts.url ?? "https://claude.ai/login";
  const host = new URL(url).hostname;
  let launch = opts.launch;
  if (!launch) {
    const executable = findBrowser();
    if (executable === null) throw new Error("No Edge or Chrome found. Set CODEMODE_BROWSER, or paste the sessionKey instead.");
    launch = (target) => launchBrowser(executable, target);
  }
  const deadline = Date.now() + (opts.timeoutMs ?? BROWSER_LOGIN_TIMEOUT_MS);
  const session = await launch(url);
  try {
    for (;;) {
      if (opts.signal?.aborted) throw new Error("Sign-in cancelled.");
      const result = (await session.send("Storage.getCookies")) as { cookies?: Cookie[] };
      const found = result.cookies?.find((c) => {
        const domain = c.domain.replace(/^\./, "");
        return c.name === "sessionKey" && c.value !== "" && (domain === host || host.endsWith("." + domain));
      });
      if (found) return found.value;
      if (Date.now() >= deadline) throw new Error("Timed out waiting for the sign-in.");
      await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 1_000));
    }
  } finally {
    await session.close();
  }
}
