import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { startFakeClaude, type FakeClaude, type FakeTurn } from "./fake-claude.js";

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

function conversationId(url: string): string | null {
  const m = /\/chat_conversations\/([^/]+)(?:\/completion)?$/.exec(url);
  return m !== null && m[1] !== undefined ? decodeURIComponent(m[1]) : null;
}

function timeline(fake: FakeClaude): string[] {
  const out: string[] = [];
  for (const r of fake.requests) {
    if (r.method === "POST" && r.url.endsWith("/chat_conversations")) {
      out.push("create");
    } else if (r.method === "POST" && r.url.endsWith("/completion")) {
      out.push("complete:" + (conversationId(r.url) ?? "?"));
    } else if (r.method === "DELETE") {
      out.push("delete:" + (conversationId(r.url) ?? "?"));
    }
  }
  return out;
}

describe("--delete-conversations (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-delete-"));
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

  it("deletes the active conversation on exit in one-shot runs, and not without the flag", async () => {
    const on = await setup("oneshot-on");
    const fakeOn = await startFakeClaude([{ text: "Done." }]);
    try {
      const result = await runCli(["--no-session", "--delete-conversations", "hello"], on.workspace, fakeOn, on.home);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /Conversations created by this run will be deleted from claude\.ai when finished/);
      assert.match(result.stderr, /Deleted the current claude\.ai conversation\./);
      const completions = fakeOn.completions();
      assert.equal(completions.length, 1);
      const active = conversationId(completions[0]!.url);
      assert.ok(active !== null);
      const deletes = fakeOn.requests.filter((r) => r.method === "DELETE");
      assert.equal(deletes.length, 1);
      assert.equal(conversationId(deletes[0]!.url), active);
    } finally {
      await fakeOn.close();
    }

    const off = await setup("oneshot-off");
    const fakeOff = await startFakeClaude([{ text: "Done." }]);
    try {
      const result = await runCli(["--no-session", "hello"], off.workspace, fakeOff, off.home);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(fakeOff.requests.filter((r) => r.method === "DELETE").length, 0);
      assert.doesNotMatch(result.stderr, /Deleted the .*claude\.ai conversation/);
    } finally {
      await fakeOff.close();
    }
  });

  it("deletes the replaced conversation on /new and the active one on /exit", async () => {
    const { workspace, home } = await setup("new");
    const fake = await startFakeClaude([{ text: "First answer." }, { text: "Second answer." }]);
    try {
      const result = await runCli(
        ["--no-session", "--interactive", "--delete-conversations"],
        workspace,
        fake,
        home,
        "hello\n/new\nagain\n/exit\n",
      );
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      const first = conversationId(completions[0]!.url);
      const second = conversationId(completions[1]!.url);
      assert.ok(first !== null && second !== null && first !== second, "the second message starts a new conversation");
      assert.deepEqual(timeline(fake), [
        "create",
        `complete:${first}`,
        `delete:${first}`,
        "create",
        `complete:${second}`,
        `delete:${second}`,
      ]);
      assert.match(result.stderr, /Deleted the replaced claude\.ai conversation\./);
      assert.match(result.stderr, /Deleted the current claude\.ai conversation\./);
    } finally {
      await fake.close();
    }
  });

  it("deletes the old conversation when /compact starts a fresh one", async () => {
    const { workspace, home } = await setup("compact");
    const fake = await startFakeClaude([
      { text: "First answer." },
      { text: "SUMMARY: carried forward." },
      { text: "Second answer." },
    ]);
    try {
      const result = await runCli(
        ["--no-session", "--interactive", "--delete-conversations"],
        workspace,
        fake,
        home,
        "first\n/compact\nsecond\n/exit\n",
      );
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 3);
      const first = conversationId(completions[0]!.url);
      const second = conversationId(completions[2]!.url);
      assert.equal(conversationId(completions[1]!.url), first, "the summary request uses the old conversation");
      assert.ok(first !== null && second !== null && first !== second);
      assert.deepEqual(timeline(fake), [
        "create",
        `complete:${first}`,
        `complete:${first}`,
        `delete:${first}`,
        "create",
        `complete:${second}`,
        `delete:${second}`,
      ]);
      assert.match(result.stderr, /Deleted the compacted claude\.ai conversation\./);
      assert.match(result.stderr, /Deleted the current claude\.ai conversation\./);
    } finally {
      await fake.close();
    }
  });

  it("deletes sub-agent conversations after they finish, then the parent's on exit", async () => {
    const { workspace, home } = await setup("subagent");
    const parentCode = 'const r = await tools.agent.run({ prompt: "Sub task" }); text(r.text);';
    const fake = await startFakeClaude([
      { text: execBlock(parentCode) },
      { text: "Sub report." },
      { text: "Parent done." },
    ]);
    try {
      const result = await runCli(["--no-session", "--delete-conversations", "delegate"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 3);
      const parent = conversationId(completions[0]!.url);
      const sub = conversationId(completions[1]!.url);
      assert.equal(conversationId(completions[2]!.url), parent, "the parent continues its own conversation");
      assert.ok(parent !== null && sub !== null && parent !== sub);
      assert.deepEqual(timeline(fake), [
        "create",
        `complete:${parent}`,
        "create",
        `complete:${sub}`,
        `delete:${sub}`,
        `complete:${parent}`,
        `delete:${parent}`,
      ]);
      assert.match(result.stderr, /Deleted the sub-agent claude\.ai conversation\./);
      assert.match(result.stderr, /Deleted the current claude\.ai conversation\./);
    } finally {
      await fake.close();
    }
  });

  it("never deletes a conversation resumed from an earlier session", async () => {
    const { workspace, home } = await setup("resume");
    const fake = await startFakeClaude([{ text: "First answer." }, { text: "Second answer." }]);
    try {
      const first = await runCli(["first task"], workspace, fake, home);
      assert.equal(first.code, 0, first.stderr);
      const idMatch = /Session (\S+) saved\. Resume it with: raptor --resume \1/.exec(first.stderr);
      assert.ok(idMatch !== null, first.stderr);
      const sessionId = idMatch[1]!;
      assert.equal(fake.requests.filter((r) => r.method === "DELETE").length, 0);

      const second = await runCli(["--resume", sessionId, "--delete-conversations", "second task"], workspace, fake, home);
      assert.equal(second.code, 0, second.stderr);
      assert.equal(fake.completions().length, 2);
      assert.equal(conversationId(fake.completions()[1]!.url), conversationId(fake.completions()[0]!.url), "resumed the same chat");
      assert.equal(fake.requests.filter((r) => r.method === "DELETE").length, 0, "a resumed chat is not deleted");
    } finally {
      await fake.close();
    }
  });
});
