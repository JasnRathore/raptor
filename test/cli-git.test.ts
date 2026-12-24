import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { startFakeClaude, type FakeClaude } from "./fake-claude.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "dist", "cli.js");
const gitAvailable = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
const missingConfig = path.join(os.tmpdir(), "raptor-test-no-gitconfig");
const F = "```";
const execBlock = (code: string): string => F + "exec\n" + code + "\n" + F + "\n";

function testGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: missingConfig,
    GIT_TERMINAL_PROMPT: "0",
  };
}

function gitExec(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: testGitEnv(), windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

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

describe("git namespace (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-git-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("exposes git.status, git.diff and git.log inside exec with traces", async (t) => {
    if (!gitAvailable) return t.skip("git is not available");
    const workspace = path.join(tmpRoot, "repo");
    const home = path.join(tmpRoot, "home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    gitExec(workspace, ["init", "-q", "-b", "main"]);
    gitExec(workspace, ["config", "user.name", "Test Author"]);
    gitExec(workspace, ["config", "user.email", "test@example.com"]);
    gitExec(workspace, ["config", "commit.gpgsign", "false"]);
    gitExec(workspace, ["config", "core.autocrlf", "false"]);
    await fsp.writeFile(path.join(workspace, "a.txt"), "one\n", "utf8");
    gitExec(workspace, ["add", "-A"]);
    gitExec(workspace, ["commit", "-q", "-m", "initial"]);
    await fsp.writeFile(path.join(workspace, "a.txt"), "TWO\n", "utf8");

    const code = [
      "const s = await tools.git.status();",
      "const d = await tools.git.diff();",
      "const l = await tools.git.log({ limit: 1 });",
      'text(JSON.stringify({ branch: s.branch, clean: s.clean, unstaged: s.unstaged.map((e) => e.path), hasDiff: d.diff.includes("-one") && d.diff.includes("+TWO"), subject: l.commits[0].subject }));',
    ].join("\n");
    const fake = await startFakeClaude([{ text: execBlock(code) }, { text: "All checked." }]);
    try {
      const result = await runCli(["--no-session", "check the repo"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      const instructions = completions[0]!.body.prompt as string;
      assert.ok(instructions.includes("namespace git {"), "git declarations are in the instructions");
      assert.ok(instructions.includes("function status(): Promise<"), "git.status is declared");
      const second = completions[1]!.body.prompt as string;
      assert.ok(
        second.includes('{"branch":"main","clean":false,"unstaged":["a.txt"],"hasDiff":true,"subject":"initial"}'),
        second,
      );
      assert.match(result.stderr, /git status · main · 1 changed/);
      assert.match(result.stderr, /git diff · \+1 −1/);
      assert.match(result.stderr, /git log · 1 commit/);
    } finally {
      await fake.close();
    }
  });
});
