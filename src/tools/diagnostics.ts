import { promises as fsp } from "node:fs";
import path from "node:path";
import { resolveRealInWorkspace } from "./fsutil.js";
import type { ToolNamespace } from "./types.js";
import { asObject, errorMessage } from "./validate.js";

export const DIAGNOSTICS_TOOL = "diagnostics.run";
const MAX_PACKAGE_JSON_BYTES = 512 * 1024;
const MAX_SCRIPTS = 100;
const MAX_DEPENDENCIES = 200;

const LOCKFILES: ReadonlyArray<{ file: string; manager: string }> = [
  { file: "bun.lockb", manager: "bun" },
  { file: "bun.lock", manager: "bun" },
  { file: "pnpm-lock.yaml", manager: "pnpm" },
  { file: "yarn.lock", manager: "yarn" },
  { file: "package-lock.json", manager: "npm" },
];

const CONFIG_FILES: readonly string[] = [
  "tsconfig.json",
  "jsconfig.json",
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  ".eslintrc.json",
  ".eslintrc.yml",
  ".eslintrc.yaml",
  "biome.json",
  "biome.jsonc",
  ".prettierrc",
  ".prettierrc.json",
  ".prettierrc.js",
  ".prettierrc.cjs",
  "prettier.config.js",
  "prettier.config.cjs",
  "prettier.config.mjs",
  "vitest.config.ts",
  "vitest.config.js",
  "vitest.config.mts",
  "jest.config.js",
  "jest.config.ts",
  "jest.config.cjs",
  "jest.config.mjs",
  "vite.config.ts",
  "vite.config.js",
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "pyproject.toml",
  "setup.cfg",
  "Cargo.toml",
  "go.mod",
  "Makefile",
  "justfile",
  "Dockerfile",
  "docker-compose.yml",
  "compose.yaml",
  ".github/workflows",
];

const INSTRUCTIONS_FILES: readonly string[] = ["AGENTS.md", "CLAUDE.md"];

type SuggestedRole = "test" | "typecheck" | "lint" | "build" | "format";

const SCRIPT_PATTERNS: Record<SuggestedRole, readonly RegExp[]> = {
  test: [/^test$/i, /^test[:._-]/i, /\btest\b/i],
  typecheck: [/^(typecheck|type-check|types|check-types|tsc)(?:[:._-].*)?$/i, /type.?check/i],
  lint: [/^lint$/i, /^lint[:._-]/i, /\blint\b/i],
  build: [/^build$/i, /^build[:._-]/i, /\bbuild\b/i],
  format: [/^format$/i, /^format[:._-]/i, /^prettier$/i, /\bformat\b/i],
};

export interface PackageDiagnostics {
  name: string | null;
  version: string | null;
  scripts: Record<string, string>;
  dependencies: string[];
  devDependencies: string[];
}

export interface DiagnosticsResult {
  workspaceRoot: string;
  platform: NodeJS.Platform;
  arch: string;
  node: string;
  packageManager: string | null;
  lockfiles: string[];
  package: PackageDiagnostics | null;
  suggestedCommands: Partial<Record<SuggestedRole, string>>;
  configFiles: string[];
  instructionsFiles: string[];
  hasNodeModules: boolean;
  gitRoot: string | null;
  warnings: string[];
}

async function exists(abs: string): Promise<boolean> {
  try {
    await fsp.lstat(abs);
    return true;
  } catch {
    return false;
  }
}

