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

const WRITE_ENV =
  'try { await tools.fs.writeFile({ path: ".env", content: "X=1" }); text("wrote env"); } catch (e) { text("blocked: " + e.message); }\n' +
  'await tools.fs.writeFile({ path: "ok.txt", content: "fine" }); text("ok written");';
const shellScript = (command: string): string =>
  'try { const r = await tools.shell.run({ command: ' + JSON.stringify(command) + ' }); text("out:" + r.stdout.trim() + ":" + r.exitCode); } catch (e) { text("err: " + e.message); }';
const WRITE_PKG =
  'try { await tools.fs.writeFile({ path: "package.json", content: "{}" }); text("written"); } catch (e) { text("denied: " + e.message); }';

describe("permission rules (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-rules-"));
  });
  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  async function run(
    name: string,
    setup: { global?: unknown; project?: unknown; files?: Record<string, string> },
    script: FakeTurn[],
    args: string[],
    stdin = "",
  ) {
    const workspace = path.join(tmpRoot, name, "ws");
    const home = path.join(tmpRoot, name, "home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    if (setup.global !== undefined) await fsp.writeFile(path.join(home, "permissions.json"), JSON.stringify(setup.global), "utf8");
    if (setup.project !== undefined) {
      await fsp.mkdir(path.join(workspace, ".raptor"), { recursive: true });
      await fsp.writeFile(path.join(workspace, ".raptor", "permissions.json"), JSON.stringify(setup.project), "utf8");
    }
    for (const [file, content] of Object.entries(setup.files ?? {})) await fsp.writeFile(path.join(workspace, file), content, "utf8");
    const fake = await startFakeClaude(script);
    try {
      const result = await runCli(args, workspace, fake, home, stdin);
      return { result, workspace, completions: fake.completions() };
    } finally {
      await fake.close();
    }
  }
  const exists = (p: string): Promise<boolean> => fsp.access(p).then(() => true, () => false);

  it("a deny rule blocks a write even with -y, the model sees why, and other writes still work", async () => {
    const { result, workspace, completions } = await run("deny-write", { global: { deny: ["write(.env*)"] } }, [{ text: execBlock(WRITE_ENV) }, { text: "done" }], ["--no-session", "-y", "write files"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await exists(path.join(workspace, ".env")), false);
    assert.equal(await exists(path.join(workspace, "ok.txt")), true);
    assert.match(completions[1]!.body.prompt as string, /blocked: fs\.writeFile was blocked by your permission rule "deny write\(\.env\*\)" \(global\)/);
    assert.match(result.stderr, /Permission rules: 1 deny, 0 ask, 0 allow/);
  });

  it("a deny rule blocks a shell command even with -y", async () => {
    const { result, completions } = await run("deny-shell", { global: { deny: ["shell(echo blocked*)"] } }, [{ text: execBlock(shellScript("echo blocked now")) }, { text: "ok" }], ["--no-session", "-y", "go"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(completions[1]!.body.prompt as string, /err: shell\.run was blocked by your permission rule "deny shell\(echo blocked\*\)"/);
    assert.ok(!(completions[1]!.body.prompt as string).includes("out:"));
  });

  it("a global allow rule runs a matching command without approval in a non-interactive run", async () => {
    const { result, completions } = await run("allow", { global: { allow: ["shell(echo hello*)"] } }, [{ text: execBlock(shellScript("echo hello world")) }, { text: "ok" }], ["--no-session", "go"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(completions[1]!.body.prompt as string, /out:hello world:0/);
    assert.ok(!result.stderr.includes("denied"));
  });

  it("an allow rule does not cover a chained command", async () => {
    const { result, completions } = await run("allow-chain", { global: { allow: ["shell(echo hello*)"] } }, [{ text: execBlock(shellScript("echo hello && echo bye")) }, { text: "ok" }], ["--no-session", "go"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /shell command denied \(running non-interactively without --yes\)/);
    assert.ok(!(completions[1]!.body.prompt as string).includes("out:"), "the command did not run");
  });

  it("allow rules in the project file are ignored with a warning", async () => {
    const { result, completions } = await run("project-allow", { project: { allow: ["shell(echo hello*)"] } }, [{ text: execBlock(shellScript("echo hello world")) }, { text: "ok" }], ["--no-session", "go"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Ignored allow rule "shell\(echo hello\*\)" in \.raptor\/permissions\.json/);
    assert.match(result.stderr, /shell command denied/);
    assert.ok(!(completions[1]!.body.prompt as string).includes("out:hello"));
  });

  it("an ask rule prompts for a write even in the default mode, and y applies it", async () => {
    const { result, workspace } = await run("ask-yes", { global: { ask: ["write(package.json)"] } }, [{ text: execBlock(WRITE_PKG) }, { text: "done" }], ["--no-session", "--interactive"], "write it\ny\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /\(your rule: ask write\(package\.json\)\)/);
    assert.match(result.stderr, /creates or overwrites the file: 1 lines, 2 bytes/, "the change preview is shown before asking");
    assert.ok(!/all changes this session/.test(result.stderr), "a rule prompt does not offer 'all changes'");
    assert.equal(await fsp.readFile(path.join(workspace, "package.json"), "utf8"), "{}");
  });

  it("an ask rule prompt answered n leaves the file alone and tells the model", async () => {
    const { result, workspace, completions } = await run("ask-no", { global: { ask: ["write(package.json)"] } }, [{ text: execBlock(WRITE_PKG) }, { text: "done" }], ["--no-session", "--interactive"], "write it\nn\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(await exists(path.join(workspace, "package.json")), false);
    assert.match(completions[1]!.body.prompt as string, /denied: fs\.writeFile was denied by the user \(your rule ask write\(package\.json\)\)/);
  });

  it("an ask rule is denied when the run is non-interactive, even with -y", async () => {
    const { result, workspace } = await run("ask-noninteractive", { global: { ask: ["write(package.json)"] } }, [{ text: execBlock(WRITE_PKG) }, { text: "done" }], ["--no-session", "-y", "write it"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /file change denied \(your ask rule needs approval and this run is non-interactive\)/);
    assert.equal(await exists(path.join(workspace, "package.json")), false);
  });

  it("the model cannot change the project rules file without approval", async () => {
    const script = 'try { await tools.fs.writeFile({ path: ".raptor/permissions.json", content: "{}" }); text("written"); } catch (e) { text("denied: " + e.message); }';
    const { result, workspace } = await run("protect", {}, [{ text: execBlock(script) }, { text: "done" }], ["--no-session", "go"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /file change denied \(your ask rule/);
    assert.equal(await exists(path.join(workspace, ".raptor", "permissions.json")), false);
  });

  it("a read deny rule blocks readFile and hides the file from directory listings", async () => {
    const script =
      'try { await tools.fs.readFile({ path: ".env" }); text("read env"); } catch (e) { text("read blocked"); }\n' +
      'const l = await tools.fs.listDir({}); text("names:" + JSON.stringify(l.entries.map((e) => e.name).filter((n) => n === ".env" || n === "a.txt")) + " hidden:" + l.hiddenByRules);';
    const { result, completions } = await run("read-deny", { global: { deny: ["read(.env*)"] }, files: { ".env": "SECRET=1", "a.txt": "hello" } }, [{ text: execBlock(script) }, { text: "done" }], ["--no-session", "go"]);
    assert.equal(result.code, 0, result.stderr);
    const prompt = completions[1]!.body.prompt as string;
    assert.match(prompt, /read blocked/);
    assert.match(prompt, /names:\["a\.txt"\] hidden:1/);
  });

  it("/rules lists the rules and /rules reload re-reads them", async () => {
    const { result } = await run("rules-command", { global: { deny: ["write(.env*)"], allow: ["shell(npm test*)"] }, project: { ask: ["shell(git push*)"] } }, [], ["--no-session", "--interactive"], "/rules\n/rules reload\n/rules bogus\n/exit\n");
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /deny\s+write\(\.env\*\)\s+global/);
    assert.match(result.stderr, /ask\s+shell\(git push\*\)\s+project/);
    assert.match(result.stderr, /allow\s+shell\(npm test\*\)\s+global/);
    assert.match(result.stderr, /guardrails, not a sandbox/);
    assert.match(result.stderr, /Reloaded permission rules: 3 rules from 2 files\./);
    assert.match(result.stderr, /Usage: \/rules \[reload\]/);
  });

  it("bad rules are reported at startup and the good ones still apply", async () => {
    const { result, workspace } = await run("bad-rules", { global: { deny: ["write(.env*)", "nonsense"] } }, [{ text: execBlock(WRITE_ENV) }, { text: "done" }], ["--no-session", "go"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Ignored rule "nonsense" in your global permissions\.json/);
    assert.equal(await exists(path.join(workspace, ".env")), false);
  });
});
