import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startFakeClaude, type FakeClaude, type FakeTurn } from "./fake-claude.js";

const cliPath = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const KEY = "sk-ant-sid01-test";

async function run(script: FakeTurn[], stdin: string): Promise<{ fake: FakeClaude; output: string }> {
  const fake = await startFakeClaude(script);
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-rewind-"));
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(ANTHROPIC_|CLAUDE|CODEMODE_|RAPTOR_)/i.test(k)) env[k] = v;
  Object.assign(env, { NO_COLOR: "1", RAPTOR_TEST: "1", NODE_ENV: "test", CLAUDE_SESSION_KEY: KEY, CLAUDE_BASE_URL: fake.url, RAPTOR_HOME: path.join(root, "home") });
  await fsp.mkdir(path.join(root, "ws"));
  let output = "";
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, "--interactive"], { cwd: path.join(root, "ws"), env, windowsHide: true });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("CLI timed out: " + output));
    }, 40_000);
    child.stdout.on("data", (c) => (output += String(c)));
    child.stderr.on("data", (c) => (output += String(c)));
    child.on("error", reject);
    child.on("close", () => {
      clearTimeout(timer);
      resolve();
    });
    child.stdin.end(stdin);
  });
  await fake.close();
  await fsp.rm(root, { recursive: true, force: true });
  return { fake, output };
}

test("/rewind threads the next message onto the earlier reply", async () => {
  const { fake, output } = await run(
    [{ text: "reply one" }, { text: "reply two" }, { text: "reply three" }],
    ["first", "second", "/rewind 1", "third", "/exit", ""].join("\n"),
  );
  const sent = fake.completions();
  assert.equal(sent.length, 3, output);
  assert.equal(sent[2]?.url, sent[0]?.url);
  assert.equal(sent[2]?.body.parent_message_uuid, sent[1]?.body.parent_message_uuid);
  assert.match(output, /Rewound to before: second/);
});

test("a usage limit with a reset time is waited out on the same account", async () => {
  const { fake, output } = await run(
    [
      { httpError: { status: 429, body: { error: { type: "rate_limit_error", message: JSON.stringify({ resetsAt: Math.ceil(Date.now() / 1000) + 2 }) } } } },
      { text: "after the wait" },
    ],
    ["hello", "/exit", ""].join("\n"),
  );
  assert.equal(fake.completions().length, 2, output);
  assert.match(output, /Waiting until it resets/);
  assert.match(output, /after the wait/);
});
