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

describe("/undo and /redo (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-undo-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function run(name: string, files: Record<string, string>, script: FakeTurn[], stdin: string) {
    const workspace = path.join(tmpRoot, name, "ws");
    const home = path.join(tmpRoot, name, "home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    for (const [file, content] of Object.entries(files)) await fsp.writeFile(path.join(workspace, file), content, "utf8");
    const fake = await startFakeClaude(script);
    try {
      const result = await runCli(["--no-session", "--interactive"], workspace, fake, home, stdin);
      return { result, workspace };
    } finally {
      await fake.close();
    }
  }
  const exists = (p: string): Promise<boolean> => fsp.access(p).then(() => true, () => false);

  it("/undo restores the workspace to before the last turn and /redo re-applies it", async () => {
    const change =
      'await tools.fs.writeFile({ path: "a.txt", content: "one changed" });\n' +
      'await tools.fs.writeFile({ path: "added.txt", content: "new file" });\n' +
      'text("changed");';
    const { result, workspace } = await run(
      "basic",
      { "a.txt": "one", "untouched.txt": "stay" },
      [{ text: execBlock(change) }, { text: "Done." }],
      "/undo\nwrite it\n/undo\n/redo\n/undo\n/undo now\n/redo\n/exit\n",
    );
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Undid the last change \(1 file restored, 1 file removed\)\. Undo steps left: 0 · redo steps: 1\./);
    assert.match(result.stderr, /Redid the last undone change \(2 files restored\)\. Undo steps left: 1 · redo steps: 0\./);
    assert.match(result.stderr, /Undid the last change \(1 file restored, 1 file removed\)\. Undo steps left: 0 · redo steps: 1\./);
    assert.match(result.stderr, /Usage: \/undo/);
    // Final state: the last /redo re-applied the turn's changes.
    assert.equal(await fsp.readFile(path.join(workspace, "a.txt"), "utf8"), "one changed");
    assert.equal(await fsp.readFile(path.join(workspace, "added.txt"), "utf8"), "new file");
    assert.equal(await fsp.readFile(path.join(workspace, "untouched.txt"), "utf8"), "stay");
  });

  it("/undo before any snapshot says there is nothing to undo, and /redo says there is nothing to redo", async () => {
    const { result } = await run("empty", { "a.txt": "one" }, [], "/undo\n/redo\n/undo extra\n/redo extra\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Nothing to undo\./);
    assert.match(result.stderr, /Nothing to redo\./);
    assert.match(result.stderr, /Usage: \/undo/);
    assert.match(result.stderr, /Usage: \/redo/);
  });

  it("snapshots survive across runs in the same workspace", async () => {
    const workspace = path.join(tmpRoot, "across", "ws");
    const home = path.join(tmpRoot, "across", "home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    await fsp.writeFile(path.join(workspace, "a.txt"), "zero", "utf8");

    const first = await startFakeClaude([
      { text: execBlock('await tools.fs.writeFile({ path: "a.txt", content: "one" }); text("ok");') },
      { text: "Done." },
    ]);
    try {
      const r1 = await runCli(["--no-session", "--interactive"], workspace, first, home, "change it\n/exit\n");
      assert.equal(r1.code, 0, r1.stderr);
    } finally {
      await first.close();
    }
    assert.equal(await fsp.readFile(path.join(workspace, "a.txt"), "utf8"), "one");

    const second = await startFakeClaude([]);
    try {
      const r2 = await runCli(["--no-session", "--interactive"], workspace, second, home, "/undo\n/exit\n");
      assert.equal(r2.code, 0, r2.stderr);
      assert.match(r2.stderr, /Undid the last change \(1 file restored\)/);
    } finally {
      await second.close();
    }
    assert.equal(await fsp.readFile(path.join(workspace, "a.txt"), "utf8"), "zero");
  });
});
