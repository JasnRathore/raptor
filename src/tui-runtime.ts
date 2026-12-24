/**
 * Runtime checks for the OpenTUI front end. OpenTUI's native renderer needs
 * Bun >= 1.3.14 or Node >= 26.4.0 with `--experimental-ffi`; on an unsupported
 * Node the CLI re-executes itself under Bun when one is available.
 */
import { envVar } from "./env.js";
import { spawnSync } from "node:child_process";
import { isStandaloneExecutable } from "./cli-runtime.js";

export const MIN_BUN_VERSION = "1.3.14";
export const MIN_NODE_VERSION = "26.4.0";
export const TUI_FFI_FLAG = "--experimental-ffi";
/** Set on the child process of a TUI re-exec so it can never relaunch in a loop. */
export const TUI_REEXEC_ENV = "RAPTOR_TUI_REEXEC";

export const TUI_FALLBACK_HINT =
  "Install Bun >= " +
  MIN_BUN_VERSION +
  " (https://bun.sh) and make sure `bun` is on PATH (or set RAPTOR_BUN), or run Node >= " +
  MIN_NODE_VERSION +
  " with " +
  TUI_FFI_FLAG +
  "; using the line-based session instead.";

export const TUI_STANDALONE_HINT =
  "The standalone executable bundles the line-based CLI without OpenTUI's native renderer; run `raptor-cli.js` with Bun >= " +
  MIN_BUN_VERSION +
  " or Node >= " +
  MIN_NODE_VERSION +
  " with " +
  TUI_FFI_FLAG +
  " for --tui; using the line-based session instead.";

export interface RuntimeInfo {
  runtime: "bun" | "node" | "unknown";
  version: string;
  /** Node only: true when `--experimental-ffi` is in effect. */
  ffi: boolean;
}

