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
      stdio: ["pipe", "pipe", "pipe"],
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
    child.stdin.end();
  });
}

describe("--stop-at-exec (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-stopat-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function setup(name: string): Promise<{ workspace: string; home: string }> {
    const workspace = path.join(tmpRoot, name, "ws");
    const home = path.join(tmpRoot, name, "home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    return { workspace, home };
  }

  it("stops at the first closed exec block, runs it, and skips trailing prose", async () => {
    const { workspace, home } = await setup("stop-on");
    const trailing = "TRAILING PROSE SHOULD BE SKIPPED";
    const reply = `Intro.\n${execBlock('text("ran")')}${trailing}\n`;
    const fake = await startFakeClaude([
      { text: reply, textChunkSize: 7, delayMs: 2 },
      { text: "Done." },
    ]);
    try {
      const result = await runCli(["--no-session", "--stop-at-exec", "go"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /Each reply stops streaming at its first complete exec block/);
      assert.match(result.stdout, /Intro\./);
      assert.doesNotMatch(result.stdout, /TRAILING PROSE/, "text after the closing fence is never read or shown");
      assert.match(result.stdout, /Done\./);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.match(String(completions[1]?.body.prompt), /ran/);
    } finally {
      await fake.close();
    }
  });

  it("reads the whole reply by default", async () => {
    const { workspace, home } = await setup("default-off");
    const trailing = "TRAILING PROSE IS SHOWN BY DEFAULT";
    const reply = `Intro.\n${execBlock('text("ran")')}${trailing}\n`;
    const fake = await startFakeClaude([
      { text: reply, textChunkSize: 7 },
      { text: "Done." },
    ]);
    try {
      const result = await runCli(["--no-session", "go"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Intro\./);
      assert.match(result.stdout, /TRAILING PROSE IS SHOWN BY DEFAULT/);
      assert.doesNotMatch(result.stderr, /stops streaming at its first complete exec block/);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.match(String(completions[1]?.body.prompt), /ran/);
    } finally {
      await fake.close();
    }
  });

  it("sub-agents inherit the setting and stop at their own first exec block", async () => {
    const { workspace, home } = await setup("subagent");
    const parentCode = 'const r = await tools.agent.run({ prompt: "sub task" }); text(r.text);';
    const subTrailing = "SUB TRAILING PROSE";
    const subReply = `Sub intro.\n${execBlock('text("sub-one")')}${subTrailing}\n${execBlock('text("sub-two")')}`;
    const fake = await startFakeClaude([
      { text: execBlock(parentCode) },
      { text: subReply, textChunkSize: 6, delayMs: 1 },
      { text: "Sub done." },
      { text: "Parent done." },
    ]);
    try {
      const result = await runCli(["--no-session", "--stop-at-exec", "delegate"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Parent done\./);
      assert.ok(!result.stdout.includes("SUB TRAILING PROSE"));
      const completions = fake.completions();
      assert.equal(completions.length, 4);
      const subFollowUp = String(completions[2]?.body.prompt);
      assert.match(subFollowUp, /sub-one/);
      assert.ok(!subFollowUp.includes("sub-two"), "the sub-agent's second block was skipped");
    } finally {
      await fake.close();
    }
  });
});
