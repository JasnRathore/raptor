import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { withPendingResults } from "../src/prompt.js";
import { startFakeClaude, type FakeClaude, type FakeTurn } from "./fake-claude.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "dist", "cli.js");

const F = "```";
const execBlock = (code: string): string => `${F}exec\n${code}\n${F}\n`;

const usagePayload = (percent: number) => ({
  type: "within_limit",
  representativeClaim: "five_hour",
  windows: {
    "5h": { status: "ok", resets_at: 1790000000, utilization: percent / 100 },
    "7d": { status: "ok", resets_at: 1790500000, utilization: 0.1 },
  },
  resolved: {
    status: "ok",
    limit: { kind: "session", percent, severity: "normal", resets_at: "2026-12-21T00:00:00.000Z" },
  },
});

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
  opts: {
    cwd: string;
    env: Record<string, string>;
    stdin?: string;
    timeoutMs?: number;
    /** Receives the child as soon as it starts (use instead of `stdin` to answer prompts over time). */
    onSpawn?: (child: ChildProcessWithoutNullStreams) => void;
    /** Receives stderr chunks live, for tests that answer a prompt once it appears. */
    onStderr?: (chunk: string) => void;
  },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: opts.cwd,
      env: cleanEnv(opts.env),
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      opts.onStderr?.(chunk);
    });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out.\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
    }, opts.timeoutMs ?? 30_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    if (opts.onSpawn) {
      opts.onSpawn(child);
    } else {
      child.stdin.end(opts.stdin ?? "");
    }
  });
}

function withSession(fake: FakeClaude, home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    CLAUDE_SESSION_KEY: "sk-ant-sid01-test",
    CLAUDE_BASE_URL: fake.url,
    RAPTOR_HOME: home, HOME: home, USERPROFILE: home,
    ...extra,
  };
}

function createRequests(fake: FakeClaude) {
  return fake.requests.filter((r) => r.method === "POST" && r.url.endsWith("/chat_conversations"));
}

