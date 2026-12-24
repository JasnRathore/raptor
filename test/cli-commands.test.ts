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

describe("custom slash commands and @file mentions (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-commands-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function setup(
    name: string,
    setupFiles: { globalCommands?: Record<string, string>; projectCommands?: Record<string, string>; files?: Record<string, string> },
  ) {
    const workspace = path.join(tmpRoot, name, "ws");
    const home = path.join(tmpRoot, name, "home");
    await fsp.mkdir(path.join(workspace, ".raptor", "commands"), { recursive: true });
    await fsp.mkdir(path.join(home, "commands"), { recursive: true });
    for (const [file, content] of Object.entries(setupFiles.files ?? {})) {
      await fsp.mkdir(path.dirname(path.join(workspace, file)), { recursive: true });
      await fsp.writeFile(path.join(workspace, file), content, "utf8");
    }
    for (const [file, content] of Object.entries(setupFiles.globalCommands ?? {})) {
      await fsp.writeFile(path.join(home, "commands", file), content, "utf8");
    }
    for (const [file, content] of Object.entries(setupFiles.projectCommands ?? {})) {
      await fsp.writeFile(path.join(workspace, ".raptor", "commands", file), content, "utf8");
    }
    return { workspace, home };
  }

  it("expands a project command with arguments and lists it in /commands", async () => {
    const { workspace, home } = await setup("expand", {
      projectCommands: {
        "review.md": "---\ndescription: Review a file carefully\nargument-hint: <file> [focus]\n---\nPlease review $1 with focus on $2.\n",
      },
      globalCommands: { "tone.md": "Answer in a friendly tone." },
      files: { "src/app.ts": "export const app = 1;\n" },
    });
    const fake = await startFakeClaude([{ text: "Looks good." }]);
    try {
      const result = await runCli(
        ["--no-session", "--interactive"],
        workspace,
        fake,
        home,
        "/commands\n/review src/app.ts, tests\n/exit\n",
      );
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 1);
      const prompt = completions[0]!.body.prompt as string;
      assert.ok(prompt.includes("Please review src/app.ts, with focus on tests."), prompt);
      assert.match(result.stderr, /Custom commands: \/review \/tone/);
      assert.match(result.stderr, /\/review <file> \[focus\] +Review a file carefully +\[project\]/);
      assert.match(result.stderr, /\/tone +Answer in a friendly tone\. +\[global\]/);
    } finally {
      await fake.close();
    }
  });

  it("attaches @file mentions to an interactive message", async () => {
    const { workspace, home } = await setup("mention", { files: { "src/util.ts": "export function add(a, b) { return a + b; }\n" } });
    const fake = await startFakeClaude([{ text: "Attached ok." }]);
    try {
      const result = await runCli(
        ["--no-session", "--interactive"],
        workspace,
        fake,
        home,
        "summarise @src/util.ts and @missing.ts please\n/exit\n",
      );
      assert.equal(result.code, 0, result.stderr);
      const prompt = fake.completions()[0]!.body.prompt as string;
      assert.ok(prompt.includes('<attached_file path="src/util.ts">\nexport function add(a, b) { return a + b; }\n</attached_file>'), prompt);
      assert.ok(prompt.includes("@missing.ts"), "missing mentions stay as typed");
      assert.match(result.stderr, /Attached src\/util\.ts \(1 line\)/);
    } finally {
      await fake.close();
    }
  });

  it("attaches @file mentions in one-shot prompts and expands a custom command there too", async () => {
    const { workspace, home } = await setup("oneshot", {
      projectCommands: { "explain.md": "Explain $ARGUMENTS in one sentence." },
      files: { "notes.txt": "alpha\nbeta\n" },
    });
    const fake = await startFakeClaude([{ text: "Explained." }]);
    try {
      const result = await runCli(["--no-session", "/explain @notes.txt"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const prompt = fake.completions()[0]!.body.prompt as string;
      assert.ok(prompt.includes("Explain <attached_file path=\"notes.txt\">\nalpha\nbeta\n</attached_file> in one sentence."), prompt);
    } finally {
      await fake.close();
    }
  });

  it("/reload picks up a command file created during the session; built-ins still win", async () => {
    const { workspace, home } = await setup("reload", {
      projectCommands: { "help.md": "This must never shadow /help." },
    });
    const writeCommand = 'await tools.fs.writeFile({ path: ".raptor/commands/later.md", content: "Later command: $ARGUMENTS" }); text("wrote");';
    const fake = await startFakeClaude([{ text: execBlock(writeCommand) }, { text: "Done." }, { text: "Later ran." }]);
    try {
      const result = await runCli(
        ["--no-session", "--interactive", "-y"],
        workspace,
        fake,
        home,
        "first\n/reload\n/later now\n/exit\n",
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /Ignored custom command "\/help".*built-in/);
      assert.match(result.stderr, /Custom commands: 1 loaded from 1 file\./);
      const completions = fake.completions();
      assert.equal(completions.length, 3);
      assert.ok((completions[2]!.body.prompt as string).includes("Later command: now"));
    } finally {
      await fake.close();
    }
  });
});