async function findGitRoot(start: string): Promise<string | null> {
  let dir = path.resolve(start);
  for (;;) {
    if (await exists(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringList(value: unknown, field: string, warnings: string[]): string[] {
  if (value === undefined) return [];
  if (!isRecord(value)) {
    warnings.push(`package.json "${field}" is not an object; ignoring it`);
    return [];
  }
  const names = Object.keys(value).filter((key) => key.length > 0).sort();
  if (names.length > MAX_DEPENDENCIES) {
    warnings.push(`package.json has ${names.length} ${field}; only the first ${MAX_DEPENDENCIES} are listed`);
    return names.slice(0, MAX_DEPENDENCIES);
  }
  return names;
}

function extractScripts(value: unknown, warnings: string[]): Record<string, string> {
  const scripts: Record<string, string> = {};
  if (value === undefined) return scripts;
  if (!isRecord(value)) {
    warnings.push('package.json "scripts" is not an object; ignoring it');
    return scripts;
  }
  let total = 0;
  let ignored = 0;
  for (const [key, raw] of Object.entries(value)) {
    if (key.length === 0) continue;
    if (typeof raw !== "string") {
      ignored++;
      continue;
    }
    total++;
    if (Object.keys(scripts).length >= MAX_SCRIPTS) continue;
    scripts[key] = raw;
  }
  if (ignored > 0) warnings.push(`package.json "scripts" has ${ignored} non-string ${ignored === 1 ? "entry" : "entries"} that were ignored`);
  if (total > MAX_SCRIPTS) warnings.push(`package.json has ${total} scripts; only the first ${MAX_SCRIPTS} are listed`);
  return scripts;
}

async function readPackageJson(root: string, warnings: string[]): Promise<Record<string, unknown> | null> {
  const input = "package.json";
  const abs = path.join(root, input);
  let real: string;
  try {
    real = await resolveRealInWorkspace(root, abs, DIAGNOSTICS_TOOL, input);
  } catch (err) {
    warnings.push(`Ignored ${input}: ${errorMessage(err)}`);
    return null;
  }
  let stat;
  try {
    stat = await fsp.stat(real);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    warnings.push(`Could not read ${input}: ${errorMessage(err)}`);
    return null;
  }
  if (!stat.isFile()) {
    warnings.push(`${input} is not a regular file; ignoring it`);
    return null;
  }
  if (stat.size > MAX_PACKAGE_JSON_BYTES) {
    warnings.push(`${input} is too large to inspect (${stat.size} bytes; limit ${MAX_PACKAGE_JSON_BYTES})`);
    return null;
  }
  let text: string;
  try {
    text = await fsp.readFile(real, "utf8");
  } catch (err) {
    warnings.push(`Could not read ${input}: ${errorMessage(err)}`);
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    warnings.push(`Could not parse ${input}: ${errorMessage(err)}`);
    return null;
  }
  if (!isRecord(parsed)) {
    warnings.push(`${input} is not a JSON object; ignoring it`);
    return null;
  }
  return parsed;
}

function pickSuggestedCommands(scripts: Record<string, string>, packageManager: string): Partial<Record<SuggestedRole, string>> {
  const keys = Object.keys(scripts);
  const result: Partial<Record<SuggestedRole, string>> = {};
  for (const role of Object.keys(SCRIPT_PATTERNS) as SuggestedRole[]) {
    for (const pattern of SCRIPT_PATTERNS[role]) {
      const match = keys.find((key) => pattern.test(key));
      if (match !== undefined) {
        result[role] = `${packageManager} run ${match}`;
        break;
      }
    }
  }
  return result;
}

/** Collect a read-only snapshot of the workspace and its tooling. Never spawns processes. */
export async function collectDiagnostics(workspaceRoot: string): Promise<DiagnosticsResult> {
  const root = path.resolve(workspaceRoot);
  const warnings: string[] = [];

  const packageJson = await readPackageJson(root, warnings);
  const scripts = extractScripts(packageJson?.["scripts"], warnings);
  const dependencies = stringList(packageJson?.["dependencies"], "dependencies", warnings);
  const devDependencies = stringList(packageJson?.["devDependencies"], "devDependencies", warnings);

  const [lockPresent, configPresent, instructionsPresent, hasNodeModules, gitRoot] = await Promise.all([
    Promise.all(LOCKFILES.map((l) => exists(path.join(root, l.file)))),
    Promise.all(CONFIG_FILES.map((file) => exists(path.join(root, file)))),
    Promise.all(INSTRUCTIONS_FILES.map((file) => exists(path.join(root, file)))),
    exists(path.join(root, "node_modules")),
    findGitRoot(root),
  ]);
  const lockfiles = LOCKFILES.filter((_, i) => lockPresent[i] === true).map((l) => l.file);
  const configFiles = CONFIG_FILES.filter((_, i) => configPresent[i] === true);
  const instructionsFiles = INSTRUCTIONS_FILES.filter((_, i) => instructionsPresent[i] === true);

  let packageManager: string | null = null;
  const declared = packageJson?.["packageManager"];
  if (typeof declared === "string") {
    const name = declared.trim().split("@")[0]?.toLowerCase() ?? "";
    if (LOCKFILES.some((l) => l.manager === name)) packageManager = name;
  }
  if (packageManager === null) {
    const found = LOCKFILES.find((_, i) => lockPresent[i] === true);
    if (found !== undefined) packageManager = found.manager;
  }

  const pkg: PackageDiagnostics | null =
    packageJson === null
      ? null
      : {
          name: typeof packageJson["name"] === "string" ? packageJson["name"] : null,
          version: typeof packageJson["version"] === "string" ? packageJson["version"] : null,
          scripts,
          dependencies,
          devDependencies,
        };

  return {
    workspaceRoot: root,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    packageManager,
    lockfiles,
    package: pkg,
    suggestedCommands: packageManager !== null && packageJson !== null ? pickSuggestedCommands(scripts, packageManager) : {},
    configFiles,
    instructionsFiles,
    hasNodeModules,
    gitRoot,
    warnings,
  };
}

export function createDiagnosticsNamespace(opts: { workspaceRoot: string }): ToolNamespace {
  return {
    name: "diagnostics",
    tools: [
      {
        name: "run",
        description:
          'Collect a read-only workspace diagnostics snapshot without spawning processes: runtime info (node/platform/arch), workspaceRoot, gitRoot (repository containing the workspace, or null), packageManager (from package.json packageManager or lockfiles), lockfiles, package.json name/version/scripts/dependencies/devDependencies, suggestedCommands ({ test?, typecheck?, lint?, build?, format? } as "<pm> run <script>"), configFiles, instructionsFiles (AGENTS.md/CLAUDE.md), hasNodeModules and warnings. Use it at the start of a task to pick the right project commands, then run them with shell.run.',
        signature:
          'function run(): Promise<{ workspaceRoot: string; platform: string; arch: string; node: string; packageManager: string | null; lockfiles: string[]; package: { name: string | null; version: string | null; scripts: Record<string, string>; dependencies: string[]; devDependencies: string[] } | null; suggestedCommands: { test?: string; typecheck?: string; lint?: string; build?: string; format?: string }; configFiles: string[]; instructionsFiles: string[]; hasNodeModules: boolean; gitRoot: string | null; warnings: string[] }>;',
        run: async (args: unknown) => {
          asObject(args, DIAGNOSTICS_TOOL);
          return collectDiagnostics(opts.workspaceRoot);
        },
      },
    ],
  };
}
