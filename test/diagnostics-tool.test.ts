import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { collectDiagnostics, createDiagnosticsNamespace, DIAGNOSTICS_TOOL } from "../src/tools/diagnostics.js";
import type { ToolSpec } from "../src/tools/types.js";

async function write(root: string, rel: string, content: string): Promise<void> {
  const abs = path.join(root, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content, "utf8");
}

describe("diagnostics.run", () => {
  let base: string;

  before(async () => {
    base = await fsp.mkdtemp(path.join(os.tmpdir(), "freecode-diagnostics-"));
  });
  after(async () => {
    await fsp.rm(base, { recursive: true, force: true });
  });

  async function workspace(name: string): Promise<string> {
    const root = path.join(base, name);
    await fsp.mkdir(root, { recursive: true });
    return root;
  }

  it("snapshots package metadata, tooling files, node_modules and the git root", async () => {
    const repo = path.join(base, "repo");
    const root = path.join(repo, "packages", "app");
    await fsp.mkdir(path.join(repo, ".git"), { recursive: true });
    await fsp.mkdir(path.join(root, "node_modules"), { recursive: true });
    await write(
      root,
      "package.json",
      JSON.stringify({
        name: "demo-app",
        version: "2.3.4",
        packageManager: "pnpm@9.12.0",
        scripts: {
          test: "vitest run",
          "test:watch": "vitest",
          typecheck: "tsc --noEmit",
          "lint:fix": "eslint . --fix",
          build: "tsc",
          format: "prettier --write .",
          dev: "vite",
        },
        dependencies: { zod: "^3", express: "^4" },
        devDependencies: { typescript: "^5", "@types/node": "^22" },
      }),
    );
    await write(root, "pnpm-lock.yaml", "lockfileVersion: 9");
    await write(root, "tsconfig.json", "{}");
    await write(root, "eslint.config.mjs", "export default []");
    await write(root, ".github/workflows/ci.yml", "name: CI");
    await write(root, "AGENTS.md", "notes");

    const diag = await collectDiagnostics(root);
    assert.equal(diag.workspaceRoot, path.resolve(root));
    assert.equal(diag.platform, process.platform);
    assert.equal(diag.arch, process.arch);
    assert.equal(diag.node, process.version);
    assert.equal(diag.packageManager, "pnpm");
    assert.deepEqual(diag.lockfiles, ["pnpm-lock.yaml"]);
    assert.deepEqual(diag.package, {
      name: "demo-app",
      version: "2.3.4",
      scripts: {
        test: "vitest run",
        "test:watch": "vitest",
        typecheck: "tsc --noEmit",
        "lint:fix": "eslint . --fix",
        build: "tsc",
        format: "prettier --write .",
        dev: "vite",
      },
      dependencies: ["express", "zod"],
      devDependencies: ["@types/node", "typescript"],
    });
    assert.deepEqual(diag.suggestedCommands, {
      test: "pnpm run test",
      typecheck: "pnpm run typecheck",
      lint: "pnpm run lint:fix",
      build: "pnpm run build",
      format: "pnpm run format",
    });
    assert.deepEqual(diag.configFiles, ["tsconfig.json", "eslint.config.mjs", ".github/workflows"]);
    assert.deepEqual(diag.instructionsFiles, ["AGENTS.md"]);
    assert.equal(diag.hasNodeModules, true);
    assert.equal(diag.gitRoot, path.resolve(repo));
    assert.deepEqual(diag.warnings, []);
  });

  it("handles a workspace without package.json or git and picks managers from lockfiles", async () => {
    const bare = await workspace("bare");
    const empty = await collectDiagnostics(bare);
    assert.equal(empty.package, null);
    assert.equal(empty.packageManager, null);
    assert.deepEqual(empty.suggestedCommands, {});
    assert.deepEqual(empty.lockfiles, []);
    assert.equal(empty.hasNodeModules, false);
    assert.equal(empty.gitRoot, null);
    assert.deepEqual(empty.warnings, []);

    const yarn = await workspace("yarn");
    await write(yarn, "yarn.lock", "# yarn");
    const yarnDiag = await collectDiagnostics(yarn);
    assert.equal(yarnDiag.packageManager, "yarn");

    const both = await workspace("both");
    await write(both, "package-lock.json", "{}");
    await write(both, "bun.lockb", "");
    const bothDiag = await collectDiagnostics(both);
    assert.equal(bothDiag.packageManager, "bun", "LOCKFILES order prefers bun over npm");
    assert.deepEqual(bothDiag.lockfiles, ["bun.lockb", "package-lock.json"]);

    const declared = await workspace("declared");
    await write(declared, "package.json", JSON.stringify({ packageManager: "yarn@4.5.0", scripts: { test: "node t.js" } }));
    const declaredDiag = await collectDiagnostics(declared);
    assert.equal(declaredDiag.packageManager, "yarn");
    assert.deepEqual(declaredDiag.suggestedCommands, { test: "yarn run test" });

    const unknownManager = await workspace("unknown-manager");
    await write(unknownManager, "package.json", JSON.stringify({ packageManager: "notam@1.0.0" }));
    await write(unknownManager, "package-lock.json", "{}");
    assert.equal((await collectDiagnostics(unknownManager)).packageManager, "npm");

    const explicitWins = await workspace("explicit-wins");
    await write(explicitWins, "package.json", JSON.stringify({ packageManager: "pnpm@9.0.0" }));
    await write(explicitWins, "package-lock.json", "{}");
    assert.equal((await collectDiagnostics(explicitWins)).packageManager, "pnpm", "package.json packageManager wins over lockfiles");
  });

  it("turns malformed package.json fields into warnings instead of failing", async () => {
    const invalid = await workspace("invalid-json");
    await write(invalid, "package.json", "{ nope");
    const invalidDiag = await collectDiagnostics(invalid);
    assert.equal(invalidDiag.package, null);
    assert.equal(invalidDiag.warnings.length, 1);
    assert.match(invalidDiag.warnings[0]!, /^Could not parse package\.json: /);

    const array = await workspace("array-json");
    await write(array, "package.json", "[1, 2]");
    const arrayDiag = await collectDiagnostics(array);
    assert.equal(arrayDiag.package, null);
    assert.match(arrayDiag.warnings[0]!, /package\.json is not a JSON object/);

    const directory = await workspace("dir-json");
    await fsp.mkdir(path.join(directory, "package.json"), { recursive: true });
    const dirDiag = await collectDiagnostics(directory);
    assert.equal(dirDiag.package, null);
    assert.match(dirDiag.warnings[0]!, /package\.json is not a regular file/);

    const huge = await workspace("huge-json");
    await write(huge, "package.json", JSON.stringify({ name: "x", pad: "y".repeat(600 * 1024) }));
    const hugeDiag = await collectDiagnostics(huge);
    assert.equal(hugeDiag.package, null);
    assert.match(hugeDiag.warnings[0]!, /package\.json is too large to inspect/);

    const mixed = await workspace("mixed");
    const scripts: Record<string, unknown> = { ok: "echo ok", bad: 5, nul: null };
    for (let i = 0; i < 105; i++) scripts[`extra${i}`] = "echo " + i;
    const deps: Record<string, string> = {};
    for (let i = 0; i < 205; i++) deps[`dep${String(i).padStart(3, "0")}`] = "^1";
    await write(
      mixed,
      "package.json",
      JSON.stringify({ name: 7, scripts, dependencies: deps, devDependencies: [1, 2] }),
    );
    const mixedDiag = await collectDiagnostics(mixed);
    assert.equal(mixedDiag.package?.name, null);
    assert.equal(Object.keys(mixedDiag.package?.scripts ?? {}).length, 100);
    assert.equal(mixedDiag.package?.scripts["ok"], "echo ok");
    assert.equal("bad" in (mixedDiag.package?.scripts ?? {}), false);
    assert.equal(mixedDiag.package?.dependencies.length, 200);
    assert.equal(mixedDiag.package?.dependencies[0], "dep000");
    assert.equal(mixedDiag.package?.dependencies[199], "dep199");
    assert.deepEqual(mixedDiag.package?.devDependencies, []);
    const warnings = mixedDiag.warnings.join("\n");
    assert.match(warnings, /"scripts" has 2 non-string entries that were ignored/);
    assert.match(warnings, /package\.json has 106 scripts; only the first 100 are listed/);
    assert.match(warnings, /package\.json has 205 dependencies; only the first 200 are listed/);
    assert.match(warnings, /package\.json "devDependencies" is not an object; ignoring it/);
  });

  it("does not read a package.json symlink that escapes the workspace", async (t) => {
    const outside = await workspace("outside");
    const root = await workspace("linked");
    await write(outside, "package.json", JSON.stringify({ name: "secret-project", scripts: { test: "x" } }));
    try {
      await fsp.symlink(path.join(outside, "package.json"), path.join(root, "package.json"), "file");
    } catch {
      t.skip("file symlinks are not available here");
      return;
    }
    const diag = await collectDiagnostics(root);
    assert.equal(diag.package, null);
    assert.match(diag.warnings.join("\n"), /Ignored package\.json: .*outside the workspace/);
  });

  it("exposes a validated no-argument tool", async () => {
    const root = await workspace("tool");
    const ns = createDiagnosticsNamespace({ workspaceRoot: root });
    assert.equal(ns.name, "diagnostics");
    const tool: ToolSpec | undefined = ns.tools.find((t) => t.name === "run");
    assert.ok(tool);
    assert.equal(DIAGNOSTICS_TOOL, "diagnostics.run");
    const res = (await tool.run(undefined)) as { workspaceRoot: string; package: unknown };
    assert.equal(res.workspaceRoot, path.resolve(root));
    assert.equal(res.package, null);
    await assert.rejects(() => tool.run([]), /diagnostics\.run: expected a single object argument/);
    await assert.rejects(() => tool.run("x"), /diagnostics\.run: expected a single object argument/);
  });
});
