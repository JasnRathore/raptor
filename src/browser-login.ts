/**
 * Sign in through a real browser window instead of pasting a cookie. A
 * Chromium-based browser (Edge, Chrome, Brave, Chromium, Vivaldi, Opera, ...) is
 * started with a throwaway profile, the user signs in normally, and the
 * sessionKey cookie is read over the DevTools protocol. The protocol runs over
 * a private pipe (--remote-debugging-pipe), so no port is opened. When no
 * Chromium browser can be used, callers can fall back to opening the system
 * default browser and asking for the sessionKey (works with any browser).
 */
import { envVar } from "./env.js";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";

export const BROWSER_LOGIN_TIMEOUT_MS = 5 * 60_000;

/** No usable Chromium-based browser could be launched for automatic sign-in. */
export class BrowserUnavailableError extends Error {
  constructor(message = "No usable Chromium browser could be started.") {
    super(message);
    this.name = "BrowserUnavailableError";
  }
}

/**
 * Installed Chromium-based browsers in preference order. They all support the
 * same private DevTools pipe and launch flags, so the sign-in works across
 * Windows, macOS and Linux without depending on Chrome or Edge specifically.
 * RAPTOR_BROWSER overrides discovery with one executable.
 */
export function findBrowsers(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync,
): string[] {
  const override = envVar(env, "BROWSER")?.trim();
  if (override) return exists(override) ? [override] : [];
  const candidates: string[] = [];
  const add = (...files: string[]): void => {
    for (const file of files) if (file.length > 0 && !candidates.includes(file)) candidates.push(file);
  };
  if (platform === "win32") {
    const roots = [env["ProgramFiles(x86)"], env.ProgramFiles, env.ProgramW6432].filter((r): r is string => !!r);
    const local = env.LOCALAPPDATA;
    // Edge and Chrome: the usual installs for most people, first.
    for (const root of roots) {
      add(
        path.win32.join(root, "Microsoft\\Edge\\Application\\msedge.exe"),
        path.win32.join(root, "Google\\Chrome\\Application\\chrome.exe"),
      );
    }
    if (local) {
      add(
        path.win32.join(local, "Microsoft\\Edge\\Application\\msedge.exe"),
        path.win32.join(local, "Google\\Chrome\\Application\\chrome.exe"),
      );
    }
    // Other Chromium browsers, per-user and machine-wide installs.
    const apps = [
      "BraveSoftware\\Brave-Browser\\Application\\brave.exe",
      "Chromium\\Application\\chrome.exe",
      "Vivaldi\\Application\\vivaldi.exe",
      "Programs\\Opera\\opera.exe",
      "Programs\\Opera\\launcher.exe",
      "Programs\\Opera GX\\opera.exe",
      "Programs\\Opera GX\\launcher.exe",
    ];
    for (const root of roots) for (const app of apps) add(path.win32.join(root, app));
    if (local) for (const app of apps) add(path.win32.join(local, app));
  } else if (platform === "darwin") {
    const roots = ["/Applications"];
    for (const home of [env.HOME, env.USERPROFILE]) if (home) roots.push(path.posix.join(home, "Applications"));
    const apps = [
      "Google Chrome",
      "Google Chrome Canary",
      "Microsoft Edge",
      "Chromium",
      "Brave Browser",
      "Vivaldi",
      "Opera",
      "Arc",
    ];
    for (const root of roots) {
      for (const app of apps) add(path.posix.join(root, `${app}.app`, "Contents", "MacOS", app));
    }
  } else {
    const dirs = [
      ...(env.PATH ?? "").split(":"),
      "/usr/local/bin",
      "/usr/bin",
      "/snap/bin",
      "/var/lib/flatpak/exports/bin",
      env.HOME ? path.posix.join(env.HOME, ".local", "bin") : "",
    ].filter((d) => d.length > 0);
    const names = [
      "google-chrome",
      "google-chrome-stable",
      "google-chrome-beta",
      "google-chrome-unstable",
      "microsoft-edge",
      "microsoft-edge-stable",
      "chromium",
      "chromium-browser",
      "brave-browser",
      "brave",
      "vivaldi",
      "vivaldi-stable",
      "opera",
    ];
    for (const name of names) for (const dir of dirs) add(path.posix.join(dir, name));
    // Distro packages and wrappers whose executable is not on PATH.
    add(
      "/opt/google/chrome/google-chrome",
      "/opt/google/chrome/chrome",
      "/opt/microsoft/msedge/msedge",
      "/opt/brave.com/brave/brave-browser",
      "/usr/lib/chromium/chromium",
      "/usr/lib64/chromium/chromium",
    );
    for (const dir of ["/var/lib/flatpak/exports/bin", "/snap/bin"]) {
      add(
        path.posix.join(dir, "com.google.Chrome"),
        path.posix.join(dir, "org.chromium.Chromium"),
        path.posix.join(dir, "com.microsoft.Edge"),
        path.posix.join(dir, "com.brave.Browser"),
        path.posix.join(dir, "com.vivaldi.Vivaldi"),
        path.posix.join(dir, "com.opera.Opera"),
      );
    }
  }
  return candidates.filter((file) => exists(file));
}

