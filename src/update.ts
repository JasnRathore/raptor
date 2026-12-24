/**
 * Self-update support for the CLI and desktop app.
 *
 * An update source is a JSON manifest (usually `latest.json`) served over
 * HTTP(S). It names the latest version and the downloadable assets for this
 * platform. The manifest URL comes from `RAPTOR_UPDATE_URL` or `config.json`'s
 * `updateUrl` field (saved by Settings or `raptor update --set-source`).
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { getConfigPaths, loadConfig, saveUpdateUrl, type ConfigPaths } from "./config.js";
import { envVar, isHermeticTest, isLoopbackUrl } from "./env.js";
import { defaultWebFetch } from "./node-fetch.js";
import { compareVersions, parseVersion } from "./tui-runtime.js";
import { isStandaloneExecutable, sameExecutablePath } from "./cli-runtime.js";

export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_UPDATE_ASSET_BYTES = 256 * 1024 * 1024;
export const UPDATE_FETCH_TIMEOUT_MS = 60_000;
export const DEFAULT_UPDATE_URL =
  "https://github.com/JasnRathore/raptor/releases/latest/download/latest.json";

export type UpdateSourceOrigin = "env" | "config" | "default" | null;

export interface UpdateAsset {
  /** Absolute HTTP(S) URL after resolution against the manifest URL. */
  url: string;
  sha256?: string;
  size?: number;
  filename?: string;
}

export interface UpdateManifest {
  version: string;
  notes: string | null;
  publishedAt: string | null;
  cli: UpdateAsset | null;
  /** Standalone CLI executable for this platform (`cliExecutable.windows`, ...). */
  cliExecutable: UpdateAsset | null;
  /** Asset for this platform, already selected from the manifest's desktop map. */
  desktop: UpdateAsset | null;
  /** Optional installer assets for this platform (for example `msi` and `nsis`). */
  installers: Record<string, UpdateAsset>;
}

export interface UpdateCheckResult {
  configured: boolean;
  source: string | null;
  sourceOrigin: UpdateSourceOrigin;
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  notes: string | null;
  publishedAt: string | null;
  platform: NodeJS.Platform;
  cliAsset: boolean;
  cliExecutableAsset: boolean;
  desktopAsset: boolean;
  /** Names of installer assets listed for this platform, e.g. `["msi", "nsis"]`. */
  installers: string[];
  error?: string;
}

export interface UpdateSource {
  url: string | null;
  origin: UpdateSourceOrigin;
}

export function isHttpUrl(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  try {
    const url = new URL(raw.trim());
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export async function resolveUpdateSource(
  paths: ConfigPaths,
  env: NodeJS.ProcessEnv = process.env,
): Promise<UpdateSource> {
  const envUrl = envVar(env, "UPDATE_URL")?.trim() ?? "";
  if (envUrl.length > 0) {
    const lower = envUrl.toLowerCase();
    if (lower === "off" || lower === "none" || lower === "disabled") return { url: null, origin: "env" };
    return { url: envUrl, origin: "env" };
  }
  const stored = await loadConfig(paths).catch(() => null);
  const configUrl = stored?.updateUrl?.trim() ?? "";
  if (configUrl.length > 0) return { url: configUrl, origin: "config" };
  return { url: DEFAULT_UPDATE_URL, origin: "default" };
}

function parseAsset(raw: unknown, baseUrl: string): UpdateAsset | null {
  let rawUrl = "";
  let sha256: string | undefined;
  let size: number | undefined;
  let filename: string | undefined;
  if (typeof raw === "string") {
    rawUrl = raw;
  } else if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj["url"] === "string") rawUrl = obj["url"];
    if (typeof obj["sha256"] === "string" && /^[a-f0-9]{64}$/i.test(obj["sha256"].trim())) {
      sha256 = obj["sha256"].trim().toLowerCase();
    }
    if (typeof obj["size"] === "number" && Number.isFinite(obj["size"]) && obj["size"] >= 0) size = obj["size"];
    if (typeof obj["filename"] === "string" && obj["filename"].trim().length > 0) filename = obj["filename"].trim();
  }
  if (rawUrl.trim().length === 0) return null;
  let resolved: URL;
  try {
    resolved = new URL(rawUrl.trim(), baseUrl);
  } catch {
    return null;
  }
  if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
  return {
    url: resolved.href,
    ...(sha256 !== undefined ? { sha256 } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(filename !== undefined ? { filename } : {}),
  };
}

const DESKTOP_KEYS: Record<string, string[]> = {
  win32: ["win32", "windows", "win"],
  darwin: ["darwin", "macos", "mac", "osx"],
  linux: ["linux"],
};

const PLATFORM_CONTAINER_KEYS = new Set(Object.values(DESKTOP_KEYS).flat());

function parseDesktopAsset(raw: unknown, baseUrl: string, platform: NodeJS.Platform): UpdateAsset | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string") return parseAsset(raw, baseUrl);
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj["url"] === "string") return parseAsset(obj, baseUrl);
  for (const key of DESKTOP_KEYS[platform] ?? [platform]) {
    if (Object.hasOwn(obj, key)) return parseAsset(obj[key], baseUrl);
  }
  return null;
}

