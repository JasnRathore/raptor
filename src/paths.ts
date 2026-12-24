/**
 * `raptor paths`: inspect and customize where raptor keeps its data and which
 * CLI / Node executable the desktop app should run.
 *
 * All settings live in the small `~/.raptor-location.json` bootstrap file, so
 * they can be changed even when the data folder itself is moved or broken.
 */
import os from "node:os";
import {
  getConfigPaths,
  readLocationSettings,
  resetDataHome,
  saveLocationPaths,
  setDataHome,
  type ConfigPaths,
  type DataHomeChangeResult,
  type LocationPathUpdate,
  type LocationSettings,
} from "./config.js";
import { envVar } from "./env.js";

export interface PathsOverrides {
  home: string | null;
  cli: string | null;
  node: string | null;
}

export interface PathsStatus {
  home: string;
  configFile: string;
  historyFile: string;
  identityFile: string;
  source: ConfigPaths["source"];
  defaultHome: string;
  userHome: string;
  locationFile: string;
  customHome: string | null;
  savedCliPath: string | null;
  savedNodePath: string | null;
  overrides: PathsOverrides;
}

export interface PathsCommandOptions {
  json?: boolean;
  setData?: string;
  resetData?: boolean;
  setCli?: string;
  resetCli?: boolean;
  setNode?: string;
  resetNode?: boolean;
}

export interface PathsRuntime {
  env?: NodeJS.ProcessEnv;
  userHome?: string;
  cwd?: string;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

export function pathsStatus(
  env: NodeJS.ProcessEnv = process.env,
  userHome: string = os.homedir(),
): PathsStatus {
  const paths = getConfigPaths(env, userHome);
  const saved: LocationSettings = readLocationSettings(userHome);
  return {
    home: paths.home,
    configFile: paths.file,
    historyFile: paths.historyFile,
    identityFile: paths.identityFile,
    source: paths.source,
    defaultHome: paths.defaultHome,
    userHome: paths.userHome,
    locationFile: paths.locationFile,
    customHome: paths.customHome,
    savedCliPath: saved.cliPath ?? null,
    savedNodePath: saved.nodePath ?? null,
    overrides: {
      home: nonEmpty(envVar(env, "HOME")),
      cli: nonEmpty(envVar(env, "CLI")),
      node: nonEmpty(envVar(env, "NODE")),
    },
  };
}

function formatStatus(status: PathsStatus): string[] {
  const lines = [
    `Data folder: ${status.home}`,
    `  source: ${status.source}`,
    `  default: ${status.defaultHome}`,
  ];
  if (status.customHome !== null && status.customHome !== status.home) {
    lines.push(`  saved custom folder: ${status.customHome}`);
  }
  lines.push(
    `Config file: ${status.configFile}`,
    `Location file: ${status.locationFile}`,
    `Saved CLI path: ${status.savedCliPath ?? "(not set)"}`,
    `Saved Node path: ${status.savedNodePath ?? "(not set)"}`,
  );
  const overrides = Object.entries(status.overrides).filter(([, value]) => value !== null);
  lines.push(
    `Environment overrides: ${
      overrides.length === 0
        ? "(none)"
        : overrides.map(([key, value]) => `${key.toUpperCase()}=${value}`).join(", ")
    }`,
  );
  return lines;
}

function formatDataChange(change: DataHomeChangeResult): string[] {
  const lines: string[] = [];
  if (change.home === change.previousHome) {
    lines.push(`Data folder is already ${change.home}.`);
  } else {
    lines.push(`Data folder changed from ${change.previousHome} to ${change.home}.`);
    if (change.migrated) {
      const noun = change.copiedFiles === 1 ? "file" : "files";
      lines.push(`Copied ${change.copiedFiles} ${noun} into the new folder.`);
    } else if (change.destinationHadData) {
      lines.push("The destination already had data, so its files were kept and nothing was overwritten.");
    } else {
      lines.push("The previous folder had no files to copy.");
    }
  }
  lines.push("Restart running sessions and the background daemon to use the new data folder.");
  return lines;
}

function extractCliPath(settings: LocationSettings): string | null {
  return settings.cliPath ?? null;
}

function extractNodePath(settings: LocationSettings): string | null {
  return settings.nodePath ?? null;
}

export async function runPathsCommand(options: PathsCommandOptions, runtime: PathsRuntime = {}): Promise<number> {
  const env = runtime.env ?? process.env;
  const userHome = runtime.userHome ?? os.homedir();
  const cwd = runtime.cwd ?? process.cwd();
  const out = runtime.stdout ?? ((text: string) => process.stdout.write(text));
  const errOut = runtime.stderr ?? ((text: string) => process.stderr.write(text));
  const print = (lines: string[]): void => {
    for (const line of lines) out(line + "\n");
  };
  const fail = (message: string): number => {
    errOut(message + "\n");
    return 1;
  };

  if (options.setData !== undefined && options.resetData === true) {
    return fail("Use either --set-data or --reset-data, not both.");
  }
  if (options.setCli !== undefined && options.resetCli === true) {
    return fail("Use either --set-cli or --reset-cli, not both.");
  }
  if (options.setNode !== undefined && options.resetNode === true) {
    return fail("Use either --set-node or --reset-node, not both.");
  }

  try {
    const changed: {
      data?: DataHomeChangeResult;
      cliPath?: string | null;
      nodePath?: string | null;
    } = {};
    let dataChange: DataHomeChangeResult | null = null;

    if (options.setData !== undefined) {
      dataChange = await setDataHome(options.setData, { env, userHome, cwd });
      changed.data = dataChange;
    } else if (options.resetData === true) {
      dataChange = await resetDataHome({ env, userHome, cwd });
      changed.data = dataChange;
    }

    const update: LocationPathUpdate = {};
    let cliTouched = false;
    let nodeTouched = false;
    if (options.setCli !== undefined) {
      update.cliPath = options.setCli;
      cliTouched = true;
    } else if (options.resetCli === true) {
      update.cliPath = null;
      cliTouched = true;
    }
    if (options.setNode !== undefined) {
      update.nodePath = options.setNode;
      nodeTouched = true;
    } else if (options.resetNode === true) {
      update.nodePath = null;
      nodeTouched = true;
    }
    if (cliTouched || nodeTouched) {
      const saved = await saveLocationPaths(update, { userHome, cwd });
      if (cliTouched) changed.cliPath = extractCliPath(saved);
      if (nodeTouched) changed.nodePath = extractNodePath(saved);
    }

    const status = pathsStatus(env, userHome);
    const mutated = dataChange !== null || cliTouched || nodeTouched;
    if (options.json === true) {
      print([JSON.stringify(mutated ? { changed, status } : status)]);
      return 0;
    }

    if (mutated) {
      const lines: string[] = [];
      if (dataChange !== null) lines.push(...formatDataChange(dataChange));
      if (cliTouched) {
        lines.push(
          changed.cliPath === null
            ? "CLI path reset; the bundled or development CLI will be used."
            : `CLI path saved: ${changed.cliPath ?? ""}`,
        );
      }
      if (nodeTouched) {
        lines.push(
          changed.nodePath === null
            ? "Node path reset; node from PATH will be used."
            : `Node executable saved: ${changed.nodePath ?? ""}`,
        );
      }
      lines.push("", ...formatStatus(status));
      print(lines);
    } else {
      print(formatStatus(status));
    }
    return 0;
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}