export interface DetectRuntimeInput {
  /** Overrides `process.versions.bun` ("" forces the Node path). */
  bunVersion?: string;
  nodeVersion?: string;
  execArgv?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

/** Parse the first `major.minor.patch` in a version string, ignoring prefixes/suffixes. */
export function parseVersion(version: string): [number, number, number] | null {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (pa === null || pb === null) return pa === pb ? 0 : pa === null ? -1 : 1;
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function versionAtLeast(version: string, min: string): boolean {
  return compareVersions(version, min) >= 0;
}

export function detectRuntime(input: DetectRuntimeInput = {}): RuntimeInfo {
  const env = input.env ?? process.env;
  const versions = process.versions as Record<string, string | undefined>;
  const bunVersion = input.bunVersion ?? versions.bun;
  if (typeof bunVersion === "string" && bunVersion.length > 0) {
    return { runtime: "bun", version: bunVersion, ffi: false };
  }
  const nodeVersion = input.nodeVersion ?? versions.node ?? "0.0.0";
  const execArgv = input.execArgv ?? process.execArgv;
  const nodeOptions = (env.NODE_OPTIONS ?? "").split(/\s+/).filter((part) => part.length > 0);
  const ffi = [...execArgv, ...nodeOptions].includes(TUI_FFI_FLAG);
  return { runtime: "node", version: nodeVersion, ffi };
}

export interface RuntimeSupport {
  supported: boolean;
  /** Human-readable reason when unsupported, empty otherwise. */
  reason: string;
}

export function checkRuntimeSupport(info: RuntimeInfo): RuntimeSupport {
  if (info.runtime === "bun") {
    if (versionAtLeast(info.version, MIN_BUN_VERSION)) return { supported: true, reason: "" };
    return {
      supported: false,
      reason: `Bun ${info.version} is too old for OpenTUI (needs Bun >= ${MIN_BUN_VERSION})`,
    };
  }
  if (info.runtime === "node") {
    if (!versionAtLeast(info.version, MIN_NODE_VERSION)) {
      return {
        supported: false,
        reason: `Node ${info.version} cannot load OpenTUI's native renderer (needs Bun >= ${MIN_BUN_VERSION} or Node >= ${MIN_NODE_VERSION})`,
      };
    }
    if (!info.ffi) {
      return {
        supported: false,
        reason: `Node ${info.version} needs the ${TUI_FFI_FLAG} flag to load OpenTUI's native renderer`,
      };
    }
    return { supported: true, reason: "" };
  }
  return { supported: false, reason: "unknown JavaScript runtime" };
}

export interface SpawnResult {
  status: number | null;
  signal?: NodeJS.Signals | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: Error;
}

export interface SpawnOptions {
  encoding?: "utf8";
  windowsHide?: boolean;
  env?: NodeJS.ProcessEnv;
  stdio?: "inherit" | "pipe";
}

export type SpawnLike = (command: string, args: readonly string[], options: SpawnOptions) => SpawnResult;

const realSpawn: SpawnLike = (command, args, options) =>
  spawnSync(command, [...args], {
    ...options,
    ...(options.stdio === "inherit" ? {} : { encoding: "utf8" as const }),
  }) as SpawnResult;

export interface BunCandidate {
  command: string;
  version: string;
}

/**
 * Locate a Bun new enough for OpenTUI: `$RAPTOR_BUN` first, then `bun` on
 * PATH. Returns null when neither answers with a usable version.
 */
export function findBun(env: NodeJS.ProcessEnv = process.env, spawn: SpawnLike = realSpawn): BunCandidate | null {
  const override = envVar(env, "BUN")?.trim() ?? "";
  const candidates = override.length > 0 && override !== "bun" ? [override, "bun"] : ["bun"];
  for (const command of candidates) {
    try {
      const result = spawn(command, ["--version"], { encoding: "utf8", windowsHide: true });
      if (result.error !== undefined || result.status !== 0) continue;
      const text = String(result.stdout ?? "") + "\n" + String(result.stderr ?? "");
      const match = /\d+\.\d+(?:\.\d+)?/.exec(text);
      if (match === null) continue;
      const version = match[0];
      if (versionAtLeast(version, MIN_BUN_VERSION)) return { command, version };
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

export interface LaunchInput {
  info: RuntimeInfo;
  /** Node binary to use for a self re-exec with `--experimental-ffi`. */
  execPath: string;
  /** Script the CLI was started with (passed to the new runtime). */
  entry: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  /** Resolved Bun command that is new enough, or null. */
  bun: string | null;
  /** True when RAPTOR_TUI_REEXEC is already set (do not relaunch again). */
  reexecAlready: boolean;
  /** True when the CLI is the standalone single executable application. */
  standalone?: boolean;
}

export type TuiLaunchPlan =
  | { kind: "run" }
  | { kind: "reexec"; command: string; args: string[]; env: NodeJS.ProcessEnv }
  | { kind: "fallback"; reason: string };

export function planTuiLaunch(input: LaunchInput): TuiLaunchPlan {
  if (input.standalone === true) {
    return {
      kind: "fallback",
      reason: "the standalone raptor executable does not bundle OpenTUI's native renderer",
    };
  }
  const support = checkRuntimeSupport(input.info);
  if (support.supported) return { kind: "run" };
  if (input.reexecAlready) {
    return { kind: "fallback", reason: support.reason + " (already relaunched once)" };
  }
  if (input.entry.length === 0) {
    return { kind: "fallback", reason: "cannot relaunch: the CLI entry script is unknown" };
  }
  if (
    input.info.runtime === "node" &&
    versionAtLeast(input.info.version, MIN_NODE_VERSION) &&
    !input.info.ffi
  ) {
    return {
      kind: "reexec",
      command: input.execPath,
      args: [TUI_FFI_FLAG, input.entry, ...input.args],
      env: { ...input.env, [TUI_REEXEC_ENV]: "1" },
    };
  }
  if (input.bun !== null) {
    return {
      kind: "reexec",
      command: input.bun,
      args: [input.entry, ...input.args],
      env: { ...input.env, [TUI_REEXEC_ENV]: "1" },
    };
  }
  return { kind: "fallback", reason: support.reason };
}

export type TuiLaunchOutcome =
  | { kind: "run" }
  | { kind: "relaunched"; status: number }
  | { kind: "fallback"; reason: string; hint: string };

export interface EnsureTuiOptions {
  env?: NodeJS.ProcessEnv;
  argv?: readonly string[];
  execPath?: string;
  entry?: string;
  spawn?: SpawnLike;
  detect?: DetectRuntimeInput;
  /** Overrides standalone detection (defaults to the current process). */
  standalone?: boolean;
}

/**
 * Decide whether the current process can host the TUI. When it cannot but
 * another supported runtime is available (Bun, or Node >= 26.4 with
 * `--experimental-ffi`), re-run the same CLI invocation under it synchronously
 * and report its exit status.
 */
export function ensureTuiRuntime(opts: EnsureTuiOptions = {}): TuiLaunchOutcome {
  const env = opts.env ?? process.env;
  const spawn = opts.spawn ?? realSpawn;
  const standalone = opts.standalone ?? isStandaloneExecutable();
  const info = detectRuntime({ ...(opts.detect ?? {}), env });
  const support = checkRuntimeSupport(info);
  if (!standalone && support.supported) return { kind: "run" };

  const entry = opts.entry ?? process.argv[1] ?? "";
  const argv = opts.argv ?? process.argv.slice(2);
  const bun = standalone ? null : findBun(env, spawn);
  const plan = planTuiLaunch({
    info,
    execPath: opts.execPath ?? process.execPath,
    entry,
    args: argv,
    env,
    bun: bun?.command ?? null,
    reexecAlready: env[TUI_REEXEC_ENV] === "1",
    standalone,
  });
  if (plan.kind === "run") return { kind: "run" };
  if (plan.kind === "fallback") {
    return {
      kind: "fallback",
      reason: plan.reason,
      hint: standalone ? TUI_STANDALONE_HINT : TUI_FALLBACK_HINT,
    };
  }

  const result = spawn(plan.command, plan.args, { stdio: "inherit", env: plan.env, windowsHide: false });
  if (result.error !== undefined) {
    return {
      kind: "fallback",
      reason: `could not relaunch under ${plan.command}: ${result.error.message}`,
      hint: TUI_FALLBACK_HINT,
    };
  }
  const status = result.status ?? (result.signal !== undefined && result.signal !== null ? 1 : 0);
  return { kind: "relaunched", status };
}
