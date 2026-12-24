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
const ROOT_UUID = "00000000-0000-4000-8000-000000000000";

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

async function sessionFiles(home: string): Promise<string[]> {
  try {
    return (await fsp.readdir(path.join(home, "sessions"))).filter((n) => n.endsWith(".jsonl")).sort();
  } catch {
    return [];
  }
}

describe("CLI sessions (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-sessions-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function setup(name: string) {
    const workspace = path.join(tmpRoot, name, "ws");
    const home = path.join(tmpRoot, name, "home");
    await fsp.mkdir(workspace, { recursive: true });
    return { workspace, home };
  }

  it("writes a transcript and prints the resume hint", async () => {
    const { workspace, home } = await setup("write");
    const fake = await startFakeClaude([{ text: "Done one." }]);
    try {
      const r = await runCli([ "first task" ], workspace, fake, home);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, "Done one.\n");
      assert.equal(createRequests(fake)[0]!.body.name, "first task");
      const files = await sessionFiles(home);
      assert.equal(files.length, 1);
      const id = (files[0] as string).replace(/\.jsonl$/, "");
      assert.match(r.stderr, new RegExp("Session " + id + " saved\\. Resume it with: raptor --resume " + id));

      const lines = (await fsp.readFile(path.join(home, "sessions", files[0] as string), "utf8"))
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(lines[0]?.["type"], "session");
      assert.equal(path.resolve(lines[0]?.["workspace"] as string).toLowerCase(), path.resolve(workspace).toLowerCase());
      const types = lines.map((l) => l["type"]);
      assert.ok(types.includes("user") && types.includes("conversation") && types.includes("exchange") && types.includes("state"));
      const state = lines.filter((l) => l["type"] === "state").pop();
      assert.equal(typeof state?.["conversationId"], "string");
      assert.ok((state?.["conversationId"] as string).length > 0);
      assert.ok(!JSON.stringify(lines).includes("sk-ant-sid01"), "the session key is never written to the transcript");
    } finally {
      await fake.close();
    }
  });

  it("--no-session writes nothing", async () => {
    const { workspace, home } = await setup("nosession");
    const fake = await startFakeClaude([{ text: "ok" }]);
    try {
      const r = await runCli(["--no-session", "task"], workspace, fake, home);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(await sessionFiles(home), []);
      assert.ok(!/Resume it with/.test(r.stderr));
    } finally {
      await fake.close();
    }
  });

  it("flattens and clips the first message to name the claude.ai conversation", async () => {
    const { workspace, home } = await setup("title");
    const fake = await startFakeClaude([{ text: "ok" }]);
    try {
      const message = "Fix the\n  parser " + "x".repeat(100);
      const r = await runCli([message], workspace, fake, home);
      assert.equal(r.code, 0, r.stderr);
      const name = createRequests(fake)[0]!.body.name as string;
      assert.ok(name.startsWith("Fix the parser xxx"), name);
      assert.equal(name.length, 80);
      assert.ok(name.endsWith("\u2026"));
      assert.ok(!name.includes("\n"));
    } finally {
      await fake.close();
    }
  });

  it("--continue reattaches to the same claude.ai conversation and thread", async () => {
    const { workspace, home } = await setup("reattach");
    const fake = await startFakeClaude([{ text: "First answer." }, { text: "Second answer." }]);
    try {
      const one = await runCli(["first task"], workspace, fake, home);
      assert.equal(one.code, 0, one.stderr);
      const two = await runCli(["--continue", "second task"], workspace, fake, home);
      assert.equal(two.code, 0, two.stderr);
      assert.equal(two.stdout, "Second answer.\n");
      assert.match(two.stderr, /Session resumed\./);

      assert.equal(createRequests(fake).length, 1, "no second conversation was created");
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.equal(completions[1]!.body.prompt, "second task", "plain message: instructions are not injected again");
      const parent = completions[1]!.body.parent_message_uuid as string;
      assert.ok(parent.length > 0 && parent !== ROOT_UUID, "the reply threads onto the earlier assistant message");
      assert.equal(await sessionFiles(home).then((f) => f.length), 1, "the resumed run appends to the same file");
    } finally {
      await fake.close();
    }
  });

  it("falls back to a summary in a new conversation when claude.ai no longer has the old one", async () => {
    const { workspace, home } = await setup("fallback");
    const first = await startFakeClaude([{ text: "Remember the plan." }]);
    try {
      const one = await runCli(["plan the parser rewrite"], workspace, first, home);
      assert.equal(one.code, 0, one.stderr);
    } finally {
      await first.close();
    }
    const second = await startFakeClaude([{ text: "Carrying on." }]);
    try {
      const two = await runCli(["--continue", "go on"], workspace, second, home);
      assert.equal(two.code, 0, two.stderr);
      assert.equal(two.stdout, "Carrying on.\n");
      assert.match(two.stderr, /Could not reattach to the claude\.ai conversation/);
      assert.equal(createRequests(second).length, 1, "a new conversation was created");
      assert.equal(createRequests(second)[0]!.body.name, "plan the parser rewrite", "the new chat keeps the session title");
      const prompt = second.completions()[0]!.body.prompt as string;
      assert.match(prompt, /<raptor_instructions>/, "a new conversation gets the instructions again");
      assert.match(prompt, /<previous_conversation_summary>/);
      assert.match(prompt, /plan the parser rewrite/);
      assert.match(prompt, /Remember the plan\./);
      assert.match(prompt, /go on/);
    } finally {
      await second.close();
    }
  });

  it("/sessions lists the earlier session and /resume <n> continues it", async () => {
    const { workspace, home } = await setup("interactive");
    const fake = await startFakeClaude([{ text: "Alpha done." }, { text: "Alpha continued." }]);
    try {
      const one = await runCli(["alpha task"], workspace, fake, home);
      assert.equal(one.code, 0, one.stderr);
      const two = await runCli(["--interactive"], workspace, fake, home, "/sessions\n/resume 1\nmore please\n/exit\n");
      assert.equal(two.code, 0, two.stderr + two.stdout);
      assert.match(two.stderr, / 1\. \d{8}-\d{6}-[0-9a-f]{4}  .*1 exchange  alpha task/);
      assert.match(two.stderr, /Session resumed\./);
      // The earlier messages are shown again, on stderr only.
      assert.match(two.stderr, /› alpha task/);
      assert.match(two.stderr, /Alpha done\./);
      assert.equal(two.stdout, "Alpha continued.\n");
      assert.equal(createRequests(fake).length, 1);
      assert.equal(fake.completions()[1]!.body.prompt, "more please");
    } finally {
      await fake.close();
    }
  });

  it("!command output goes with the next message; !!command stays private", async () => {
    const { workspace, home } = await setup("bang");
    const fake = await startFakeClaude([{ text: "Seen." }]);
    try {
      const input = "!echo shared-marker\n!!echo private-marker\nwhat did it print?\n/exit\n";
      const r = await runCli(["--interactive"], workspace, fake, home, input);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stderr, /private-marker/);
      assert.equal(fake.completions().length, 1);
      const prompt = String(fake.completions()[0]!.body.prompt);
      assert.match(prompt, /<user_shell_command>[\s\S]*echo shared-marker[\s\S]*what did it print\?/);
      assert.ok(!prompt.includes("private-marker"));
    } finally {
      await fake.close();
    }
  });

  it("--resume with an unknown id fails with a clear message and makes no request", async () => {
    const { workspace, home } = await setup("unknown");
    const fake = await startFakeClaude([{ text: "never" }]);
    try {
      const r = await runCli(["--resume", "nope", "task"], workspace, fake, home);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /No session matches "nope"/);
      assert.equal(fake.completions().length, 0);
    } finally {
      await fake.close();
    }
  });

  it("--continue with no earlier session starts a new one with a warning", async () => {
    const { workspace, home } = await setup("none");
    const fake = await startFakeClaude([{ text: "Fresh start." }]);
    try {
      const r = await runCli(["--continue", "hello"], workspace, fake, home);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stdout, "Fresh start.\n");
      assert.match(r.stderr, /There are no earlier sessions for this workspace\. Starting a new session\./);
    } finally {
      await fake.close();
    }
  });

  it("--no-session together with --resume is rejected", async () => {
    const { workspace, home } = await setup("conflict");
    const fake = await startFakeClaude([]);
    try {
      const r = await runCli(["--no-session", "--continue", "x"], workspace, fake, home);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /need session recording/);
    } finally {
      await fake.close();
    }
  });
});
