import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { startFakeClaude, type FakeClaude } from "./fake-claude.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "dist", "cli.js");
const F = "```";
const execBlock = (code: string): string => F + "exec\n" + code + "\n" + F + "\n";

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(ANTHROPIC_|CLAUDE|CODEMODE_|RAPTOR_)/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, NO_COLOR: "1", RAPTOR_TEST: "1", NODE_ENV: "test", ...extra };
}

function runCli(args: string[], cwd: string, fake: FakeClaude, home: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: cleanEnv({ CLAUDE_SESSION_KEY: "sk-ant-sid01-test", CLAUDE_BASE_URL: fake.url, RAPTOR_HOME: home, HOME: home, USERPROFILE: home }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout += c));
    child.stderr.on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("CLI timed out.\n--- stdout ---\n" + stdout + "\n--- stderr ---\n" + stderr));
    }, 30_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe("diagnostics.run namespace (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-diagnostics-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("is declared to the model, suggests package scripts and traces cleanly", async () => {
    const workspace = path.join(tmpRoot, "ws");
    const home = path.join(tmpRoot, "home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    await fsp.writeFile(
      path.join(workspace, "package.json"),
      JSON.stringify({
        name: "cli-demo",
        scripts: { test: "vitest run", typecheck: "tsc --noEmit", lint: "eslint ." },
        devDependencies: { typescript: "^5" },
      }),
      "utf8",
    );
    await fsp.writeFile(path.join(workspace, "package-lock.json"), "{}", "utf8");
    await fsp.writeFile(path.join(workspace, "AGENTS.md"), "notes", "utf8");

    const code = [
      "const d = await tools.diagnostics.run();",
      "text(JSON.stringify({ pm: d.packageManager, suggested: d.suggestedCommands, instructions: d.instructionsFiles, deps: d.package?.devDependencies }));",
    ].join("\n");
    const fake = await startFakeClaude([{ text: execBlock(code) }, { text: "Diagnostics done." }]);
    try {
      const result = await runCli(["--no-session", "what commands does this project have?"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      const instructions = completions[0]!.body.prompt as string;
      assert.ok(instructions.includes("namespace diagnostics {"), "full declarations include diagnostics");
      assert.ok(instructions.includes("tools.diagnostics.run()"), "guidance mentions the tool");
      assert.ok(instructions.includes("function run(): Promise<{ workspaceRoot:"), instructions);
      const second = completions[1]!.body.prompt as string;
      assert.ok(second.includes('<exec_result status="ok">'), second);
      assert.ok(
        second.includes(
          '{"pm":"npm","suggested":{"test":"npm run test","typecheck":"npm run typecheck","lint":"npm run lint"},"instructions":["AGENTS.md"],"deps":["typescript"]}',
        ),
        second,
      );
      assert.match(result.stdout, /Diagnostics done\./);
      assert.match(result.stderr, /diagnostics · npm · 3 scripts/);
    } finally {
      await fake.close();
    }
  });
});
