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

function runCli(
  args: string[],
  cwd: string,
  fake: FakeClaude,
  home: string,
  opts: { stdin?: string } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: cleanEnv({ CLAUDE_SESSION_KEY: "sk-ant-sid01-test", CLAUDE_BASE_URL: fake.url, RAPTOR_HOME: home, HOME: home, USERPROFILE: home }),
      stdio: [opts.stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (c: string) => (stdout += c));
    child.stderr!.on("data", (c: string) => (stderr += c));
    if (opts.stdin !== undefined) child.stdin!.end(opts.stdin);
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

describe("ask.user (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-ask-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("asks the user in an interactive session: option selection and default", async () => {
    const workspace = path.join(tmpRoot, "ws");
    const home = path.join(tmpRoot, "home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });

    const code = [
      'const a = await tools.ask.user({ question: "Which database?", options: ["Postgres", "SQLite"] });',
      'const b = await tools.ask.user({ question: "Branch name?", default: "main" });',
      "text(JSON.stringify({ a: a.answer, b: b.answer }));",
    ].join("\n");
    const fake = await startFakeClaude([{ text: execBlock(code) }, { text: "Picked." }]);
    try {
      // REPL reads "ask me", ask.user reads "2" and the empty line (default), then the REPL reads "/exit".
      const result = await runCli(["--interactive", "--no-session"], workspace, fake, home, { stdin: "ask me\n2\n\n/exit\n" });
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      const instructions = completions[0]!.body.prompt as string;
      assert.ok(instructions.includes("namespace ask {"), "ask declarations are in the instructions");
      assert.ok(instructions.includes("function user(args: { question: string"), "ask.user is declared");
      const second = completions[1]!.body.prompt as string;
      assert.ok(second.includes('<exec_result status="ok">'), second);
      assert.ok(second.includes('{"a":"SQLite","b":"main"}'), second);
      assert.match(result.stderr, /ask\.user/);
      assert.match(result.stderr, /Which database\?/);
      assert.match(result.stderr, /1\. Postgres/);
      assert.match(result.stderr, /2\. SQLite/);
      assert.match(result.stderr, /Branch name\?/);
      assert.match(result.stderr, /ask Which database\? · 2 options · answered: SQLite/);
      assert.match(result.stderr, /ask Branch name\? · answered: main/);
    } finally {
      await fake.close();
    }
  });

  it("returns a clear error in non-interactive runs", async () => {
    const workspace = path.join(tmpRoot, "ws2");
    const home = path.join(tmpRoot, "home2");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });

    const code = "const a = await tools.ask.user({ question: \"Which branch?\" });\ntext(a.answer);";
    const fake = await startFakeClaude([{ text: execBlock(code) }, { text: "Used my best judgment." }]);
    try {
      const result = await runCli(["--no-session", "do the task"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      const second = completions[1]!.body.prompt as string;
      assert.ok(second.includes('<exec_result status="error">'), second);
      assert.ok(second.includes("ask.user: cannot ask the user"), second);
      assert.ok(second.includes("non-interactive"), second);
      assert.match(result.stderr, /user question skipped \(running non-interactively\): Which branch\?/);
    } finally {
      await fake.close();
    }
  });
});
