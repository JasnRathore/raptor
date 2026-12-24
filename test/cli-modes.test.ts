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

const WRITE_SCRIPT =
  'try { await tools.fs.writeFile({ path: "out.txt", content: "hello" }); text("wrote"); } catch (e) { text("blocked: " + e.message); }';

describe("permission modes, models, thinking and effort (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-modes-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function run(name: string, script: FakeTurn[], args: string[], stdin = "", options: FakeClaudeOptions = {}) {
    const workspace = path.join(tmpRoot, name, "ws");
    const home = path.join(tmpRoot, name, "home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude(script, options);
    try {
      const result = await runCli(args, workspace, fake, home, stdin);
      return { result, fake, workspace, completions: fake.completions() };
    } finally {
      await fake.close();
    }
  }
  const exists = (p: string): Promise<boolean> => fsp.access(p).then(() => true, () => false);

  it("--mode plan blocks writes, tells the model, and the model sees the error", async () => {
    const { result, workspace, completions } = await run("plan", [{ text: execBlock(WRITE_SCRIPT) }, { text: "I would write out.txt." }], ["--no-session", "--mode", "plan", "write a file"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await exists(path.join(workspace, "out.txt")), false);
    assert.match(completions[0]!.body.prompt as string, /# Session settings\n\n- Permission mode: plan\. Read-only/);
    assert.match(completions[1]!.body.prompt as string, /blocked: fs\.writeFile is disabled: permission mode is "plan"/);
  });

  it("the default mode (edit) applies writes without asking and adds no settings section", async () => {
    const { result, workspace, completions } = await run("edit", [{ text: execBlock(WRITE_SCRIPT) }, { text: "done" }], ["--no-session", "write a file"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await fsp.readFile(path.join(workspace, "out.txt"), "utf8"), "hello");
    assert.ok(!(completions[0]!.body.prompt as string).includes("# Session settings"));
  });

  it("--mode ask denies writes when running non-interactively", async () => {
    const { result, workspace, completions } = await run("ask-noninteractive", [{ text: execBlock(WRITE_SCRIPT) }, { text: "ok" }], ["--no-session", "--mode", "ask", "write a file"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await exists(path.join(workspace, "out.txt")), false);
    assert.match(result.stderr, /file change denied \(permission mode ask, running non-interactively\)/);
    assert.match(completions[1]!.body.prompt as string, /blocked: fs\.writeFile was denied by the user/);
  });

  it("--mode ask shows the change and applies it when the answer is y, not when it is n", async () => {
    const yes = await run("ask-yes", [{ text: execBlock(WRITE_SCRIPT) }, { text: "done" }], ["--no-session", "--mode", "ask", "--interactive"], "write a file\ny\n/exit\n");
    assert.equal(yes.result.code, 0, yes.result.stderr);
    assert.match(yes.result.stderr, /fs\.writeFile out\.txt/);
    assert.match(yes.result.stderr, /\+ hello/);
    assert.equal(await fsp.readFile(path.join(yes.workspace, "out.txt"), "utf8"), "hello");

    const no = await run("ask-no", [{ text: execBlock(WRITE_SCRIPT) }, { text: "done" }], ["--no-session", "--mode", "ask", "--interactive"], "write a file\nn\n/exit\n");
    assert.equal(no.result.code, 0, no.result.stderr);
    assert.equal(await exists(path.join(no.workspace, "out.txt")), false);
    assert.match(no.completions[1]!.body.prompt as string, /denied by the user/);
  });

  it("-y starts in auto mode and applies writes", async () => {
    const { result, workspace } = await run("yes", [{ text: execBlock(WRITE_SCRIPT) }, { text: "done" }], ["--no-session", "-y", "write a file"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await exists(path.join(workspace, "out.txt")), true);
    assert.match(result.stderr, /Permission mode: auto\./);
  });

  it("/mode switches modes at runtime and queues a notice for Claude", async () => {
    const { result, workspace, completions } = await run(
      "mode-command",
      [{ text: execBlock(WRITE_SCRIPT) }, { text: "I cannot write in plan mode." }, { text: "Fine." }],
      ["--no-session", "--interactive"],
      "/mode\n/mode bogus\n/mode plan\n/mode plan\nwrite a file\n/mode edit\nagain\n/exit\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Permission mode: edit\. File edits are applied directly/);
    assert.match(result.stderr, /Unknown mode "bogus"/);
    assert.match(result.stderr, /Permission mode: plan\. Read-only/);
    assert.match(result.stderr, /Already in plan mode\./);
    assert.equal(await exists(path.join(workspace, "out.txt")), false);
    assert.match(completions[0]!.body.prompt as string, /- Permission mode: plan\./, "a new conversation gets the mode in its instructions");
    assert.ok(!(completions[0]!.body.prompt as string).includes("Permission mode changed"));
    assert.match(completions[2]!.body.prompt as string, /^\[raptor\] Permission mode changed to edit\./);
  });

  it("rejects an unknown --mode or --effort before making any request", async () => {
    const badMode = await run("bad-mode", [{ text: "never" }], ["--no-session", "--mode", "bogus", "x"]);
    assert.equal(badMode.result.code, 1);
    assert.match(badMode.result.stderr, /Unknown --mode "bogus"\. Use one of: plan, ask, edit, auto\./);
    assert.equal(badMode.completions.length, 0);
    const badEffort = await run("bad-effort", [{ text: "never" }], ["--no-session", "--effort", "extreme", "x"]);
    assert.equal(badEffort.result.code, 1);
    assert.match(badEffort.result.stderr, /Unknown --effort "extreme"/);
  });

  it("/thinking on adds paprika_mode to later requests and /thinking off removes it", async () => {
    const { result, completions } = await run(
      "thinking",
      [{ text: "one" }, { text: "two" }],
      ["--no-session", "--interactive"],
      "/thinking on\nfirst\n/thinking off\nsecond\n/thinking maybe\n/exit\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Extended thinking is on for new messages/);
    assert.match(result.stderr, /Extended thinking is off\./);
    assert.match(result.stderr, /Usage: \/thinking \[on\|off\]/);
    assert.equal(completions[0]!.body.paprika_mode, "extended");
    assert.equal(completions[1]!.body.paprika_mode, undefined);
  });

  it("--thinking turns it on from the start", async () => {
    const { completions } = await run("thinking-flag", [{ text: "ok" }], ["--no-session", "--thinking", "hello"]);
    assert.equal(completions[0]!.body.paprika_mode, "extended");
  });

  it("--effort and /effort put guidance in the instructions or the next message", async () => {
    const flag = await run("effort-flag", [{ text: "ok" }], ["--no-session", "--effort", "high", "hello"]);
    assert.match(flag.completions[0]!.body.prompt as string, /- Effort: high\. Work thoroughly/);

    const cmd = await run("effort-cmd", [{ text: "ok" }, { text: "ok2" }, { text: "ok3" }], ["--no-session", "--interactive"], "/effort\n/effort low\nfirst\n/effort high\nsecond\nthird\n/exit\n");
    assert.equal(cmd.result.code, 0, cmd.result.stderr);
    assert.match(cmd.result.stderr, /Effort: medium\./);
    assert.match(cmd.result.stderr, /effort: medium -> low/);
    assert.match(cmd.completions[0]!.body.prompt as string, /- Effort: low\. Work quickly/);
    assert.match(cmd.completions[1]!.body.prompt as string, /^\[raptor\] Effort changed to high\./);
    assert.ok(!(cmd.completions[2]!.body.prompt as string).includes("Effort changed"));
  });

  it("/models lists the plan's models and switches by number, id or name", async () => {
    const models = [
      { model: "claude-sonnet-5-5", name: "Sonnet 5.5" },
      { model: "claude-haiku-5-5", name: "Haiku 5.5" },
    ];
    const { result, completions } = await run(
      "models",
      [{ text: "a" }, { text: "b" }, { text: "c" }],
      ["--no-session", "--interactive"],
      "/models\n/models 2\nfirst\n/models sonnet 5.5\nsecond\n/models nope\n/models 9\n/models Haiku 5.5\nthird\n/exit\n",
      { models },
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, / 1\. claude-sonnet-5-5 {2}Sonnet 5\.5 {2}\(current\)/);
    assert.match(result.stderr, / 2\. claude-haiku-5-5 {2}Haiku 5\.5/);
    assert.match(result.stderr, /Model set to claude-haiku-5-5\./);
    assert.match(result.stderr, /No model matches "nope"/);
    assert.match(result.stderr, /No model matches "9"/);
    assert.equal(completions[0]!.body.model, "claude-haiku-5-5");
    assert.equal(completions[1]!.body.model, "claude-sonnet-5-5");
    assert.equal(completions[2]!.body.model, "claude-haiku-5-5");
  });

  it("a conversation started after /new gets the mode in force then, not the startup mode", async () => {
    const { result, completions } = await run(
      "new-mode",
      [{ text: "a" }, { text: "b" }],
      ["--no-session", "--interactive"],
      "first\n/mode plan\n/new\nsecond\n/exit\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!(completions[0]!.body.prompt as string).includes("Permission mode"), "the first conversation started in edit mode");
    assert.match(completions[1]!.body.prompt as string, /- Permission mode: plan\./);
    assert.ok(!(completions[1]!.body.prompt as string).includes("Permission mode changed"));
  });

  it("resuming in a different mode tells Claude once; resuming in the same mode adds no notice", async () => {
    const workspace = path.join(tmpRoot, "resume-mode", "ws");
    const home = path.join(tmpRoot, "resume-mode", "home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([{ text: "a" }, { text: "b" }, { text: "c" }, { text: "d" }]);
    try {
      const one = await runCli(["--mode", "plan", "first"], workspace, fake, home);
      assert.equal(one.code, 0, one.stderr);
      const same = await runCli(["--continue", "--mode", "plan", "second"], workspace, fake, home);
      assert.equal(same.code, 0, same.stderr);
      const diff = await runCli(["--continue", "--mode", "auto", "third"], workspace, fake, home);
      assert.equal(diff.code, 0, diff.stderr);
      const again = await runCli(["--continue", "--mode", "auto", "fourth"], workspace, fake, home);
      assert.equal(again.code, 0, again.stderr);
      const prompts = fake.completions().map((c) => c.body.prompt as string);
      assert.equal(prompts[1], "second", "same mode: no notice");
      assert.match(prompts[2]!, /^\[raptor\] Permission mode changed to auto\./);
      assert.equal(prompts[3], "fourth", "the notice was delivered once and is remembered");
    } finally {
      await fake.close();
    }
  });
});
