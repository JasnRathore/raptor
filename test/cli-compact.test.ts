import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { startFakeClaude, type FakeClaude, type FakeClaudeOptions, type FakeTurn } from "./fake-claude.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "dist", "cli.js");
const ROOT_UUID = "00000000-0000-4000-8000-000000000000";
const SMALL_WINDOW: FakeClaudeOptions = { models: [{ model: "claude-sonnet-5-5", name: "Sonnet 5.5", hard_limit: 2000 }] };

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

function runCli(args: string[], cwd: string, fake: FakeClaude, home: string, stdin = ""): Promise<RunResult> {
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
    child.stdin.end(stdin);
  });
}

const createRequests = (fake: FakeClaude) =>
  fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));

describe("compaction (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-compact-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function run(name: string, script: FakeTurn[], args: string[], stdin: string, options: FakeClaudeOptions = {}) {
    const workspace = path.join(tmpRoot, name, "ws");
    const home = path.join(tmpRoot, name, "home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude(script, options);
    try {
      const result = await runCli(args, workspace, fake, home, stdin);
      return { result, fake, completions: fake.completions() };
    } finally {
      await fake.close();
    }
  }

  it("compacts automatically when the estimated context passes the threshold", async () => {
    const { result, fake, completions } = await run(
      "auto",
      [{ text: "First answer." }, { text: "SUMMARY: parser rewrite in progress." }, { text: "Second answer." }],
      ["--no-session", "--interactive"],
      "first task\nsecond task\n/exit\n",
      SMALL_WINDOW,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /The conversation is about \d+% full; compacting it before your message\./);
    assert.match(result.stderr, /Compacted the conversation/);
    assert.equal(completions.length, 3);
    assert.match(completions[1]!.body.prompt as string, /handoff summary/);
    assert.notEqual(completions[1]!.body.parent_message_uuid, ROOT_UUID, "the summary request continues the old thread");
    assert.equal(createRequests(fake).length, 2, "the next message starts a new conversation");
    const third = completions[2]!.body.prompt as string;
    assert.match(third, /<raptor_instructions>/);
    assert.match(third, /<previous_conversation_summary>[\s\S]*SUMMARY: parser rewrite in progress\.[\s\S]*<\/previous_conversation_summary>/);
    assert.match(third, /second task/);
    assert.equal(completions[2]!.body.parent_message_uuid, ROOT_UUID);
  });

  it("--compact-at 0 turns auto-compaction off", async () => {
    const { result, fake, completions } = await run(
      "off",
      [{ text: "a" }, { text: "b" }],
      ["--no-session", "--interactive", "--compact-at", "0"],
      "first\nsecond\n/exit\n",
      SMALL_WINDOW,
    );
    assert.equal(result.code, 0, result.stderr);
    assert.equal(completions.length, 2);
    assert.equal(createRequests(fake).length, 1);
    assert.ok(!result.stderr.includes("Compacted"));
    assert.equal(result.stdout, "a\nb\n");
  });

  it("/compact summarises on demand and the next message carries the summary", async () => {
    const { result, fake, completions } = await run(
      "manual",
      [{ text: "a" }, { text: "SUMMARY: done so far." }, { text: "b" }],
      ["--no-session", "--interactive"],
      "first task\n/compact\nsecond task\n/exit\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Compacted the conversation \(it was about \d+% full\)/);
    assert.equal(createRequests(fake).length, 2);
    assert.match(completions[2]!.body.prompt as string, /SUMMARY: done so far\./);
  });

  it("falls back to a local summary when the summary request fails", async () => {
    const { result, completions } = await run(
      "fallback",
      [{ text: "a" }, { httpError: { status: 500 } }, { text: "b" }],
      ["--no-session", "--interactive"],
      "first task\n/compact\nsecond task\n/exit\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Could not get a summary from Claude/);
    assert.match(result.stderr, /Compacted the conversation/);
    assert.match(completions[2]!.body.prompt as string, /- User: first task/);
  });

  it("/compact with no conversation says so and does nothing", async () => {
    const { result, completions } = await run("nothing", [], ["--no-session", "--interactive"], "/compact\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Nothing to compact yet/);
    assert.equal(completions.length, 0);
  });

  it("/context reports the estimate and the threshold", async () => {
    const { result } = await run("context", [{ text: "a" }], ["--no-session", "--interactive"], "first\n/context\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Context: about [\d.]+k? of 200k tokens \(\d+%\), estimated from message sizes/);
    assert.match(result.stderr, /Auto-compacts at 70%\./);
  });

  it("rejects an out-of-range --compact-at", async () => {
    const { result, completions } = await run("bad", [{ text: "never" }], ["--no-session", "--compact-at", "99", "x"], "");
    assert.equal(result.code, 1);
    assert.match(result.stderr, /--compact-at must be a number from 0 to 95/);
    assert.equal(completions.length, 0);
  });
});