function parseInstallerAssets(raw: unknown, baseUrl: string, platform: NodeJS.Platform): Record<string, UpdateAsset> {
  const out: Record<string, UpdateAsset> = {};
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  const isPlatformMap = Object.keys(obj).some((key) => PLATFORM_CONTAINER_KEYS.has(key.toLowerCase()));
  let entries: Record<string, unknown> = obj;
  if (isPlatformMap) {
    const selected = (DESKTOP_KEYS[platform] ?? [platform])
      .map((key) => obj[key])
      .find((value): value is Record<string, unknown> =>
        value !== null && typeof value === "object" && !Array.isArray(value),
      );
    if (selected === undefined) return out;
    entries = selected;
  }
  for (const [rawName, value] of Object.entries(entries)) {
    const name = rawName.trim().toLowerCase();
    if (name.length === 0 || name === "url") continue;
    const asset = parseAsset(value, baseUrl);
    if (asset !== null) out[name] = asset;
  }
  return out;
}

export function parseUpdateManifest(
  raw: unknown,
  manifestUrl: string,
  platform: NodeJS.Platform = process.platform,
): { manifest?: UpdateManifest; error?: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "The update manifest is not a JSON object." };
  }
  const obj = raw as Record<string, unknown>;
  const version = typeof obj["version"] === "string" ? obj["version"].trim().replace(/^v/i, "") : "";
  if (version.length === 0 || parseVersion(version) === null) {
    return { error: "The update manifest has no valid version." };
  }
  const notes = typeof obj["notes"] === "string" && obj["notes"].trim().length > 0 ? obj["notes"].trim() : null;
  const publishedAt =
    typeof obj["publishedAt"] === "string" && obj["publishedAt"].trim().length > 0 ? obj["publishedAt"].trim() : null;
  const cli = parseAsset(obj["cli"], manifestUrl);
  const cliExecutable = parseDesktopAsset(obj["cliExecutable"], manifestUrl, platform);
  const desktop = parseDesktopAsset(obj["desktop"], manifestUrl, platform);
  const installers = parseInstallerAssets(obj["installers"], manifestUrl, platform);
  return {
    manifest: { version, notes, publishedAt, cli, cliExecutable, desktop, installers },
  };
}

async function fetchBytes(
  fetchImpl: typeof fetch,
  url: string,
  maxBytes: number,
  headers: Record<string, string> = {},
): Promise<Buffer> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(UPDATE_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error("Could not reach the update server: " + message);
  }
  if (!res.ok) throw new Error(`The update server returned HTTP ${res.status}.`);
  const lengthHeader = res.headers.get("content-length");
  if (lengthHeader !== null) {
    const length = Number(lengthHeader);
    if (Number.isFinite(length) && length > maxBytes) {
      throw new Error("The update download is larger than the allowed limit.");
    }
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.length > maxBytes) throw new Error("The update download is larger than the allowed limit.");
  return bytes;
}

function verifyAsset(asset: UpdateAsset, bytes: Buffer): void {
  if (asset.size !== undefined && bytes.length !== asset.size) {
    throw new Error(`Update download size mismatch (expected ${asset.size}, got ${bytes.length}).`);
  }
  if (asset.sha256 !== undefined) {
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== asset.sha256) throw new Error("Update download checksum did not match sha256 in the manifest.");
  }
}

export interface UpdateCheckOptions {
  currentVersion: string;
  paths?: ConfigPaths;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
}

export interface LoadedUpdate {
  result: UpdateCheckResult;
  manifest: UpdateManifest | null;
}

