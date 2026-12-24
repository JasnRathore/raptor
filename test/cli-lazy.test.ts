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

describe("lazy tool declarations (--lazy-tools)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-lazy-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("sends a compact tool index and lets exec fetch full declarations with tools.describe", async () => {
    const workspace = path.join(tmpRoot, "ws");
    const home = path.join(tmpRoot, "home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    await fsp.writeFile(path.join(workspace, "note.txt"), "hello\n", "utf8");

    const code = [
      'const docs = tools.describe("fs");',
      "const l = await tools.fs.listDir();",
      'text(JSON.stringify({ hasListDir: docs.includes("function listDir"), hasRead: docs.includes("function readFile"), names: l.entries.map((e) => e.name) }));',
    ].join("\n");
    const fake = await startFakeClaude([{ text: execBlock(code) }, { text: "Lazy works." }]);
    try {
      const result = await runCli(["--no-session", "--lazy-tools", "use lazy tools"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      const instructions = completions[0]!.body.prompt as string;
      assert.ok(instructions.includes("Lazy tool declarations"));
      assert.ok(instructions.includes('tools.describe("<namespace>")'));
      assert.ok(instructions.includes("function describe(name: string): string;"));
      assert.ok(instructions.includes("// fs: readFile, writeFile, editFile, listDir, glob, grep"));
      assert.ok(instructions.includes("// git: status, diff, log"));
      assert.ok(!instructions.includes("namespace fs {"), "full declarations are not in the first message");
      assert.ok(!instructions.includes("function listDir(args?:"), "full signatures are not in the first message");
      const second = completions[1]!.body.prompt as string;
      assert.ok(second.includes('<exec_result status="ok">'), second);
      assert.ok(second.includes('{"hasListDir":true,"hasRead":true,"names":["note.txt"]}'), second);
      assert.match(result.stdout, /Lazy works\./);
    } finally {
      await fake.close();
    }
  });

  it("uses lazy declarations for sub-agents too, with the agent namespace left out", async () => {
    const workspace = path.join(tmpRoot, "ws-sub");
    const home = path.join(tmpRoot, "home-sub");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });

    const parentCode = [
      'const docs = tools.describe("agent");',
      'const r = await tools.agent.run({ prompt: "Sub task" });',
      "text(JSON.stringify({ parentHasAgent: docs.includes(\"function run(args: { prompt: string\"), report: r.text }));",
    ].join("\n");
    const fake = await startFakeClaude([
      { text: execBlock(parentCode) },
      { text: "Sub ok." },
      { text: "Parent done." },
    ]);
    try {
      const result = await runCli(["--no-session", "--lazy-tools", "delegate"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 3);
      const sub = completions[1]!.body.prompt as string;
      assert.ok(sub.includes("Lazy tool declarations"));
      assert.ok(sub.includes("// fs: readFile"));
      assert.ok(!sub.includes("// agent:"), "the sub-agent index omits the agent namespace");
      assert.ok(!sub.includes("namespace fs {"));
      const parentSecond = completions[2]!.body.prompt as string;
      assert.ok(parentSecond.includes('{"parentHasAgent":true,"report":"Sub ok."}'), parentSecond);
      assert.match(result.stdout, /Parent done\./);
    } finally {
      await fake.close();
    }
  });
});
