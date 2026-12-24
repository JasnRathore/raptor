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

const NOTES_RAW = "\uFEFF# Notes\r\nline two\r\n";
const NOTES_TEXT = Buffer.from(NOTES_RAW, "utf8");
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0xff]);

describe("attachments (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-attach-"));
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

  it("sends text files inline and uploads binary files on --attach, only on the first request of the turn", async () => {
    const { workspace, home } = await setup("oneshot");
    await fsp.writeFile(path.join(workspace, "notes.md"), NOTES_TEXT);
    await fsp.writeFile(path.join(workspace, "pixel shot.png"), PNG_BYTES);
    const fake = await startFakeClaude([{ text: execBlock('text("ran")') }, { text: "Done." }]);
    try {
      const result = await runCli(
        ["--no-session", "--attach", "notes.md", "--attach", "pixel shot.png", "check these"],
        workspace,
        fake,
        home,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /Done\./);
      assert.match(result.stderr, /Attachments queued for your next message: notes\.md, pixel shot\.png\./);
      assert.match(result.stderr, /Uploading pixel shot\.png \(12 B\) to claude\.ai\.\.\./);
      assert.match(result.stderr, /Uploaded pixel shot\.png \(image\/png, 12 B\) to claude\.ai/);
      assert.match(result.stderr, /Attached notes\.md \(document, 2 lines, 22 B\)/);

      assert.equal(fake.uploads.length, 1);
      assert.equal(fake.uploads[0]!.fileName, "pixel shot.png");
      assert.equal(fake.uploads[0]!.contentType, "image/png");
      assert.deepEqual(fake.uploads[0]!.bytes, PNG_BYTES);

      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.deepEqual(completions[0]!.body.attachments, [
        {
          file_name: "notes.md",
          file_type: "text/markdown",
          file_size: NOTES_TEXT.length,
          extracted_content: "# Notes\nline two\n",
        },
      ]);
      assert.deepEqual(completions[0]!.body.files, ["file-uuid-1"]);
      assert.match(String(completions[0]!.body.prompt), /check these/);
      assert.deepEqual(completions[1]!.body.attachments, [], "exec follow-ups do not resend attachments");
      assert.deepEqual(completions[1]!.body.files, [], "exec follow-ups do not resend uploaded file ids");
    } finally {
      await fake.close();
    }
  });

  it("warns about bad --attach paths and keeps sending the message", async () => {
    const { workspace, home } = await setup("missing");
    const fake = await startFakeClaude([{ text: "Hi." }]);
    try {
      const result = await runCli(["--no-session", "--attach", "missing.txt", "hello"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /Attachments queued for your next message: missing\.txt\./);
      assert.match(result.stderr, /Not attaching missing\.txt: no such file\./);
      assert.match(result.stdout, /Hi\./);
      const completions = fake.completions();
      assert.equal(completions.length, 1);
      assert.deepEqual(completions[0]!.body.attachments, []);
      assert.deepEqual(completions[0]!.body.files, []);
      assert.match(completions[0]!.body.prompt, /<user_message>\nhello\n<\/user_message>/, "the prompt is still sent");
    } finally {
      await fake.close();
    }
  });

  it("warns when an upload fails and still sends the remaining attachments", async () => {
    const { workspace, home } = await setup("upload-fail");
    await fsp.writeFile(path.join(workspace, "pic.png"), PNG_BYTES);
    await fsp.writeFile(path.join(workspace, "notes.md"), NOTES_TEXT);
    const fake = await startFakeClaude([{ text: "Got it." }], {
      uploadError: { status: 500, body: { error: { type: "api_error", message: "storage down" } } },
    });
    try {
      const result = await runCli(
        ["--no-session", "--attach", "pic.png", "--attach", "notes.md", "see files"],
        workspace,
        fake,
        home,
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /Could not upload pic\.png to claude\.ai: Uploading pic\.png failed \(HTTP 500: storage down\)/);
      assert.match(result.stderr, /Attached notes\.md \(document, 2 lines, 22 B\)/);
      assert.equal(fake.uploads.length, 0);
      const completions = fake.completions();
      assert.equal(completions.length, 1);
      assert.deepEqual(completions[0]!.body.files, []);
      assert.deepEqual(
        completions[0]!.body.attachments.map((a: { file_name: string }) => a.file_name),
        ["notes.md"],
      );
      assert.match(result.stdout, /Got it\./);
    } finally {
      await fake.close();
    }
  });

  it("interactive /attach queues files for the next message, /attachments lists and clears them, and the transcript records them", async () => {
    const { workspace, home } = await setup("interactive");
    await fsp.writeFile(path.join(workspace, "notes.md"), NOTES_TEXT);
    await fsp.writeFile(path.join(workspace, "my shot.png"), PNG_BYTES);
    await fsp.writeFile(path.join(workspace, "second.txt"), "two\n");
    const fake = await startFakeClaude([{ text: "First answer." }, { text: "Second answer." }]);
    try {
      const stdin = [
        '/attach "my shot.png"',
        "/attachments",
        "/attach missing.txt",
        "/attach second.txt",
        "/attachments clear",
        '/attach "my shot.png"',
        "/attach notes.md",
        "hello there",
        "next message",
        "/exit",
        "",
      ].join("\n");
      const result = await runCli(["--interactive"], workspace, fake, home, stdin);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /First answer\./);
      assert.match(result.stdout, /Second answer\./);

      assert.match(result.stderr, /Queued my shot\.png for your next message \(1 queued; \/attachments lists or clears them\)\./);
      assert.match(result.stderr, /Attachments queued for your next message \(sent as native claude\.ai attachments\):/);
      assert.match(result.stderr, /^\s+my shot\.png$/m);
      assert.match(result.stderr, /Cannot attach missing\.txt: no such file\./);
      assert.match(result.stderr, /Queued second\.txt for your next message \(2 queued;/);
      assert.match(result.stderr, /Cleared 2 queued attachments\./);
      assert.match(result.stderr, /Queued notes\.md for your next message \(2 queued;/);
      assert.match(result.stderr, /Uploaded my shot\.png \(image\/png, 12 B\) to claude\.ai/);
      assert.match(result.stderr, /Attached notes\.md \(document, 2 lines, 22 B\)/);

      assert.equal(fake.uploads.length, 1);
      assert.deepEqual(fake.uploads[0]!.bytes, PNG_BYTES);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.deepEqual(
        completions[0]!.body.attachments.map((a: { file_name: string }) => a.file_name),
        ["notes.md"],
      );
      assert.deepEqual(completions[0]!.body.files, ["file-uuid-1"]);
      assert.deepEqual(completions[1]!.body.attachments, []);
      assert.deepEqual(completions[1]!.body.files, []);
      assert.match(String(completions[1]!.body.prompt), /next message/);

      // Without --no-session the transcript records which files went with which message.
      const sessionsDir = path.join(home, "sessions");
      const files = (await fsp.readdir(sessionsDir)).filter((f) => f.endsWith(".jsonl"));
      assert.equal(files.length, 1);
      const lines = (await fsp.readFile(path.join(sessionsDir, files[0]!), "utf8"))
        .split("\n")
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const userEvents = lines.filter((e) => e["type"] === "user");
      assert.equal(userEvents.length, 2);
      assert.deepEqual(userEvents[0]!["attachments"], ["my shot.png", "notes.md"]);
      assert.equal(userEvents[1]!["attachments"], undefined);
      assert.equal(userEvents[1]!["text"], "next message");
    } finally {
      await fake.close();
    }
  });

  it("--attach in interactive mode queues files for the first typed message", async () => {
    const { workspace, home } = await setup("interactive-flag");
    await fsp.writeFile(path.join(workspace, "notes.md"), NOTES_TEXT);
    const fake = await startFakeClaude([{ text: "Hi." }, { text: "Again." }]);
    try {
      const result = await runCli(
        ["--interactive", "--no-session", "--attach", "notes.md"],
        workspace,
        fake,
        home,
        "hello\nsecond\n/exit\n",
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stderr, /Attachments queued for your next message: notes\.md\./);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.deepEqual(
        completions[0]!.body.attachments.map((a: { file_name: string }) => a.file_name),
        ["notes.md"],
      );
      assert.deepEqual(completions[1]!.body.attachments, []);
    } finally {
      await fake.close();
    }
  });
});
