import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import {
  getConfigPaths,
  loadConfig,
  removeAccount,
  resolveCookie,
  saveAccount,
  saveAccountIfCurrent,
  saveActiveAccount,
} from "../src/config.js";
import { buildAccountCatchUp, buildAccountHandoff } from "../src/prompt.js";
import { startFakeClaude, type FakeClaude, type FakeTurn } from "./fake-claude.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "dist", "cli.js");

const DEFAULT_KEY = "sk-ant-sid01-test";
const SECOND_KEY = "sk-ant-sid01-second";
const THIRD_KEY = "sk-ant-sid01-third";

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

function runCli(fake: FakeClaude, cwd: string, home: string, stdin: string, envKey: string | null = DEFAULT_KEY): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, "--interactive"], {
      cwd,
      env: cleanEnv({
        CLAUDE_BASE_URL: fake.url,
        RAPTOR_HOME: home,
        HOME: home,
        USERPROFILE: home,
        ...(envKey !== null ? { CLAUDE_SESSION_KEY: envKey } : {}),
      }),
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

let tmpRoot = "";
const fakes: FakeClaude[] = [];

before(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-accounts-"));
});

after(async () => {
  for (const f of fakes) await f.close();
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

async function setup(
  name: string,
  script: FakeTurn[],
  accounts: Record<string, string> = { second: SECOND_KEY },
  activeAccount?: string,
) {
  const fake = await startFakeClaude(script, { sessionKeys: [DEFAULT_KEY, SECOND_KEY, THIRD_KEY] });
  fakes.push(fake);
  const home = path.join(tmpRoot, name + "-home");
  const workspace = path.join(tmpRoot, name + "-ws");
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(workspace, { recursive: true });
  if (Object.keys(accounts).length > 0) {
    await fsp.writeFile(
      path.join(home, "config.json"),
      JSON.stringify({ accounts, ...(activeAccount !== undefined ? { activeAccount } : {}) }),
      "utf8",
    );
  }
  return { fake, home, workspace };
}

const cookieOf = (req: { headers: { cookie?: string | string[] } }): string => String(req.headers.cookie ?? "");

describe("account config", () => {
  it("keeps saved accounts when a named account is saved or rotated", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmpRoot, "cfg-keep") });
    await saveAccount(paths, "second", "sessionKey=" + SECOND_KEY);
    await saveAccount(paths, "main", "sessionKey=" + DEFAULT_KEY);
    await saveActiveAccount(paths, "main");
    const cfg = await loadConfig(paths);
    assert.equal(cfg?.accounts?.main, DEFAULT_KEY);
    assert.equal(cfg?.activeAccount, "main");
    assert.deepEqual(cfg?.accounts, { second: SECOND_KEY, main: DEFAULT_KEY });
    const rotated = await saveAccountIfCurrent(paths, "main", "sessionKey=sk-ant-sid01-rotated", DEFAULT_KEY);
    assert.equal(rotated.saved, true);
    assert.deepEqual((await loadConfig(paths))?.accounts, { second: SECOND_KEY, main: "sk-ant-sid01-rotated" });
  });

  it("saveAccount never touches other accounts and removeAccount only drops its own entry", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmpRoot, "cfg-slots") });
    await saveAccount(paths, "main", "sessionKey=" + DEFAULT_KEY);
    await saveActiveAccount(paths, "main");
    await saveAccount(paths, "second", SECOND_KEY);
    await saveAccount(paths, "third", THIRD_KEY);
    assert.equal((await loadConfig(paths))?.accounts?.main, DEFAULT_KEY);
    assert.equal(await removeAccount(paths, "second"), true);
    assert.equal(await removeAccount(paths, "second"), false);
    const cfg = await loadConfig(paths);
    assert.equal(cfg?.accounts?.main, DEFAULT_KEY);
    assert.equal(cfg?.activeAccount, "main");
    assert.deepEqual(cfg?.accounts, { main: DEFAULT_KEY, third: THIRD_KEY });
    await removeAccount(paths, "third");
    const after = await loadConfig(paths);
    assert.equal(after?.accounts?.main, DEFAULT_KEY);
    assert.deepEqual(after?.accounts, { main: DEFAULT_KEY });
  });

  it("rejects bad account names and empty keys", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmpRoot, "cfg-bad") });
    await assert.rejects(saveAccount(paths, "has space", SECOND_KEY));
    await assert.rejects(saveAccount(paths, "../evil", SECOND_KEY));
    await assert.rejects(saveAccount(paths, "default", SECOND_KEY));
    await assert.rejects(saveAccount(paths, "Default", SECOND_KEY));
    await assert.rejects(saveAccount(paths, "ok", ""));
    await assert.rejects(saveAccount(paths, "ok", "   "));
  });

  it("an accounts-only config loads but has no active credential", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmpRoot, "cfg-only") });
    await saveAccount(paths, "second", SECOND_KEY);
    const cfg = await loadConfig(paths);
    assert.deepEqual(cfg?.accounts, { second: SECOND_KEY });
    assert.equal(resolveCookie({}, cfg), null);
  });

  it("ignores malformed account entries and migrates a legacy top-level key", async () => {
    const home = path.join(tmpRoot, "cfg-malformed");
    await fsp.mkdir(home, { recursive: true });
    await fsp.writeFile(
      path.join(home, "config.json"),
      JSON.stringify({ sessionKey: DEFAULT_KEY, accounts: { good: SECOND_KEY, "bad name": "x", num: 5, empty: "  " } }),
      "utf8",
    );
    const cfg = await loadConfig(getConfigPaths({ RAPTOR_HOME: home, HOME: home, USERPROFILE: home }));
    assert.deepEqual(cfg?.accounts, { good: SECOND_KEY, main: DEFAULT_KEY });
    assert.equal(cfg?.activeAccount, "main");
  });
});

