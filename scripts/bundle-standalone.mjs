#!/usr/bin/env node
/**
 * Build the standalone CLI executable (dist-release/raptor-cli.exe) using a
 * Node Single Executable Application (SEA) + postject. This runs on Windows
 * (the injected base binary is the host Node executable) and needs no Node.js
 * installed at runtime.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = process.cwd();
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const version = (process.env.RAPTOR_VERSION ?? pkg.version).trim().replace(/^v/i, "");
const defaultOut = path.join("dist-release", process.platform === "win32" ? "raptor-cli.exe" : "raptor-cli");
const outfile = path.resolve(root, process.env.RAPTOR_STANDALONE_OUT ?? defaultOut);
const workDir = path.join(path.dirname(outfile), ".standalone-build");
const bundleFile = path.join(workDir, "raptor-cli.cjs");
const blobFile = path.join(workDir, "raptor-cli.blob");
const seaConfigFile = path.join(workDir, "sea-config.json");
const SENTINEL_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";

mkdirSync(path.dirname(outfile), { recursive: true });
rmSync(workDir, { recursive: true, force: true });
mkdirSync(workDir, { recursive: true });

const require = createRequire(import.meta.url);
const moduleUrl = pathToFileURL(path.join(path.dirname(outfile), "raptor-cli.js")).href;

/**
 * @opentui/core is only imported lazily by `--tui`, which the standalone
 * executable always falls back from (its native renderer is not bundled).
 * Stubbing it keeps top-level await and native renderer code out of the CJS
 * SEA bundle.
 */
const stubOpenTui = {
  name: "stub-opentui",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^@opentui\/core(\/.*)?$/ }, (args) => ({
      path: args.path,
      namespace: "opentui-stub",
    }));
    pluginBuild.onLoad({ filter: /.*/, namespace: "opentui-stub" }, () => ({
      contents:
        "const handler = { get: (target, prop) => (prop === '__esModule' ? false : class OpenTuiStub {}) };\n" +
        "module.exports = new Proxy({}, handler);\n",
      loader: "js",
    }));
  },
};

console.log(`Bundling standalone CLI ${version}...`);
await build({
  entryPoints: [path.join(root, "src", "cli.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node20",
  outfile: bundleFile,
  define: {
    __RAPTOR_VERSION__: JSON.stringify(version),
    __RAPTOR_MODULE_URL__: JSON.stringify(""),
    "import.meta.url": JSON.stringify(moduleUrl),
  },
  plugins: [stubOpenTui],
  legalComments: "none",
  logLevel: "warning",
});

writeFileSync(
  seaConfigFile,
  JSON.stringify(
    {
      main: bundleFile,
      output: blobFile,
      disableExperimentalSEAWarning: true,
      useSnapshot: false,
      useCodeCache: false,
    },
    null,
    2,
  ) + "\n",
  "utf8",
);

const sea = spawnSync(process.execPath, ["--experimental-sea-config", seaConfigFile], {
  stdio: "inherit",
  windowsHide: true,
});
if (sea.error) throw sea.error;
if (sea.status !== 0) throw new Error(`node --experimental-sea-config failed with exit code ${sea.status ?? "unknown"}`);
if (!existsSync(blobFile)) throw new Error("SEA blob was not produced.");

copyFileSync(process.execPath, outfile);
chmodSync(outfile, 0o755);

if (process.platform === "win32") {
  // A modified signed PE is no longer valid; strip the signature first when
  // signtool is available (best effort - unsigned node.exe needs no removal).
  const signtool = findSigntool();
  if (signtool !== null) {
    const removed = spawnSync(signtool, ["remove", "/s", outfile], { stdio: "ignore", windowsHide: true });
    if (removed.status !== 0) {
      // Most commonly "no signature found"; postject can still inject.
    }
  }
}

const postjectCli = path.join(path.dirname(require.resolve("postject")), "cli.js");
const injectArgs = [
  postjectCli,
  outfile,
  "NODE_SEA_BLOB",
  blobFile,
  "--sentinel-fuse",
  SENTINEL_FUSE,
  "--overwrite",
];
const injected = spawnSync(process.execPath, injectArgs, { stdio: "inherit", windowsHide: true });
if (injected.error) throw injected.error;
if (injected.status !== 0) throw new Error(`postject failed with exit code ${injected.status ?? "unknown"}`);

rmSync(workDir, { recursive: true, force: true });
const bytes = readFileSync(outfile);
const hash = createHash("sha256").update(bytes).digest("hex");
console.log(`Built ${outfile} (${bytes.length} bytes, sha256 ${hash})`);

if (process.env.RAPTOR_SKIP_STANDALONE_CHECK !== "1") {
  const check = spawnSync(outfile, ["--version"], { encoding: "utf8", windowsHide: true });
  if (check.error) throw check.error;
  const output = `${check.stdout ?? ""}${check.stderr ?? ""}`.trim();
  if (check.status !== 0 || !output.includes(version)) {
    throw new Error(`Standalone executable check failed (exit ${check.status ?? "unknown"}): ${output}`);
  }
  console.log(`Verified ${path.basename(outfile)} --version => ${output}`);
}

function findSigntool() {
  if (process.env.SIGNTOOL && existsSync(process.env.SIGNTOOL)) return process.env.SIGNTOOL;
  const onPath = spawnSync("where", ["signtool"], { encoding: "utf8", windowsHide: true });
  if (onPath.status === 0) {
    const first = (onPath.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).find((line) => line.length > 0);
    if (first && existsSync(first)) return first;
  }
  const kitsRoot = path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Windows Kits", "10", "bin");
  if (!existsSync(kitsRoot)) return null;
  let versions;
  try {
    versions = readdirSync(kitsRoot).sort().reverse();
  } catch {
    return null;
  }
  for (const version of versions) {
    const candidate = path.join(kitsRoot, version, "x64", "signtool.exe");
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* try the next version */
    }
  }
  return null;
}