export async function loadUpdate(opts: UpdateCheckOptions): Promise<LoadedUpdate> {
  const env = opts.env ?? process.env;
  const paths = opts.paths ?? getConfigPaths(env);
  const platform = opts.platform ?? process.platform;
  const source = await resolveUpdateSource(paths, env);
  const base: UpdateCheckResult = {
    configured: source.url !== null,
    source: source.url,
    sourceOrigin: source.origin,
    currentVersion: opts.currentVersion,
    latestVersion: null,
    updateAvailable: false,
    notes: null,
    publishedAt: null,
    platform,
    cliAsset: false,
    cliExecutableAsset: false,
    desktopAsset: false,
    installers: [],
  };
  if (source.url === null) return { result: base, manifest: null };
  if (isHermeticTest(env) && !isLoopbackUrl(source.url)) {
    return {
      result: { ...base, error: "Refusing to contact a non-loopback update URL while RAPTOR_TEST/NODE_ENV=test is set." },
      manifest: null,
    };
  }
  if (!isHttpUrl(source.url)) {
    return { result: { ...base, error: "The update source is not an http(s) URL." }, manifest: null };
  }
  const fetchImpl = opts.fetchImpl ?? defaultWebFetch(env);
  let raw: Buffer;
  try {
    raw = await fetchBytes(fetchImpl, source.url, MAX_MANIFEST_BYTES, {
      accept: "application/json",
      "user-agent": "raptor-update/" + opts.currentVersion,
    });
  } catch (err) {
    return { result: { ...base, error: err instanceof Error ? err.message : String(err) }, manifest: null };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw.toString("utf8"));
  } catch {
    return { result: { ...base, error: "The update manifest is not valid JSON." }, manifest: null };
  }
  const parsed = parseUpdateManifest(json, source.url, platform);
  if (parsed.manifest === undefined) {
    return { result: { ...base, error: parsed.error ?? "Could not read the update manifest." }, manifest: null };
  }
  const manifest = parsed.manifest;
  return {
    result: {
      ...base,
      latestVersion: manifest.version,
      updateAvailable: compareVersions(manifest.version, opts.currentVersion) > 0,
      notes: manifest.notes,
      publishedAt: manifest.publishedAt,
      cliAsset: manifest.cli !== null,
      cliExecutableAsset: manifest.cliExecutable !== null,
      desktopAsset: manifest.desktop !== null,
      installers: Object.keys(manifest.installers),
    },
    manifest,
  };
}

export async function checkForUpdate(opts: UpdateCheckOptions): Promise<UpdateCheckResult> {
  return (await loadUpdate(opts)).result;
}

async function replaceCliFile(
  target: string,
  bytes: Buffer,
  opts: {
    standalone: boolean;
    platform: NodeJS.Platform;
    waitPid: number;
    runningExecutable: string;
  },
): Promise<boolean> {
  let resolvedTarget = target;
  try {
    resolvedTarget = await fsp.realpath(target);
  } catch {
    /* keep the given path so the stat below reports the error */
  }
  if (/\.(ts|tsx|mts|cts)$/i.test(resolvedTarget)) {
    throw new Error("Self-update needs the built CLI; run it from dist/cli.js instead of the TypeScript source.");
  }
  let stat;
  try {
    stat = await fsp.stat(resolvedTarget);
  } catch {
    throw new Error("Could not find the installed CLI at " + resolvedTarget + ".");
  }
  if (!stat.isFile()) throw new Error("The installed CLI path is not a file: " + resolvedTarget);
  const mode = stat.mode & 0o777;
  // Resolve both sides so 8.3 short paths (for example GitHub runner temp
  // folders) compare equal to the canonical path.
  const runningExecutable =
    opts.platform === "win32" && opts.standalone
      ? await fsp.realpath(opts.runningExecutable).catch(() => opts.runningExecutable)
      : opts.runningExecutable;
  if (
    opts.platform === "win32" &&
    opts.standalone &&
    sameExecutablePath(resolvedTarget, runningExecutable, opts.platform)
  ) {
    // A running Windows executable cannot be replaced in place. Stage the new
    // file beside it and let a detached helper swap it after this process exits.
    const staged = `${resolvedTarget}.update-new`;
    await fsp.writeFile(staged, bytes, { mode: mode || 0o755 });
    await scheduleFileSwap(resolvedTarget, staged, opts.waitPid, false, opts.platform);
    return true;
  }
  const temp = `${resolvedTarget}.${process.pid}.${Date.now().toString(36)}.update`;
  const backup = `${resolvedTarget}.${process.pid}.old`;
  await fsp.writeFile(temp, bytes, { mode: mode || 0o755 });
  try {
    await fsp.chmod(temp, mode || 0o755);
  } catch {
    /* best effort (Windows) */
  }
  try {
    await fsp.rename(resolvedTarget, backup);
    await fsp.rename(temp, resolvedTarget);
    await fsp.rm(backup, { force: true }).catch(() => {});
  } catch (err) {
    try {
      await fsp.rename(backup, resolvedTarget);
    } catch {
      /* nothing left to restore */
    }
    await fsp.rm(temp, { force: true }).catch(() => {});
    throw new Error("Could not replace the CLI file: " + (err instanceof Error ? err.message : String(err)));
  }
  return false;
}

