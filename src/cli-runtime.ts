/**
 * Runtime abstraction for running as plain Node.js (`node dist/cli.js ...`)
 * or as a self-contained single executable application (SEA).
 *
 * Node mode spawns `node <entry> ...args`; standalone mode spawns the current
 * executable directly with `...args`. Both modes slice user arguments from
 * `process.argv.slice(2)`: Node gives `[node, script, ...args]` and Node SEA
 * gives `[raptor-cli.exe, raptor-cli.exe, ...args]`.
 */
import path from "node:path";

export type CliRuntimeMode = "node" | "standalone";

export interface CliRuntimeInfo {
  mode: CliRuntimeMode;
  /** Node script in node mode; the executable itself in standalone mode. */
  entry: string;
  /** Executable used to spawn the CLI. */
  command: string;
}

export interface CliRuntimeProbe {
  standalone?: boolean;
  execPath?: string;
  argv?: readonly string[];
  platform?: NodeJS.Platform;
}

/** True when this process is a Node Single Executable Application. */
export function isStandaloneExecutable(): boolean {
  try {
    const getBuiltin = (process as NodeJS.Process & { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltin !== "function") return false;
    const sea = getBuiltin.call(process, "node:sea") as { isSea?: () => boolean } | undefined;
    return typeof sea?.isSea === "function" && sea.isSea() === true;
  } catch {
    return false;
  }
}

export function sameExecutablePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

export function cliRuntime(probe: CliRuntimeProbe = {}): CliRuntimeInfo {
  const standalone = probe.standalone ?? isStandaloneExecutable();
  const execPath = probe.execPath ?? process.execPath;
  const argv = probe.argv ?? process.argv;
  if (standalone) {
    return { mode: "standalone", entry: execPath, command: execPath };
  }
  const script = argv[1] ?? "";
  return {
    mode: "node",
    entry: script.length > 0 ? path.resolve(script) : "",
    command: execPath,
  };
}

export function cliRuntimeFromEntry(
  cliEntry: string | undefined,
  probe: CliRuntimeProbe = {},
): CliRuntimeInfo {
  const runtime = cliRuntime(probe);
  if (runtime.mode === "standalone") return runtime;
  const entry = cliEntry !== undefined && cliEntry.length > 0 ? path.resolve(cliEntry) : runtime.entry;
  return { ...runtime, entry };
}

/** Arguments passed to `command` so it runs the CLI with `args`. */
export function cliExecArgs(
  args: readonly string[],
  runtime: Pick<CliRuntimeInfo, "mode" | "entry"> = cliRuntime(),
): string[] {
  return runtime.mode === "standalone" ? [...args] : [runtime.entry, ...args];
}

export function cliCommand(
  args: readonly string[],
  runtime: CliRuntimeInfo = cliRuntime(),
): { command: string; args: string[] } {
  return { command: runtime.command, args: cliExecArgs(args, runtime) };
}

declare const __RAPTOR_MODULE_URL__: string | undefined;

/** URL of the current module, or null when bundled without a usable runtime URL. */
export function moduleFileUrl(): string | null {
  if (typeof __RAPTOR_MODULE_URL__ === "string") {
    return __RAPTOR_MODULE_URL__.length > 0 ? __RAPTOR_MODULE_URL__ : null;
  }
  try {
    return typeof import.meta.url === "string" && import.meta.url.length > 0 ? import.meta.url : null;
  } catch {
    return null;
  }
}