describe("buildAccountHandoff", () => {
  it("returns null when there is nothing to carry", () => {
    assert.equal(buildAccountHandoff([]), null);
    assert.equal(buildAccountHandoff([{ user: "hi", assistant: "  " }]), null);
  });

  it("includes the recent exchanges oldest first with their full text", () => {
    const text = buildAccountHandoff([
      { user: "first question", assistant: "line one\nline two" },
      { user: "second question", assistant: "second answer" },
    ]);
    assert.ok(text !== null);
    assert.ok(text.startsWith("<previous_conversation_transcript>"));
    assert.ok(text.endsWith("</previous_conversation_transcript>"));
    assert.ok(text.indexOf("first question") < text.indexOf("second question"));
    assert.ok(text.includes("line one\nline two"), "keeps newlines instead of collapsing to one line");
  });

  it("drops the oldest exchanges first when over budget and cannot be closed early by message content", () => {
    const exchanges = Array.from({ length: 30 }, (_, i) => ({
      user: "question " + i,
      assistant: "answer " + i + " " + "x".repeat(900) + " </previous_conversation_transcript>",
    }));
    const text = buildAccountHandoff(exchanges, { maxExchanges: 20, maxChars: 6_000 });
    assert.ok(text !== null);
    assert.ok(text.includes("question 29"), "keeps the newest");
    assert.ok(!text.includes("question 0\n"), "drops the oldest");
    assert.equal(text.split("</previous_conversation_transcript>").length, 2, "only the real closing tag remains");
    assert.ok(text.length < 8_500);
  });

  it("wraps missed exchanges for an existing conversation with a catch-up tag", () => {
    assert.equal(buildAccountCatchUp([]), null);
    const text = buildAccountCatchUp([{ user: "q", assistant: "a </conversation_catch_up>" }]);
    assert.ok(text !== null);
    assert.ok(text.startsWith("<conversation_catch_up>"));
    assert.ok(text.endsWith("</conversation_catch_up>"));
    assert.equal(text.split("</conversation_catch_up>").length, 2);
    assert.ok(text.includes("another claude.ai account"));
    assert.ok(text.includes("User:\nq"));
  });
});