describe("CLI end-to-end (fake claude.ai web API)", () => {
  let tmpRoot: string;

  before(async () => {
    assert.ok(existsSync(cliPath), `dist/cli.js must exist; run "npm run build" first (${cliPath})`);
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-e2e-"));
  });

  after(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("runs a one-shot task via the web API: injects instructions, executes exec, sends results back, streams the answer", async () => {
    const workspace = path.join(tmpRoot, "one-shot");
    const home = path.join(tmpRoot, "one-shot-home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.writeFile(path.join(workspace, "hello.txt"), "hello world\n", "utf8");

    const code = `const { files } = await tools.fs.glob({ pattern: "*.txt" });
const { content } = await tools.fs.readFile({ path: files.find((f) => f.endsWith("hello.txt")) });
let shellResult;
try {
  await tools.shell.run({ command: "node -e \\"require('fs').writeFileSync('shell-ran.txt', 'x')\\"" });
  shellResult = "ran";
} catch (err) {
  shellResult = err.message;
}
await tools.fs.writeFile({ path: "out/result.txt", content: content.toUpperCase() });
text("files:", files.join(","), "|", shellResult);`;

    const fake = await startFakeClaude([
      { thinking: "Let me inspect the directory first.", text: `Let me look at the file.\n${execBlock(code)}` },
      { text: "Done. I wrote out/result.txt.", usage: usagePayload(25) },
    ] satisfies FakeTurn[]);

    try {
      const prompt = "Read hello.txt and write it upper-cased to out/result.txt";
      const result = await runCli([prompt, "--model", "claude-haiku-5-5"], {
        cwd: workspace,
        env: withSession(fake, home),
      });

      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stdout, /Let me look at the file\./);
      assert.match(result.stdout, /Done\. I wrote out\/result\.txt\./);
      // Answers go to stdout; every status line (exec header, traces, preview, summary) goes to stderr.
      assert.match(result.stderr, /⏺ exec/);
      assert.match(result.stderr, /read hello\.txt/);
      assert.match(result.stderr, /write out\/result\.txt \(new, 1 line\)/);
      assert.match(result.stderr, /✓ [\d.]+m?s · files: hello\.txt/);
      assert.match(result.stderr, /shell command denied/);
      assert.match(result.stderr, /claude-haiku-5-5 · 2 req · 1 exec · [^·]+ · usage limit 25%/);
      assert.doesNotMatch(result.stdout, /exec|usage limit|⏺|✓/, "status output stays out of the answer stream");
      assert.ok(!result.stdout.includes("```"), "exec fences are not shown to the user");
      assert.ok(!result.stdout.includes("hello world"), "exec output is not dumped without --verbose");
      assert.ok(!result.stdout.includes("Let me inspect the directory first."), "thinking is not shown");
      assert.equal(await fsp.readFile(path.join(workspace, "out", "result.txt"), "utf8"), "HELLO WORLD\n");
      assert.equal(existsSync(path.join(workspace, "shell-ran.txt")), false, "denied shell command must not run");

      const completions = fake.completions();
      assert.equal(completions.length, 2);

      // Browser-like session headers and cookies on API calls.
      const accountReq = fake.requests.find((r) => r.url === "/api/account")!;
      assert.equal(accountReq.headers.cookie, "sessionKey=sk-ant-sid01-test; __cf_bm=cfbm-1");
      assert.equal(accountReq.headers.origin, fake.url);
      assert.equal(accountReq.headers["anthropic-client-platform"], "web_claude_ai");

      // Conversation creation.
      const creates = createRequests(fake);
      assert.equal(creates.length, 1);
      assert.equal(creates[0]!.url, "/api/organizations/org-free-1/chat_conversations");
      assert.equal(creates[0]!.body.model, "claude-haiku-5-5");
      assert.equal(creates[0]!.body.name, prompt);
      const convId = String(creates[0]!.body.uuid);

      // First completion: bridge instructions + tool declarations + the user's message.
      const first = completions[0]!;
      assert.equal(first.url, `/api/organizations/org-free-1/chat_conversations/${convId}/completion`);
      assert.equal(first.headers.accept, "text/event-stream");
      assert.equal(first.body.model, "claude-haiku-5-5");
      assert.equal(first.body.rendering_mode, "messages");
      assert.equal("max_tokens" in first.body, false);
      assert.deepEqual(first.body.tools, []);
      assert.match(first.body.personalized_styles[0].prompt, /external tool interface/);
      assert.match(first.body.prompt, /^<raptor_instructions>\n/);
      assert.ok(first.body.prompt.includes("declare namespace tools {"));
      assert.ok(first.body.prompt.includes("```exec\n"), "instructions explain the exec fence");
      assert.ok(first.body.prompt.includes(workspace));
      assert.ok(first.body.prompt.endsWith(`<user_message>\n${prompt}\n</user_message>`));

      // Second completion: the exec result, not the raw file contents.
      const second = completions[1]!;
      assert.equal(second.url, first.url);
      assert.equal(first.body.parent_message_uuid, "00000000-0000-4000-8000-000000000000");
      assert.equal(second.body.parent_message_uuid, "msg-uuid-1", "follow-up replies to the previous assistant message");
      assert.match(second.body.prompt, /^<exec_result status="ok">\nfiles: hello\.txt \| shell\.run: the user did not approve this command/);
      assert.match(second.body.prompt, /\n<\/exec_result>$/);
      assert.ok(second.body.prompt.includes("files: hello.txt"), "only what text() passed comes back");
      assert.ok(!second.body.prompt.includes("hello world"), "raw readFile output stays out of the transcript");
      assert.ok(!second.body.prompt.includes("<raptor_instructions>"), "instructions are not repeated");
    } finally {
      await fake.close();
    }
  });

  it("interactive session: picks the plan's default model, answers shell approvals from piped stdin, shows /usage", async () => {
    const workspace = path.join(tmpRoot, "interactive");
    const home = path.join(tmpRoot, "interactive-home");
    await fsp.mkdir(workspace, { recursive: true });

    const shellCode = `try {
  const res = await tools.shell.run({ command: 'node -e "console.log(6 * 7)"' });
  text("stdout:", res.stdout.trim(), "exit:", res.exitCode);
} catch (err) {
  text("denied:", err.message);
}`;

    const fake = await startFakeClaude([
      { text: execBlock(shellCode) },
      { text: "First attempt denied." },
      { text: execBlock(shellCode) },
      { text: "Second attempt ran.", usage: usagePayload(25) },
    ] satisfies FakeTurn[]);

    try {
      const stdin = "run the check\nn\nrun it for real\ny\n/usage\n/exit\n";
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin,
      });

      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      // Banner: default model chosen from the free plan's models, account info.
      assert.match(result.stderr, /claude-sonnet-5-5 · claude\.ai/);
      assert.match(result.stderr, /free@example\.com · free plan/);
      assert.match(result.stderr, /workspace/);
      assert.match(result.stdout, /First attempt denied\./);
      assert.match(result.stdout, /Second attempt ran\./);
      assert.match(result.stderr, /shell\.run/);
      assert.match(result.stderr, /cwd /);
      // /usage prints the claude.ai message_limit snapshot from the last reply.
      assert.match(result.stderr, /claude\.ai usage within limit · 25% used/);
      assert.match(result.stderr, /5-hour limit · 25% · ok · resets /);
      assert.match(result.stderr, /7-day limit · 10% · ok · resets /);
      assert.match(result.stderr, /claude-sonnet-5-5 · 2 req · 1 exec · [^·]+ · usage limit 25%/);
      assert.equal(result.stdout, "First attempt denied.\nSecond attempt ran.\n", "stdout carries only the answers");
      assert.doesNotMatch(result.stderr, /Interrupted/);

      const completions = fake.completions();
      assert.equal(completions.length, 4, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(createRequests(fake).length, 1, "one conversation for the whole session");
      for (const c of completions) assert.equal(c.url, completions[0]!.url);

      // First exec result: the user answered "n", so the command was denied.
      assert.equal(
        completions[1]!.body.prompt,
        '<exec_result status="ok">\ndenied: shell.run: the user did not approve this command, so it was not run: node -e "console.log(6 * 7)"\n</exec_result>',
      );
      // Second user message is plain text (no instructions repeated).
      assert.equal(completions[2]!.body.prompt, "run it for real");
      // Second exec result: approved and actually ran.
      assert.equal(completions[3]!.body.prompt, '<exec_result status="ok">\nstdout: 42 exit: 0\n</exec_result>');
      // Every message replies to the previous assistant reply, so the model keeps the history.
      assert.deepEqual(
        completions.map((c) => c.body.parent_message_uuid),
        ["00000000-0000-4000-8000-000000000000", "msg-uuid-1", "msg-uuid-2", "msg-uuid-3"],
      );
    } finally {
      await fake.close();
    }
  });

  it("keeps later user messages in the same thread, even when a stream omits its message uuid", async () => {
    const workspace = path.join(tmpRoot, "threading");
    const home = path.join(tmpRoot, "threading-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([
      { text: "First answer.", omitMessageUuid: true },
      { text: "Second answer." },
      { text: "Third answer." },
    ] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "first question\nsecond question\nthird question\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stdout, /First answer\./);
      assert.match(result.stdout, /Second answer\./);
      assert.match(result.stdout, /Third answer\./);

      const completions = fake.completions();
      assert.equal(completions.length, 3);
      const convId = String(createRequests(fake)[0]!.body.uuid);
      // The first turn's stream had no uuid, so the CLI looked it up from the conversation.
      const lookup = fake.requests.find(
        (r) => r.method === "GET" && r.url === `/api/organizations/org-free-1/chat_conversations/${convId}`,
      );
      assert.ok(lookup, "conversation was fetched to recover the missing assistant message uuid");
      assert.equal(completions[0]!.body.parent_message_uuid, "00000000-0000-4000-8000-000000000000");
      assert.equal(completions[1]!.body.parent_message_uuid, "msg-uuid-1");
      assert.equal(completions[2]!.body.parent_message_uuid, "msg-uuid-2");
      // Follow-up user messages stay plain: no instructions re-injected, the thread carries them.
      assert.equal(completions[1]!.body.prompt, "second question");
      assert.equal(completions[2]!.body.prompt, "third question");
    } finally {
      await fake.close();
    }
  });

  it("explains authentication failures and exits non-zero", async () => {
    const workspace = path.join(tmpRoot, "auth-error");
    const home = path.join(tmpRoot, "auth-error-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([]);
    try {
      const result = await runCli(["say hi"], {
        cwd: workspace,
        env: { CLAUDE_SESSION_KEY: "sk-ant-sid01-wrong", CLAUDE_BASE_URL: fake.url, RAPTOR_HOME: home, HOME: home, USERPROFILE: home },
      });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /rejected by claude\.ai \(HTTP 401/);
      assert.match(result.stderr, /sessionKey is probably missing or expired/);
      assert.match(result.stderr, /DevTools/);
      assert.equal(fake.completions().length, 0);
    } finally {
      await fake.close();
    }
  });

  it("tells non-interactive users how to sign in when no session is configured", async () => {
    const workspace = path.join(tmpRoot, "no-creds");
    const home = path.join(tmpRoot, "no-creds-home");
    await fsp.mkdir(workspace, { recursive: true });
    const result = await runCli(["say hi"], { cwd: workspace, env: { RAPTOR_HOME: home, HOME: home, USERPROFILE: home } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /No claude\.ai session was found/);
    assert.match(result.stderr, /sessionKey/);
    assert.match(result.stderr, /CLAUDE_SESSION_KEY/);
    assert.match(result.stderr, /CLAUDE_COOKIE/);
    assert.match(result.stderr, /config\.json/);
  });

  it("signs in interactively, offers to save the sessionKey, and reuses it on the next run; /new starts a fresh conversation", async () => {
    const workspace = path.join(tmpRoot, "login");
    const home = path.join(tmpRoot, "login-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([
      { text: "Signed in and ready." },
      { text: "Back again." },
      { text: "Fresh conversation." },
    ] satisfies FakeTurn[]);

    const baseEnv = { CLAUDE_BASE_URL: fake.url, RAPTOR_HOME: home, HOME: home, USERPROFILE: home };
    try {
      // Run 1: paste sessionKey, answer "y" to save, then chat once.
      const run1 = await runCli(["--interactive"], {
        cwd: workspace,
        env: baseEnv,
        stdin: "sk-ant-sid01-test\ny\nhello there\n/exit\n",
      });
      assert.equal(run1.code, 0, `stderr:\n${run1.stderr}\nstdout:\n${run1.stdout}`);
      assert.match(run1.stderr, /Sign in with claude\.ai/);
      assert.match(run1.stderr, /Signed in to claude\.ai\./);
      assert.match(run1.stderr, /Saved session to/);
      assert.match(run1.stderr, /free@example\.com · free plan/);
      assert.equal(run1.stdout, "Signed in and ready.\n", "stdout carries only the answer");

      const configPath = path.join(home, "config.json");
      assert.deepEqual(JSON.parse(await fsp.readFile(configPath, "utf8")), {
        accounts: { main: "sk-ant-sid01-test" },
        activeAccount: "main",
      });
      assert.equal(fake.completions().length, 1);
      assert.match(fake.completions()[0]!.body.prompt, /^<raptor_instructions>\n/);
      assert.ok(fake.completions()[0]!.body.prompt.endsWith("<user_message>\nhello there\n</user_message>"));

      // Run 2: no env credential — the saved config is used without prompting. "/new" starts a new conversation.
      const run2 = await runCli(["--interactive"], {
        cwd: workspace,
        env: baseEnv,
        stdin: "hi again\n/new\nfresh start\n/exit\n",
      });
      assert.equal(run2.code, 0, `stderr:\n${run2.stderr}\nstdout:\n${run2.stdout}`);
      assert.doesNotMatch(run2.stdout, /Sign in with claude\.ai/);
      assert.match(run2.stdout, /Back again\./);
      assert.match(run2.stderr, /Started a new conversation \(carrying over a short summary of the previous one\)\./);
      assert.match(run2.stdout, /Fresh conversation\./);

      const completions = fake.completions();
      assert.equal(completions.length, 3);
      // Run 2 is a new CLI process, so its first message starts a new conversation with the instructions;
      // the follow-up messages inside that process are plain text.
      assert.match(completions[1]!.body.prompt, /^<raptor_instructions>\n/);
      assert.ok(completions[1]!.body.prompt.endsWith("<user_message>\nhi again\n</user_message>"));
      // After /new: a new conversation is created and instructions are injected again.
      const creates = createRequests(fake);
      assert.equal(creates.length, 3, "run 1, run 2's first message, and the /new conversation");
      assert.deepEqual(
        creates.map((c) => c.body.name),
        ["hello there", "hi again", "hi again"],
        "each conversation is named after its local session title",
      );
      const secondRunConv = String(creates[1]!.body.uuid);
      const afterNewConv = String(creates[2]!.body.uuid);
      assert.notEqual(secondRunConv, afterNewConv);
      assert.equal(completions[1]!.url, `/api/organizations/org-free-1/chat_conversations/${secondRunConv}/completion`);
      assert.equal(completions[2]!.url, `/api/organizations/org-free-1/chat_conversations/${afterNewConv}/completion`);
      assert.match(completions[2]!.body.prompt, /^<raptor_instructions>\n/);
      // /new carries a short summary of the previous conversation into the new one.
      const freshPrompt = String(completions[2]!.body.prompt);
      assert.ok(freshPrompt.includes("<previous_conversation_summary>"), "carry-over summary is injected");
      assert.ok(freshPrompt.includes("- User: hi again"), "previous user message is summarised");
      assert.ok(freshPrompt.includes("Assistant: Back again."), "previous answer is summarised");
      assert.ok(freshPrompt.endsWith("</previous_conversation_summary>\n\nfresh start\n</user_message>"));
      // Each completion starts a conversation (or a fresh `/new` branch) from the root.
      assert.deepEqual(
        completions.map((c) => c.body.parent_message_uuid),
        [
          "00000000-0000-4000-8000-000000000000",
          "00000000-0000-4000-8000-000000000000",
          "00000000-0000-4000-8000-000000000000",
        ],
      );
    } finally {
      await fake.close();
    }
  });

  it("persists a sessionKey rotated by claude.ai into the saved config", async () => {
    const workspace = path.join(tmpRoot, "rotation");
    const home = path.join(tmpRoot, "rotation-home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    const configPath = path.join(home, "config.json");
    await fsp.writeFile(configPath, JSON.stringify({ sessionKey: "sk-ant-sid01-old" }), "utf8");

    const fake = await startFakeClaude([{ text: "rotated ok" }], {
      sessionKeys: ["sk-ant-sid01-old"],
      rotateOnAccountTo: "sk-ant-sid01-new",
    });
    try {
      const result = await runCli(["hello"], {
        cwd: workspace,
        env: { CLAUDE_BASE_URL: fake.url, RAPTOR_HOME: home, HOME: home, USERPROFILE: home },
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stdout, /rotated ok/);
      assert.deepEqual(JSON.parse(await fsp.readFile(configPath, "utf8")), {
        accounts: { main: "sk-ant-sid01-new" },
        activeAccount: "main",
      });
      const completion = fake.completions()[0]!;
      assert.ok(String(completion.headers.cookie).includes("sessionKey=sk-ant-sid01-new"));
    } finally {
      await fake.close();
    }
  });

  it("reports free-tier rate limits with guidance and exits non-zero", async () => {
    const workspace = path.join(tmpRoot, "rate-limit");
    const home = path.join(tmpRoot, "rate-limit-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([
      { httpError: { status: 429, body: { error: { type: "rate_limit_error", message: "Too many requests" } } } },
    ]);
    try {
      const result = await runCli(["hello"], { cwd: workspace, env: withSession(fake, home) });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Usage limit reached/);
      assert.doesNotMatch(result.stderr, /HTTP 429/);
      assert.equal(fake.completions().length, 1);
    } finally {
      await fake.close();
    }
  });

  it("prints help without needing credentials", async () => {
    const workspace = path.join(tmpRoot, "help");
    await fsp.mkdir(workspace, { recursive: true });
    const result = await runCli(["--help"], { cwd: workspace, env: { RAPTOR_HOME: path.join(tmpRoot, "help-home") } });
    assert.equal(result.code, 0);
    assert.match(result.stdout, /claude\.ai/);
    assert.match(result.stdout, /--max-turns/);
    assert.match(result.stdout, /--interactive/);
    assert.match(result.stdout, /--quiet/);
    assert.match(result.stdout, /--tui/);
  });

  it("--tui warns and falls back to the line-based session without a terminal, and is ignored for one-shot prompts", async () => {
    const workspace = path.join(tmpRoot, "tui-fallback");
    const home = path.join(tmpRoot, "tui-fallback-home");
    await fsp.mkdir(workspace, { recursive: true });

    const interactiveFake = await startFakeClaude([{ text: "Fallback answer." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive", "--tui"], {
        cwd: workspace,
        env: withSession(interactiveFake, home),
        stdin: "hello\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /--tui needs an interactive terminal \(stdin and stdout\); using the line-based session instead\./);
      assert.match(result.stderr, /claude-sonnet-5-5 · claude\.ai/);
      assert.match(result.stdout, /Fallback answer\./);
      assert.equal(interactiveFake.completions().length, 1);
    } finally {
      await interactiveFake.close();
    }

    const oneShotFake = await startFakeClaude([{ text: "One-shot answer." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["hello", "--tui"], {
        cwd: workspace,
        env: withSession(oneShotFake, home),
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /--tui needs an interactive session; ignoring it\./);
      assert.match(result.stdout, /One-shot answer\./);
      assert.equal(oneShotFake.completions().length, 1);
    } finally {
      await oneShotFake.close();
    }
  });

  it("retries rate limits that carry Retry-After and 5xx failures, then succeeds", async () => {
    const workspace = path.join(tmpRoot, "retry");
    const home = path.join(tmpRoot, "retry-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([
      {
        httpError: {
          status: 429,
          headers: { "retry-after": "1" },
          body: { error: { type: "rate_limit_error", message: "Slow down" } },
        },
      },
      { httpError: { status: 500, body: { error: { type: "api_error", message: "boom" } } } },
      { text: "Recovered after retries." },
    ] satisfies FakeTurn[]);
    try {
      const result = await runCli(["hello"], { cwd: workspace, env: withSession(fake, home) });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Recovered after retries.\n");
      const completions = fake.completions();
      assert.equal(completions.length, 3, "two retries after the initial failure");
      assert.equal(completions[0]!.url, completions[2]!.url, "retries stay in the same conversation");
      assert.equal(completions[0]!.body.prompt, completions[2]!.body.prompt, "the prompt is resent unchanged");
      assert.equal(completions[2]!.body.parent_message_uuid, "00000000-0000-4000-8000-000000000000");
      assert.doesNotMatch(result.stderr, /Usage limit reached/);
    } finally {
      await fake.close();
    }
  });

  it("handles unknown slash commands and /model list, switch and unknown ids without leaving the session", async () => {
    const workspace = path.join(tmpRoot, "slash");
    const home = path.join(tmpRoot, "slash-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([{ text: "Haiku here." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "/bogus\n/model\n/model gpt-4\n/model claude-haiku-5-5\nhello\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /Unknown command: \/bogus\. Type \/help to see the available commands\./);
      assert.match(result.stderr, /Current model: claude-sonnet-5-5/);
      assert.match(result.stderr, /Models on your plan: claude-sonnet-5-5 \(current\), claude-haiku-5-5/);
      assert.match(result.stderr, /Unknown model "gpt-4"\. Available on your plan: claude-sonnet-5-5, claude-haiku-5-5/);
      assert.match(result.stderr, /Model set to claude-haiku-5-5\./);
      assert.equal(result.stdout, "Haiku here.\n", "the session keeps working after bad commands");
      assert.equal(fake.completions().length, 1);
      assert.equal(fake.completions()[0]!.body.model, "claude-haiku-5-5", "the switched model is used");
      assert.equal(createRequests(fake)[0]!.body.model, "claude-haiku-5-5");
    } finally {
      await fake.close();
    }
  });

  it("/logout deletes the saved session, warns about environment credentials, and the current session keeps working", async () => {
    const workspace = path.join(tmpRoot, "logout");
    const home = path.join(tmpRoot, "logout-home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    const configPath = path.join(home, "config.json");
    await fsp.writeFile(configPath, JSON.stringify({ sessionKey: "sk-ant-sid01-saved" }), "utf8");
    const fake = await startFakeClaude([{ text: "Still here." }, { text: "Second answer." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "hello\n/logout\n/logout\nagain\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /Logged out: deleted the saved session from/);
      assert.match(result.stderr, /CLAUDE_SESSION_KEY \/ CLAUDE_COOKIE is set in your environment and is not affected by \/logout\./);
      assert.match(result.stderr, /No saved session to remove/);
      assert.equal(existsSync(configPath), false, "the saved session file is removed");
      assert.equal(result.stdout, "Still here.\nSecond answer.\n");
      assert.equal(fake.completions().length, 2);
    } finally {
      await fake.close();
    }
  });

  it("/diff explains non-git workspaces and shows git status and diff statistics in a repository", async () => {
    // Not a git repository.
    const plain = path.join(tmpRoot, "diff-plain");
    const plainHome = path.join(tmpRoot, "diff-plain-home");
    await fsp.mkdir(plain, { recursive: true });
    const fake = await startFakeClaude([]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: plain,
        env: withSession(fake, plainHome),
        stdin: "/diff\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}`);
      assert.match(result.stderr, /This workspace is not a git repository/);
      assert.match(result.stderr, /git init/);

      // A git repository with a modification and an untracked file.
      const repo = path.join(tmpRoot, "diff-repo");
      const repoHome = path.join(tmpRoot, "diff-repo-home");
      await fsp.mkdir(repo, { recursive: true });
      const git = (args: string[]) =>
        execFileSync("git", args, {
          cwd: repo,
          stdio: "ignore",
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1" },
        });
      git(["init", "-q"]);
      await fsp.writeFile(path.join(repo, "a.txt"), "before\n", "utf8");
      git(["add", "a.txt"]);
      git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "init"]);
      await fsp.writeFile(path.join(repo, "a.txt"), "after\n", "utf8");
      await fsp.writeFile(path.join(repo, "new-file.txt"), "untracked\n", "utf8");

      const repoResult = await runCli(["--interactive"], {
        cwd: repo,
        env: withSession(fake, repoHome),
        stdin: "/diff\n/exit\n",
      });
      assert.equal(repoResult.code, 0, `stderr:\n${repoResult.stderr}`);
      assert.match(repoResult.stderr, /Workspace changes/);
      assert.match(repoResult.stderr, /a\.txt \|/);
      assert.match(repoResult.stderr, /git status --short:/);
      assert.match(repoResult.stderr, /new-file\.txt/);
      assert.match(repoResult.stderr, /Full patch: git diff/);
    } finally {
      await fake.close();
    }
  });

  it("--max-turns keeps undelivered exec results and hands them over with the next message", async () => {
    const workspace = path.join(tmpRoot, "pending");
    const home = path.join(tmpRoot, "pending-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([
      { text: execBlock('text("precious output")') },
      { text: "Received the output." },
    ] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive", "--max-turns", "1"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "do the work\nkeep going\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /Stopped after 1 model requests \(--max-turns\)/);
      assert.match(result.stderr, /Stopped with 1 unsent exec result — type \/continue \(or send any message\) to hand it back to Claude\./);
      assert.equal(result.stdout, "Received the output.\n");

      const completions = fake.completions();
      assert.equal(completions.length, 2);
      const expected = withPendingResults("keep going", [{ ok: true, content: "precious output" }], {
        wrapUserMessage: true,
      });
      assert.equal(completions[1]!.body.prompt, expected);
      assert.match(completions[1]!.body.prompt, /<exec_result status="ok">\nprecious output\n<\/exec_result>/);
      assert.match(completions[1]!.body.prompt, /<user_message>\nkeep going\n<\/user_message>$/);
      assert.equal(completions[1]!.body.parent_message_uuid, "msg-uuid-1", "the retry continues the same thread");
    } finally {
      await fake.close();
    }
  });

  it("/continue delivers undelivered exec results after a --max-turns stop", async () => {
    const workspace = path.join(tmpRoot, "pending-continue");
    const home = path.join(tmpRoot, "pending-continue-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([
      { text: execBlock('text("unfinished business")') },
      { text: "Picked it up again." },
    ] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive", "--max-turns", "1"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "start\n/continue\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Picked it up again.\n");
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.equal(
        completions[1]!.body.prompt,
        withPendingResults(
          "Continue from where you left off.",
          [{ ok: true, content: "unfinished business" }],
          { wrapUserMessage: true },
        ),
      );
    } finally {
      await fake.close();
    }
  });

  it("--quiet hides the banner, exec output and summaries but keeps the answer and warnings", async () => {
    const workspace = path.join(tmpRoot, "quiet");
    const home = path.join(tmpRoot, "quiet-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([{ text: `Working.\n${execBlock('text("hidden output")')}` }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["do it", "--quiet", "--max-turns", "1"], {
        cwd: workspace,
        env: withSession(fake, home),
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Working.\n");
      // Warnings still surface.
      assert.match(result.stderr, /Stopped after 1 model requests \(--max-turns\)/);
      assert.match(result.stderr, /Stopped with 1 unsent exec result/);
      // Banner, exec header/result preview, tool traces and summary are hidden.
      assert.doesNotMatch(result.stderr, /raptor ·/);
      assert.doesNotMatch(result.stderr, /⏺/);
      assert.doesNotMatch(result.stderr, /└/);
      assert.doesNotMatch(result.stderr, /1 req/);
      assert.ok(!result.stderr.includes("hidden output"));
      assert.ok(!result.stdout.includes("hidden output"));
    } finally {
      await fake.close();
    }
  });

  it("login re-prompts after a rejected key, succeeds on a fresh one, and does not save unless asked", async () => {
    const workspace = path.join(tmpRoot, "login-retry");
    const home = path.join(tmpRoot, "login-retry-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([{ text: "Welcome." }], { sessionKeys: ["sk-ant-sid01-good"] });
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: { CLAUDE_BASE_URL: fake.url, RAPTOR_HOME: home, HOME: home, USERPROFILE: home },
        stdin: "sk-ant-sid01-wrong\nsk-ant-sid01-good\nn\nhello\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /Sign in with claude\.ai/);
      assert.match(result.stderr, /rejected by claude\.ai \(HTTP 401/);
      assert.match(result.stderr, /Try again with a fresh sessionKey \(attempt 2 of 3\)\./);
      assert.match(result.stderr, /Signed in to claude\.ai\./);
      assert.equal(result.stdout, "Welcome.\n");
      assert.equal(existsSync(path.join(home, "config.json")), false, "answering n does not save the session");
    } finally {
      await fake.close();
    }
  });

  it("login retries malformed and empty keys, then gives up after three attempts", async () => {
    const workspace = path.join(tmpRoot, "login-fail");
    const home = path.join(tmpRoot, "login-fail-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: { CLAUDE_BASE_URL: fake.url, RAPTOR_HOME: home, HOME: home, USERPROFILE: home },
        stdin: "cf_clearance=only\n\nsk-ant-sid01-nope\n",
      });
      assert.equal(result.code, 1, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /That does not look like a claude\.ai sessionKey/);
      assert.match(result.stderr, /Try again \(attempt 2 of 3\)\./);
      assert.match(result.stderr, /No sessionKey entered \(attempt 2 of 3\)\./);
      assert.match(result.stderr, /rejected by claude\.ai \(HTTP 401/);
      assert.match(result.stderr, /Sign-in failed after 3 attempts\./);
      assert.equal(existsSync(path.join(home, "config.json")), false);
    } finally {
      await fake.close();
    }
  });

  it("re-authenticates when the session expires mid-conversation and retries the message", async () => {
    const workspace = path.join(tmpRoot, "relogin");
    const home = path.join(tmpRoot, "relogin-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude(
      [
        { text: "First answer.", revokeSessionKey: "sk-ant-sid01-test" },
        { text: "Second answer after re-login." },
      ] satisfies FakeTurn[],
      { sessionKeys: ["sk-ant-sid01-test", "sk-ant-sid01-fresh"] },
    );
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "first question\nsecond question\nsk-ant-sid01-fresh\nn\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /Your claude\.ai session expired — sign in again to continue\./);
      assert.match(result.stderr, /rejected by claude\.ai \(HTTP 401/);
      assert.match(result.stderr, /Signed in to claude\.ai\./);
      assert.equal(result.stdout, "First answer.\nSecond answer after re-login.\n");

      const completions = fake.completions();
      // [0] first question, [1] the rejected attempt with the expired key, [2] the retry after re-login.
      assert.equal(completions.length, 3, "the failed request is retried after re-login");
      assert.equal(completions[0]!.url, completions[1]!.url);
      assert.equal(completions[0]!.url, completions[2]!.url, "the same conversation is continued");
      assert.ok(String(completions[0]!.headers.cookie).includes("sessionKey=sk-ant-sid01-test"));
      assert.ok(String(completions[1]!.headers.cookie).includes("sessionKey=sk-ant-sid01-test"));
      assert.ok(String(completions[2]!.headers.cookie).includes("sessionKey=sk-ant-sid01-fresh"));
      assert.equal(completions[2]!.body.prompt, "second question");
      assert.equal(completions[2]!.body.parent_message_uuid, "msg-uuid-1");
    } finally {
      await fake.close();
    }
  });

  it("joins lines ending with a backslash into one message", async () => {
    const workspace = path.join(tmpRoot, "continuation");
    const home = path.join(tmpRoot, "continuation-home");
    await fsp.mkdir(workspace, { recursive: true });
    const fake = await startFakeClaude([{ text: "Got it." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "first line \\\nsecond line\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Got it.\n");
      const completions = fake.completions();
      assert.equal(completions.length, 1);
      assert.ok(
        String(completions[0]!.body.prompt).endsWith("<user_message>\nfirst line \nsecond line\n</user_message>"),
        `unexpected prompt: ${JSON.stringify(completions[0]!.body.prompt)}`,
      );
    } finally {
      await fake.close();
    }
  });

  it("re-prompts on an unrecognised approval answer and 'a' allows that command prefix for the rest of the session", async () => {
    const workspace = path.join(tmpRoot, "approval");
    const home = path.join(tmpRoot, "approval-home");
    await fsp.mkdir(workspace, { recursive: true });
    const code = `const a = await tools.shell.run({ command: 'node -e "console.log(41 + 1)"' });
const b = await tools.shell.run({ command: 'node -e "console.log(6 * 7)"' });
text(a.stdout.trim(), b.stdout.trim());`;
    const fake = await startFakeClaude([{ text: execBlock(code) }, { text: "Both ran." }] satisfies FakeTurn[]);
    try {
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        stdin: "run them\nmaybe\na\n/exit\n",
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.match(result.stderr, /Please answer y \(yes\), n \(no\), a \(always allow "node …"\), s \(session\), or q \(quit\)\./);
      assert.match(result.stderr, /Commands starting with "node" will be allowed without asking for the rest of this session\./);
      assert.equal(result.stderr.match(/⏺ shell\.run/g)?.length, 1, "the second node command is approved without asking");
      assert.equal(result.stdout, "Both ran.\n");
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.equal(completions[1]!.body.prompt, '<exec_result status="ok">\n42 42\n</exec_result>');
    } finally {
      await fake.close();
    }
  });

  it("does not count time spent waiting at a shell approval prompt against the exec timeout", async () => {
    const workspace = path.join(tmpRoot, "approval-pause");
    const home = path.join(tmpRoot, "approval-pause-home");
    await fsp.mkdir(workspace, { recursive: true });
    const code = [
      "const res = await tools.shell.run({ command: 'echo 42' });",
      "text(res.stdout.trim());",
    ].join("\n");
    const fake = await startFakeClaude([{ text: execBlock(code) }, { text: "Approved and done." }] satisfies FakeTurn[]);
    try {
      let child!: ChildProcessWithoutNullStreams;
      let seen = "";
      let scheduled = false;
      const result = await runCli(["--interactive", "--timeout", "2000"], {
        cwd: workspace,
        env: withSession(fake, home),
        timeoutMs: 30_000,
        onSpawn: (c) => {
          child = c;
          c.stdin.write("run it\n");
        },
        onStderr: (chunk) => {
          seen += chunk;
          if (!scheduled && seen.includes("shell.run")) {
            scheduled = true;
            // Approve well after the 2 s exec timeout would have fired; the
            // clock is paused while the prompt waits for the user. (The spare
            // budget also covers the slow cmd.exe spawn on loaded machines.)
            setTimeout(() => child.stdin.end("y\n/exit\n"), 3200);
          }
        },
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Approved and done.\n");
      assert.match(result.stderr, /⏺ shell\.run/);
      assert.doesNotMatch(result.stderr, /timed out/);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.equal(completions[1]!.body.prompt, '<exec_result status="ok">\n42\n</exec_result>');
    } finally {
      await fake.close();
    }
  });

  it("cancels an approval left pending by a finished script and keeps the session usable", async () => {
    const workspace = path.join(tmpRoot, "approval-leftover");
    const home = path.join(tmpRoot, "approval-leftover-home");
    await fsp.mkdir(workspace, { recursive: true });
    // Starts a shell command without awaiting it and finishes the script: its
    // approval prompt must be dismissed rather than left pending on the reader.
    const firstCode = [
      "tools.shell.run({ command: 'echo ran>should-not-run.txt' }).catch(() => {});",
      "await new Promise((resolve) => setTimeout(resolve, 60));",
      'text("finished without waiting");',
    ].join("\n");
    const secondCode = [
      `const r = await tools.shell.run({ command: 'node -e "console.log(43)"' });`,
      "text(r.stdout.trim());",
    ].join("\n");
    const fake = await startFakeClaude(
      [
        { text: execBlock(firstCode) },
        { text: execBlock(secondCode) },
        { text: "Recovered after approval." },
      ] satisfies FakeTurn[],
    );
    try {
      let child!: ChildProcessWithoutNullStreams;
      let seen = "";
      let scheduled = false;
      const result = await runCli(["--interactive"], {
        cwd: workspace,
        env: withSession(fake, home),
        timeoutMs: 30_000,
        onSpawn: (c) => {
          child = c;
          c.stdin.write("start\n");
        },
        onStderr: (chunk) => {
          seen += chunk;
          // The stale prompt was cancelled before "Cancelled." is printed, so
          // the answer to the next command cannot be eaten by it.
          if (!scheduled && seen.includes("Cancelled.")) {
            scheduled = true;
            child.stdin.end("y\n/exit\n");
          }
        },
      });
      assert.equal(result.code, 0, `stderr:\n${result.stderr}\nstdout:\n${result.stdout}`);
      assert.equal(result.stdout, "Recovered after approval.\n");
      assert.match(result.stderr, /Cancelled\./, "the stale approval prompt is dismissed");
      assert.doesNotMatch(result.stderr, /another question is pending/);
      assert.equal(existsSync(path.join(workspace, "should-not-run.txt")), false, "the leftover command never ran");

      const completions = fake.completions();
      assert.equal(completions.length, 3);
      assert.equal(completions[0]!.url, completions[1]!.url);
      assert.equal(completions[1]!.url, completions[2]!.url, "the conversation continues");
      assert.equal(completions[1]!.body.prompt, '<exec_result status="ok">\nfinished without waiting\n</exec_result>');
      assert.equal(completions[2]!.body.prompt, '<exec_result status="ok">\n43\n</exec_result>');
    } finally {
      await fake.close();
    }
  });
});