function psQuote(value: string): string {
  return "'" + value.replace(/'/g, "''") + "'";
}

function shQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** Full path to Windows PowerShell so the helper works even with a sparse PATH. */
function windowsPowerShellPath(): string {
  const root = process.env["SystemRoot"] ?? process.env["windir"] ?? "C:\\Windows";
  const candidate = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return existsSync(candidate) ? candidate : "powershell.exe";
}

async function scheduleFileSwap(
  target: string,
  newFile: string,
  waitPid: number | undefined,
  restart: boolean,
  platform: NodeJS.Platform,
): Promise<void> {
  const nonce = `${Date.now().toString(36)}-${process.pid}`;
  if (platform === "win32") {
    const pid = waitPid ?? 0;
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$target = ${psQuote(target)}`,
      `$new = ${psQuote(newFile)}`,
      `$old = ${psQuote(target + ".old")}`,
      `$pid0 = ${pid}`,
      "if ($pid0 -gt 0) { try { Wait-Process -Id $pid0 -Timeout 90 -ErrorAction SilentlyContinue } catch {} }",
      "for ($i = 0; $i -lt 120; $i++) {",
      "  try {",
      "    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue }",
      "    if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination $old -Force -ErrorAction Stop }",
      "    Move-Item -LiteralPath $new -Destination $target -Force -ErrorAction Stop",
      "    break",
      "  } catch { Start-Sleep -Milliseconds 500 }",
      "}",
      ...(restart ? ["Start-Process -FilePath $target"] : []),
      "Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue",
    ].join("\r\n");
    // A detached PowerShell process exits without running the script on
    // Windows, so let a short-lived parent start the hidden helper with
    // Start-Process and return; the helper outlives the updater.
    const innerEncoded = Buffer.from(script, "utf16le").toString("base64");
    const helperArgs = [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      innerEncoded,
    ].join(" ");
    const launcher = [
      "Start-Process -FilePath (Get-Process -Id $PID).Path",
      `-ArgumentList ${psQuote(helperArgs)}`,
      "-WindowStyle Hidden",
    ].join(" ");
    const launcherEncoded = Buffer.from(launcher, "utf16le").toString("base64");
    const started = spawnSync(
      windowsPowerShellPath(),
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", launcherEncoded],
      { stdio: "ignore", windowsHide: true, timeout: 15_000 },
    );
    if (started.error !== undefined || started.status !== 0) {
      const detail = started.error?.message ?? `exit code ${started.status ?? "unknown"}`;
      throw new Error("Could not start the Windows update helper: " + detail);
    }
    return;
  }
  const scriptPath = path.join(os.tmpdir(), `raptor-update-${nonce}.sh`);
  const pid = waitPid ?? 0;
  const old = target + ".old";
  const script = [
    "#!/bin/sh",
    ...(pid > 0 ? [`while kill -0 ${pid} 2>/dev/null; do sleep 0.2; done`] : ["sleep 1"]),
    "sleep 0.3",
    `mv -f ${shQuote(target)} ${shQuote(old)} 2>/dev/null || true`,
    `mv -f ${shQuote(newFile)} ${shQuote(target)}`,
    `chmod +x ${shQuote(target)} 2>/dev/null || true`,
    ...(restart ? [`(${shQuote(target)} >/dev/null 2>&1 &)`] : []),
    `rm -f ${shQuote(old)}`,
    `rm -f "$0"`,
  ].join("\n");
  await fsp.writeFile(scriptPath, script, { encoding: "utf8", mode: 0o700 });
  const child = spawn("sh", [scriptPath], { detached: true, stdio: "ignore" });
  child.unref();
}

export interface InstallUpdateOptions {
  previousVersion: string;
  manifest: UpdateManifest;
  cliTarget?: string;
  /** Overrides standalone detection (defaults to the current process). */
  standalone?: boolean;
  /** Process to wait for before replacing the running executable (defaults to this process). */
  cliPid?: number;
  /** Overrides the running executable path used for Windows self-replacement detection. */
  runningExecutable?: string;
  desktopExe?: string;
  desktopPid?: number;
  restart?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
}

export interface InstallUpdateResult {
  previousVersion: string;
  version: string;
  cliUpdated: boolean;
  cliScheduled: boolean;
  desktopUpdated: boolean;
  desktopScheduled: boolean;
  restarting: boolean;
  notes: string | null;
}

export async function installUpdate(opts: InstallUpdateOptions): Promise<InstallUpdateResult> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const fetchImpl = opts.fetchImpl ?? defaultWebFetch(env);
  const headers = { "user-agent": "raptor-update/" + opts.previousVersion };
  const standalone = opts.standalone ?? isStandaloneExecutable();
  let cliUpdated = false;
  let cliScheduled = false;
  let desktopUpdated = false;
  let desktopScheduled = false;
  const restarting = opts.restart === true;

  const cliAsset = standalone ? opts.manifest.cliExecutable : opts.manifest.cli;
  if (cliAsset !== null) {
    if (isHermeticTest(env) && !isLoopbackUrl(cliAsset.url)) {
      throw new Error("Refusing to contact a non-loopback update URL while RAPTOR_TEST/NODE_ENV=test is set.");
    }
    const bytes = await fetchBytes(fetchImpl, cliAsset.url, MAX_UPDATE_ASSET_BYTES, headers);
    verifyAsset(cliAsset, bytes);
    const cliTarget = opts.cliTarget ?? (standalone ? process.execPath : process.argv[1] ?? "");
    if (cliTarget.length === 0) throw new Error("Could not determine the installed CLI path.");
    cliScheduled = await replaceCliFile(cliTarget, bytes, {
      standalone,
      platform,
      waitPid: opts.cliPid ?? process.pid,
      runningExecutable: opts.runningExecutable ?? process.execPath,
    });
    cliUpdated = true;
  }

  if (opts.desktopExe !== undefined && opts.manifest.desktop !== null) {
    if (isHermeticTest(env) && !isLoopbackUrl(opts.manifest.desktop.url)) {
      throw new Error("Refusing to contact a non-loopback update URL while RAPTOR_TEST/NODE_ENV=test is set.");
    }
    const bytes = await fetchBytes(fetchImpl, opts.manifest.desktop.url, MAX_UPDATE_ASSET_BYTES, headers);
    verifyAsset(opts.manifest.desktop, bytes);
    const target = path.resolve(opts.desktopExe);
    const newFile = target + ".update-new";
    await fsp.writeFile(newFile, bytes, { mode: 0o755 });
    try {
      await fsp.chmod(newFile, 0o755);
    } catch {
      /* best effort (Windows) */
    }
    await scheduleFileSwap(target, newFile, opts.desktopPid, restarting, platform);
    desktopUpdated = true;
    desktopScheduled = true;
  }

  if (!cliUpdated && !desktopUpdated) {
    if (standalone) {
      throw new Error(
        opts.desktopExe !== undefined
          ? "The update manifest has no standalone CLI executable or desktop asset for this platform."
          : "The update manifest has no standalone CLI executable asset for this platform.",
      );
    }
    throw new Error(
      opts.desktopExe !== undefined
        ? "The update manifest has no CLI or desktop asset for this platform."
        : "The update manifest has no CLI asset.",
    );
  }

  return {
    previousVersion: opts.previousVersion,
    version: opts.manifest.version,
    cliUpdated,
    cliScheduled,
    desktopUpdated,
    desktopScheduled,
    restarting: restarting && desktopScheduled,
    notes: opts.manifest.notes,
  };
}

export interface UpdateCommandOptions {
  check?: boolean;
  install?: boolean;
  json?: boolean;
  setSource?: string;
  desktopExe?: string;
  desktopPid?: number;
  restart?: boolean;
}

export interface UpdateRuntime {
  version: string;
  paths?: ConfigPaths;
  env?: NodeJS.ProcessEnv;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  cliTarget?: string;
  standalone?: boolean;
}

export async function runUpdateCommand(options: UpdateCommandOptions, runtime: UpdateRuntime): Promise<number> {
  const env = runtime.env ?? process.env;
  const paths = runtime.paths ?? getConfigPaths(env);
  const platform = runtime.platform ?? process.platform;
  const out = runtime.stdout ?? ((text: string) => process.stdout.write(text));
  const errOut = runtime.stderr ?? ((text: string) => process.stderr.write(text));
  const print = (...lines: string[]): void => {
    for (const line of lines) out(line + "\n");
  };
  const fail = (message: string): number => {
    errOut(message + "\n");
    return 1;
  };

  if (options.setSource !== undefined) {
    const raw = options.setSource.trim();
    if (raw.length > 0 && !isHttpUrl(raw)) return fail("Update source must be an http(s) URL.");
    await saveUpdateUrl(paths, raw.length > 0 ? raw : null);
    if (options.json === true) {
      print(JSON.stringify({ saved: true, source: raw.length > 0 ? raw : null }));
    } else {
      print(raw.length > 0 ? "Update source saved: " + raw : "Update source cleared.");
    }
    return 0;
  }

  const check = await loadUpdate({
    currentVersion: runtime.version,
    paths,
    env,
    platform,
    ...(runtime.fetchImpl !== undefined ? { fetchImpl: runtime.fetchImpl } : {}),
  });
  const result = check.result;
  const asJson = options.json === true;

  if (options.check === true) {
    if (asJson) {
      print(JSON.stringify(result));
      return 0;
    }
    if (!result.configured) {
      return fail(
        "No update source is configured. Set RAPTOR_UPDATE_URL or run `raptor update --set-source <url>`.",
      );
    }
    if (result.error !== undefined) return fail("Update check failed: " + result.error);
    if (!result.updateAvailable) {
      print(`raptor ${result.currentVersion} is up to date.`);
    } else {
      print(`Update available: raptor ${result.currentVersion} -> ${result.latestVersion}`);
      if (result.publishedAt !== null) print("Published: " + result.publishedAt);
      if (result.notes !== null) print("", result.notes);
    }
    return 0;
  }

  if (!result.configured) {
    return fail(
      "No update source is configured. Set RAPTOR_UPDATE_URL or run `raptor update --set-source <url>`.",
    );
  }
  if (result.error !== undefined) return fail("Update check failed: " + result.error);
  if (!result.updateAvailable) {
    if (asJson) return fail("raptor is already up to date.");
    print(`raptor ${result.currentVersion} is up to date.`);
    return 0;
  }
  const manifest = check.manifest;
  if (manifest === null) return fail("Update manifest disappeared.");

  if (!asJson) {
    print(`Update available: raptor ${result.currentVersion} -> ${result.latestVersion}`);
    if (result.publishedAt !== null) print("Published: " + result.publishedAt);
    if (result.notes !== null) print("", result.notes);
    print(`Installing raptor ${manifest.version}...`);
  }
  try {
    const installed = await installUpdate({
      previousVersion: runtime.version,
      manifest,
      ...(runtime.cliTarget !== undefined ? { cliTarget: runtime.cliTarget } : {}),
      ...(runtime.standalone !== undefined ? { standalone: runtime.standalone } : {}),
      ...(options.desktopExe !== undefined ? { desktopExe: options.desktopExe } : {}),
      ...(options.desktopPid !== undefined ? { desktopPid: options.desktopPid } : {}),
      restart: options.restart === true,
      env,
      platform,
      ...(runtime.fetchImpl !== undefined ? { fetchImpl: runtime.fetchImpl } : {}),
    });
    if (asJson) {
      print(JSON.stringify(installed));
    } else {
      if (installed.cliUpdated) {
        print(
          installed.cliScheduled
            ? `Prepared the raptor CLI update to ${installed.version}; it will finish after this process exits.`
            : `Updated the raptor CLI to ${installed.version}.`,
        );
      }
      if (installed.desktopUpdated) {
        print(
          installed.restarting
            ? "Installed the desktop update; raptor will restart."
            : "Prepared the desktop update; restart raptor to finish.",
        );
      }
    }
    return 0;
  } catch (err) {
    return fail("Update failed: " + (err instanceof Error ? err.message : String(err)));
  }
}