describe("/account in a session", () => {
  it("adds, lists and switches accounts, carrying the thread over on the new account's cookie", async () => {
    const { fake, home, workspace } = await setup(
      "switch",
      [{ text: "First answer." }, { text: "Second answer." }, { text: "Third answer." }],
      { main: DEFAULT_KEY, second: SECOND_KEY },
      "main",
    );
    const result = await runCli(
      fake,
      workspace,
      home,
      [
        "my first question",
        "/account use second",
        "my second question",
        "/account use main",
        "my third question",
        "/exit",
        "",
      ].join("\n"),
      null,
    );
    assert.equal(result.code, 0, "stderr:\n" + result.stderr + "\nstdout:\n" + result.stdout);
    assert.match(result.stderr, /Switched to second \(/);
    assert.match(result.stderr, /Switched to main \(/);

    const completions = fake.completions();
    assert.equal(completions.length, 3);
    assert.match(cookieOf(completions[0]!), new RegExp("sessionKey=" + DEFAULT_KEY));
    assert.match(cookieOf(completions[1]!), new RegExp("sessionKey=" + SECOND_KEY));
    assert.match(cookieOf(completions[2]!), new RegExp("sessionKey=" + DEFAULT_KEY));
    const cfg = await loadConfig(getConfigPaths({ RAPTOR_HOME: home, HOME: home, USERPROFILE: home }));
    assert.equal(cfg?.activeAccount, "main");

    const convOf = (u: string): string => u.split("/chat_conversations/")[1]!.split("/")[0]!;
    assert.notEqual(convOf(completions[0]!.url), convOf(completions[1]!.url), "a new conversation on the new account");

    const second = String(completions[1]!.body.prompt);
    assert.match(second, /^<raptor_instructions>\n/, "instructions are injected again");
    assert.ok(second.includes("<previous_conversation_transcript>"));
    assert.ok(second.includes("my first question"));
    assert.ok(second.includes("First answer."));
    assert.ok(second.endsWith("my second question\n</user_message>"));

    const third = String(completions[2]!.body.prompt);
    assert.ok(third.includes("my second question") && third.includes("Second answer."));
  });

  it("saves a new account with /account add after checking it, and lists it", async () => {
    const { fake, home, workspace } = await setup("add", [], {});
    const result = await runCli(fake, workspace, home, ["/account add third", THIRD_KEY, "/account list", "/exit", ""].join("\n"));
    assert.equal(result.code, 0, "stderr:\n" + result.stderr);
    assert.match(result.stderr, /Saved third \(/);
    assert.match(result.stderr, /^\s+third\b/m);
    assert.deepEqual((await loadConfig(getConfigPaths({ RAPTOR_HOME: home, HOME: home, USERPROFILE: home })))?.accounts, { third: THIRD_KEY });
    assert.equal(fake.completions().length, 0, "no message was sent");
  });

  it("does not save a key claude.ai rejects", async () => {
    const { fake, home, workspace } = await setup("reject", [], {});
    const result = await runCli(fake, workspace, home, ["/account add bad", "sk-ant-sid01-nope", "/exit", ""].join("\n"));
    assert.equal(result.code, 0, "stderr:\n" + result.stderr);
    assert.equal(await loadConfig(getConfigPaths({ RAPTOR_HOME: home, HOME: home, USERPROFILE: home })), null);
    assert.doesNotMatch(result.stderr, /Saved bad/);
  });

  it("reports an unknown account and keeps working", async () => {
    const { fake, home, workspace } = await setup("unknown", [{ text: "Still here." }]);
    const result = await runCli(fake, workspace, home, ["/account use nobody", "hello", "/exit", ""].join("\n"));
    assert.equal(result.code, 0, "stderr:\n" + result.stderr);
    assert.match(result.stderr, /No saved account named "nobody"/);
    assert.match(result.stdout, /Still here\./);
    assert.match(cookieOf(fake.completions()[0]!), new RegExp("sessionKey=" + DEFAULT_KEY));
  });

  it("automatically switches when the usage limit is hit, and continues the message on the next account", async () => {
    const limited: FakeTurn = { httpError: { status: 429, body: { error: { type: "rate_limit_error", message: "Limit reached" } } } };
    const { fake, home, workspace } = await setup("limit", [{ text: "Fine so far." }, limited, { text: "Continued here." }]);
    const result = await runCli(fake, workspace, home, ["start the work", "keep going", "/exit", ""].join("\n"));
    assert.equal(result.code, 0, "stderr:\n" + result.stderr + "\nstdout:\n" + result.stdout);
    assert.match(result.stderr, /Usage limit reached/);
    assert.match(result.stderr, /Switched to second \(/);
    assert.match(result.stdout, /Continued here\./);

    const completions = fake.completions();
    assert.equal(completions.length, 3, "first ok, the limited attempt, the retry on the new account");
    assert.match(cookieOf(completions[1]!), new RegExp("sessionKey=" + DEFAULT_KEY));
    assert.match(cookieOf(completions[2]!), new RegExp("sessionKey=" + SECOND_KEY));
    const retry = String(completions[2]!.body.prompt);
    assert.ok(retry.includes("<previous_conversation_transcript>") && retry.includes("start the work") && retry.includes("Fine so far."));
    assert.ok(retry.endsWith("keep going\n</user_message>"), "the message that hit the limit is the one continued");
  });

  it("selects the earliest reset across exhausted accounts and remembers the selected account", async () => {
    const limited = (hours: number): FakeTurn => ({
      httpError: { status: 429, body: { resets_at: Math.floor(Date.now() / 1000) + hours * 3600 } },
    });
    const { fake, home, workspace } = await setup(
      "earliest",
      [limited(10), limited(7), limited(9), { text: "Second again." }, { text: "Back." }],
      { main: DEFAULT_KEY, second: SECOND_KEY, third: THIRD_KEY },
      "main",
    );
    const run = (message: string) => runCli(fake, workspace, home, message + "\n/exit\n", null);
    const result = await run("one");
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fake.completions().length, 3, result.stderr);
    let cfg = await loadConfig(getConfigPaths({ RAPTOR_HOME: home, HOME: home, USERPROFILE: home }));
    assert.equal(cfg?.activeAccount, "second");
    const second = await run("two");
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /Second again\./);
    assert.equal(fake.completions().length, 4);
    assert.match(cookieOf(fake.completions()[0]!), new RegExp(DEFAULT_KEY));
    assert.match(cookieOf(fake.completions()[1]!), new RegExp(SECOND_KEY));
    assert.match(cookieOf(fake.completions()[2]!), new RegExp(THIRD_KEY));
    assert.match(cookieOf(fake.completions()[3]!), new RegExp(SECOND_KEY));
    cfg = await loadConfig(getConfigPaths({ RAPTOR_HOME: home, HOME: home, USERPROFILE: home }));
    assert.equal(cfg?.activeAccount, "second");
  });

  it("remembers a manual switch and skips a limited account on retry", async () => {
    const limited: FakeTurn = { httpError: { status: 429, body: { resets_at: Math.floor(Date.now() / 1000) + 3600 } } };
    const { fake, home, workspace } = await setup(
      "manual",
      [limited, limited, { text: "Done." }],
      { main: DEFAULT_KEY, second: SECOND_KEY, third: THIRD_KEY },
      "main",
    );
    const switched = await runCli(fake, workspace, home, "/account use second\n/exit\n", null);
    assert.equal(switched.code, 0, switched.stderr);
    const result = await runCli(fake, workspace, home, "hello\n/exit\n", null);
    assert.match(result.stdout, /Done./, result.stderr);
    assert.match(cookieOf(fake.completions()[0]!), new RegExp(SECOND_KEY));
    assert.match(cookieOf(fake.completions()[1]!), new RegExp(THIRD_KEY));
    assert.match(cookieOf(fake.completions()[2]!), new RegExp(DEFAULT_KEY));
  });

  it("falls back to another saved account if the remembered session expired", async () => {
    const accounts = { expired: "sk-ant-sid01-nope", main: DEFAULT_KEY };
    const { fake, home, workspace } = await setup("expired", [{ text: "Back." }], accounts, "expired");
    const result = await runCli(fake, workspace, home, "hello\n/exit\n", null);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Saved account "expired" could not sign in\. Trying "main"\./);
    assert.match(cookieOf(fake.completions()[0]!), new RegExp(DEFAULT_KEY));
    const cfg = await loadConfig(getConfigPaths({ RAPTOR_HOME: home, HOME: home, USERPROFILE: home }));
    assert.equal(cfg?.activeAccount, "main");
  });

  it("falls back through saved accounts at startup when the active account fails auth", async () => {
    const accounts = { expired: "sk-ant-sid01-nope", second: SECOND_KEY };
    const fake = await startFakeClaude([{ text: "Recovered." }], { sessionKeys: [SECOND_KEY] });
    fakes.push(fake);
    const home = path.join(tmpRoot, "startup-fallback-home");
    const workspace = path.join(tmpRoot, "startup-fallback-ws");
    await fsp.mkdir(home, { recursive: true });
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.writeFile(
      path.join(home, "config.json"),
      JSON.stringify({ sessionKey: "sk-ant-sid01-dead", accounts, activeAccount: "expired" }),
      "utf8",
    );
    const result = await runCli(fake, workspace, home, "hello\n/exit\n", null);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Recovered\./);
    assert.match(cookieOf(fake.completions()[0]!), new RegExp(SECOND_KEY));
    const cfg = await loadConfig(getConfigPaths({ RAPTOR_HOME: home, HOME: home, USERPROFILE: home }));
    assert.equal(cfg?.activeAccount, "second");
    assert.equal(cfg?.accounts?.main, "sk-ant-sid01-dead", "legacy top-level key was migrated, not lost");
  });

  it("does not offer a switch when there is no other account", async () => {
    const limited: FakeTurn = { httpError: { status: 429, body: { error: { type: "rate_limit_error", message: "Limit reached" } } } };
    const { fake, home, workspace } = await setup("alone", [limited], {});
    const result = await runCli(fake, workspace, home, ["hello", "/exit", ""].join("\n"));
    assert.equal(result.code, 0, "stderr:\n" + result.stderr);
    assert.doesNotMatch(result.stderr, /Switched to/);
    assert.equal(fake.completions().length, 1);
  });

  it("auto-rotates accounts independently when two sessions run in parallel", async () => {
    const limited: FakeTurn = { httpError: { status: 429, body: { error: { type: "rate_limit_error", message: "Limit reached" } } } };
    const one = await startFakeClaude([limited, { text: "One continued." }], { sessionKeys: [DEFAULT_KEY, SECOND_KEY] });
    const two = await startFakeClaude([limited, { text: "Two continued." }], { sessionKeys: [DEFAULT_KEY, SECOND_KEY] });
    fakes.push(one, two);
    const home = path.join(tmpRoot, "parallel-accounts-home");
    const workspace = path.join(tmpRoot, "parallel-accounts-ws");
    await fsp.mkdir(home, { recursive: true });
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.writeFile(path.join(home, "config.json"), JSON.stringify({ accounts: { second: SECOND_KEY } }), "utf8");

    const [a, b] = await Promise.all([
      runCli(one, workspace, home, "first session\n/exit\n"),
      runCli(two, workspace, home, "second session\n/exit\n"),
    ]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);
    assert.match(a.stdout, /One continued\./);
    assert.match(b.stdout, /Two continued\./);
    assert.match(a.stderr, /Switched to second/);
    assert.match(b.stderr, /Switched to second/);

    const cfg = await loadConfig(getConfigPaths({ RAPTOR_HOME: home, HOME: home, USERPROFILE: home }));
    assert.deepEqual(cfg?.accounts, { second: SECOND_KEY });
    assert.equal(cfg?.activeAccount, "second");
    for (const fake of [one, two]) {
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      assert.match(cookieOf(completions[0]!), new RegExp(DEFAULT_KEY));
      assert.match(cookieOf(completions[1]!), new RegExp(SECOND_KEY));
    }
  });

  it("skips accounts already known to be cooling down in another session", async () => {
    const limited = (hours: number): FakeTurn => ({
      httpError: { status: 429, body: { resets_at: Math.floor(Date.now() / 1000) + hours * 3600 } },
    });
    const { fake, home, workspace } = await setup(
      "shared-cooldown",
      [limited(5), limited(6), { text: "Third ok." }, limited(5), { text: "Third again." }],
      { main: DEFAULT_KEY, second: SECOND_KEY, third: THIRD_KEY },
      "main",
    );

    // First session discovers main and second are exhausted and succeeds on third.
    const first = await runCli(fake, workspace, home, "first run\n/exit\n", null);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /Third ok\./);
    assert.equal(fake.completions().length, 3);

    // Switch back to main and run a second session: it should skip cooling `second`
    // and jump straight to `third` without wasting a 429 request on `second`.
    const switchBack = await runCli(fake, workspace, home, "/account use main\n/exit\n", null);
    assert.equal(switchBack.code, 0, switchBack.stderr);
    const second = await runCli(fake, workspace, home, "second run\n/exit\n", null);
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /Third again\./);
    assert.equal(fake.completions().length, 5, "should only hit main then jump straight to third");
    assert.match(cookieOf(fake.completions()[3]!), new RegExp(DEFAULT_KEY));
    assert.match(cookieOf(fake.completions()[4]!), new RegExp(THIRD_KEY));
  });

  it("treats an environment sessionKey as an unsaved startup credential, not a default account", async () => {
    const { fake, home, workspace } = await setup("env-unsaved", [{ text: "Hi." }], { second: SECOND_KEY }, "second");
    const result = await runCli(fake, workspace, home, "hello\n/account list\n/exit\n", DEFAULT_KEY);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /Current: not saved .* free@example\.com/);
    assert.doesNotMatch(result.stderr, /^\s+default\b/m);
    assert.match(cookieOf(fake.completions()[0]!), new RegExp(DEFAULT_KEY));
    const cfg = await loadConfig(getConfigPaths({ RAPTOR_HOME: home, HOME: home, USERPROFILE: home }));
    assert.deepEqual(cfg, { accounts: { second: SECOND_KEY }, activeAccount: "second" });
  });
});