/** The first installed Chromium-based browser, or RAPTOR_BROWSER when set. */
export function findBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (file: string) => boolean = existsSync,
): string | null {
  return findBrowsers(env, platform, exists)[0] ?? null;
}

/** Open a URL in the OS default browser without attaching any debugging. */
export async function openDefaultBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const [command, args] =
    platform === "win32" ? ["cmd", ["/c", "start", "", url]]
    : platform === "darwin" ? ["open", [url]]
    : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

export interface BrowserSession {
  /** Send one DevTools command and resolve with its result. */
  send(method: string): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * Flags for the throwaway sign-in profile. Chromium sets navigator.webdriver
 * whenever remote debugging is on, which makes Cloudflare/hCaptcha reject the
 * login as a bot ("human verification fails"); AutomationControlled turns that
 * signal back off for this ordinary, visible browser window.
 */
export const BROWSER_LAUNCH_FLAGS = ["--disable-blink-features=AutomationControlled"] as const;

export function browserLaunchArgs(profile: string, url: string, extraArgs: readonly string[] = []): string[] {
  return [
    "--remote-debugging-pipe",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    ...BROWSER_LAUNCH_FLAGS,
    ...extraArgs,
    url,
  ];
}

export async function launchBrowser(
  executable: string,
  url: string,
  extraArgs: string[] = [],
  profileDir?: string,
): Promise<BrowserSession> {
  const persistent = profileDir !== undefined && profileDir.trim().length > 0;
  let profile: string;
  if (persistent) {
    await mkdir(profileDir, { recursive: true, mode: 0o700 });
    profile = profileDir;
  } else {
    profile = await mkdtemp(path.join(tmpdir(), "raptor-login-"));
  }
  // Use the mock/basic password store so launching the sign-in window never prompts for the OS keyring.
  const platformArgs =
    process.platform === "darwin" ? ["--use-mock-keychain"]
    : process.platform === "linux" ? ["--password-store=basic"]
    : [];
  const child = spawn(executable, browserLaunchArgs(profile, url, [...platformArgs, ...extraArgs]), {
    stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
  });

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
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("The browser did not start.")), 15_000);
      child.once("spawn", () => {
        clearTimeout(timer);
        resolve();
      });
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(new Error(`Could not start the browser: ${err.message}`));
      });
    });
  } catch (err) {
    child.kill();
    if (!persistent) await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
    throw err;
  }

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
    if (!persistent) await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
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
 * When `profileDir` is set, the browser reuses that persistent profile (and its
 * cookies) instead of creating a brand-new throwaway browser session on every sign-in.
 */
export async function loginViaBrowser(opts: {
  url?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  pollMs?: number;
  profileDir?: string;
  launch?: (url: string) => Promise<BrowserSession>;
}): Promise<string> {
  const url = opts.url ?? "https://claude.ai/login";
  const host = new URL(url).hostname;
  let launch = opts.launch;
  if (!launch) {
    const executables = findBrowsers();
    if (executables.length === 0) {
      throw new BrowserUnavailableError("No Chromium browser found. Set RAPTOR_BROWSER, or paste the sessionKey instead.");
    }
    launch = async (target) => {
      let lastError: unknown = null;
      for (const executable of executables) {
        try {
          return await launchBrowser(executable, target, [], opts.profileDir);
        } catch (err) {
          lastError = err;
        }
      }
      const detail = lastError instanceof Error ? ` (${lastError.message})` : "";
      throw new BrowserUnavailableError(`Could not start a Chromium browser${detail}.`);
    };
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
