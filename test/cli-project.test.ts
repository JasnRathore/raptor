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

describe("project instructions (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-project-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function setup(name: string) {
    const workspace = path.join(tmpRoot, name, "ws");
    const home = path.join(tmpRoot, name, "home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    return { workspace, home };
  }

  async function run(name: string, script: FakeTurn[], args: string[], stdin = "", before?: (d: { workspace: string; home: string }) => Promise<void>) {
    const dirs = await setup(name);
    if (before) await before(dirs);
    const fake = await startFakeClaude(script);
    try {
      const result = await runCli(args, dirs.workspace, fake, dirs.home, stdin);
      return { result, fake, ...dirs, completions: fake.completions() };
    } finally {
      await fake.close();
    }
  }

  it("puts AGENTS.md in the instructions of the first message and shows it in the banner", async () => {
    const { result, completions } = await run("agents", [{ text: "ok" }], ["--no-session", "hello"], "", async (d) => {
      await fsp.writeFile(path.join(d.workspace, "AGENTS.md"), "Use spaces, not tabs.\n", "utf8");
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(completions[0]!.body.prompt as string, /# Project instructions/);
    assert.match(completions[0]!.body.prompt as string, /<project_instructions>\nFrom AGENTS\.md:\nUse spaces, not tabs\.\n<\/project_instructions>/);
    assert.match(result.stderr, /Project instructions: AGENTS\.md \(/);
  });

  it("falls back to CLAUDE.md and combines it with the global file", async () => {
    const { result, completions } = await run("claude-global", [{ text: "ok" }], ["--no-session", "hello"], "", async (d) => {
      await fsp.writeFile(path.join(d.workspace, "CLAUDE.md"), "Project rule.", "utf8");
      await fsp.writeFile(path.join(d.home, "AGENTS.md"), "Global rule.", "utf8");
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(completions[0]!.body.prompt as string, /From your global AGENTS\.md:\nGlobal rule\.\n\nFrom CLAUDE\.md:\nProject rule\./);
  });

  it("adds nothing when there are no project instructions", async () => {
    const { result, completions } = await run("none", [{ text: "ok" }], ["--no-session", "hello"]);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!(completions[0]!.body.prompt as string).includes("Project instructions"));
    assert.ok(!result.stderr.includes("Project instructions:"));
  });

  it("/reload tells Claude about an edit once, and an edit without /reload is not picked up", async () => {
    const script: FakeTurn[] = [
      { text: execBlock('await tools.fs.writeFile({ path: "AGENTS.md", content: "Use tabs.\\n" }); text("edited");') },
      { text: "Edited it." },
      { text: "Got it." },
      { text: "Still fine." },
    ];
    const { result, completions } = await run("reload", script, ["--no-session", "--interactive"], "first\n/reload\n/reload\nsecond\nthird\n/exit\n", async (d) => {
      await fsp.writeFile(path.join(d.workspace, "AGENTS.md"), "Use spaces.\n", "utf8");
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(completions[0]!.body.prompt as string, /Use spaces\./);
    assert.ok(!(completions[1]!.body.prompt as string).includes("project instructions were updated"), "no notice without /reload");
    assert.match(result.stderr, /Reloaded project instructions: AGENTS\.md/);
    assert.match(result.stderr, /Project instructions are unchanged/);
    assert.match(completions[2]!.body.prompt as string, /^\[raptor\] The project instructions were updated[\s\S]*Use tabs\.[\s\S]*<\/project_instructions>\n\nsecond$/);
    assert.equal(completions[3]!.body.prompt, "third", "the notice is sent once");
  });

  it("/reload says so when there are none", async () => {
    const { result } = await run("reload-none", [], ["--no-session", "--interactive"], "/reload\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /No project instructions found/);
  });

  it("resuming sends a notice only if the file changed since the conversation last saw it", async () => {
    const dirs = await setup("resume");
    const file = path.join(dirs.workspace, "AGENTS.md");
    await fsp.writeFile(file, "v1", "utf8");
    const fake = await startFakeClaude([{ text: "a" }, { text: "b" }, { text: "c" }, { text: "d" }]);
    try {
      const one = await runCli(["first"], dirs.workspace, fake, dirs.home);
      assert.equal(one.code, 0, one.stderr);
      const same = await runCli(["--continue", "second"], dirs.workspace, fake, dirs.home);
      assert.equal(same.code, 0, same.stderr);
      await fsp.writeFile(file, "v2", "utf8");
      const changed = await runCli(["--continue", "third"], dirs.workspace, fake, dirs.home);
      assert.equal(changed.code, 0, changed.stderr);
      const again = await runCli(["--continue", "fourth"], dirs.workspace, fake, dirs.home);
      assert.equal(again.code, 0, again.stderr);
      const prompts = fake.completions().map((c) => c.body.prompt as string);
      assert.equal(prompts[1], "second", "unchanged: no notice");
      assert.match(prompts[2]!, /^\[raptor\] The project instructions were updated[\s\S]*v2[\s\S]*\n\nthird$/);
      assert.equal(prompts[3], "fourth", "delivered once and remembered");
    } finally {
      await fake.close();
    }
  });
});
