#!/usr/bin/env node
/**
 * Generate latest.json for a GitHub release from files in an assets directory.
 *
 * Usage: node scripts/release-manifest.mjs <version> <releaseBaseUrl> <assetsDir> <outFile>
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

const [versionArg, baseArg, assetsArg, outArg] = process.argv.slice(2);
if (!versionArg || !baseArg || !assetsArg || !outArg) {
  console.error("Usage: node scripts/release-manifest.mjs <version> <releaseBaseUrl> <assetsDir> <outFile>");
  process.exit(1);
}
const version = versionArg.replace(/^v/i, "");
const base = baseArg.replace(/\/+$/, "");
const assetsDir = path.resolve(assetsArg);

function asset(name) {
  const file = path.join(assetsDir, name);
  if (!existsSync(file)) return null;
  const bytes = readFileSync(file);
  return {
    url: `${base}/${name}`,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: statSync(file).size,
    filename: name,
  };
}

const cli = asset("raptor-cli.js");
if (cli === null) {
  console.error(`Missing ${path.join(assetsDir, "raptor-cli.js")}`);
  process.exit(1);
}

const cliExecutable = {};
const windowsCli = asset("raptor-windows-x64-cli.exe");
if (windowsCli !== null) cliExecutable.windows = windowsCli;

const desktop = {};
const windows = asset("raptor-windows-x64.exe");
if (windows !== null) desktop.windows = windows;
const macos = asset("raptor-macos-universal");
if (macos !== null) desktop.macos = macos;
const linux = asset("raptor-linux-x64");
if (linux !== null) desktop.linux = linux;

const installers = {};
const windowsInstallers = {};
const msi = asset("raptor-windows-x64.msi");
if (msi !== null) windowsInstallers.msi = msi;
const nsis = asset("raptor-windows-x64-setup.exe");
if (nsis !== null) windowsInstallers.nsis = nsis;
if (Object.keys(windowsInstallers).length > 0) installers.windows = windowsInstallers;

const manifest = {
  version,
  notes: (process.env.RELEASE_NOTES ?? `raptor ${version}`).trim(),
  publishedAt: new Date().toISOString(),
  cli,
  ...(Object.keys(cliExecutable).length > 0 ? { cliExecutable } : {}),
  ...(Object.keys(desktop).length > 0 ? { desktop } : {}),
  ...(Object.keys(installers).length > 0 ? { installers } : {}),
};
const outFile = path.resolve(outArg);
writeFileSync(outFile, JSON.stringify(manifest, null, 2) + "\n", "utf8");
console.log(`Wrote ${outFile}`);
