import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { runTurn } from "../src/agent.js";
import { createShellApprover, denialReason } from "../src/approval.js";
import { LineReader, canSteer } from "../src/input.js";
import { parseSession } from "../src/sessions.js";
import { runShellCommand } from "../src/tools/shell.js";
import { Ui } from "../src/ui.js";

// Also yield to setImmediate, so the reader has flushed one line before the next is typed, even on a busy machine.
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(() => setImmediate(resolve), 50));

function terminal(): { reader: LineReader; type: (s: string) => Promise<void> } {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (on: boolean) => void };
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough() as PassThrough & { isTTY?: boolean };
  output.isTTY = true;
  output.resume();
  return {
    reader: new LineReader({ input, output }),
    type: async (s) => {
      input.write(s);
      await tick();
    },
  };
}

test("denialReason reads the text after n or no", () => {
  assert.equal(denialReason("n use pnpm instead"), "use pnpm instead");
  assert.equal(denialReason("No, not that file"), "not that file");
  for (const answer of ["n", "no", "nope", "n/a", "y", "yes please"]) assert.equal(denialReason(answer), null, answer);
});

test("canSteer leaves commands, mentions and continued lines queued", () => {
  assert.equal(canSteer("use tabs, not spaces"), true);
  assert.equal(canSteer("mail me@example.com"), true);
  for (const line of ["/model x", "!npm test", "look at @src/a.ts", "first half \\"]) assert.equal(canSteer(line), false, line);
});

test("a message typed ahead is handed over, never used to answer an approval", async () => {
  const t = terminal();
  await t.type("use pnpm\r");
  await t.type("/diff\r");
  await t.type("later\r");
  const answer = t.reader.question("Allow? ", { kind: "approval", remember: false });
  await t.type("y\r");
  assert.equal(await answer, "y");
  assert.deepEqual(t.reader.takeQueued(canSteer), ["use pnpm"]);
  assert.equal(await t.reader.question("> ", { kind: "main" }), "/diff");
  assert.equal(await t.reader.question("> ", { kind: "main" }), "later");
  t.reader.close();
});

test("a half-typed message is set aside during an approval and restored", async () => {
  const t = terminal();
  await t.type("also add");
  assert.equal(t.reader.typedAhead, "also add");
  const answer = t.reader.question("Allow? ", { kind: "approval", remember: false });
  await t.type("n\r");
  assert.equal(await answer, "n");
  assert.equal(t.reader.typedAhead, "also add");
  t.reader.close();
});

test("a denial reason reaches the caller of the shell approver", async () => {
  const t = terminal();
  const sink = new PassThrough();
  sink.resume();
  const approve = createShellApprover({
    autoApprove: false,
    reader: t.reader,
    ui: new Ui({ color: false, out: sink, err: sink }),
    getSignal: () => undefined,
    onQuit: () => {},
  });
  const decision = approve("npm install");
  await t.type("n use pnpm instead\r");
  assert.equal(await decision, "use pnpm instead");
  t.reader.close();
});

test("a steered message goes to the model with the exec results", async () => {
  const prompts: string[] = [];
  const replies = ["```exec\ntext(1)\n```", "done"];
  let waiting = ["use pnpm"];
  await runTurn({
    complete: async (req) => {
      prompts.push(req.prompt);
      return { text: replies[prompts.length - 1] ?? "", stopReason: "end_turn", usage: null, model: null, messageUuid: null };
    },
    prompt: "go",
    instructions: "i",
    firstMessage: true,
    maxTurns: 5,
    runExec: async () => ({ output: "1", hasOutput: true, isError: false, logs: [], durationMs: 1 }),
    steer: () => waiting.splice(0),
  });
  assert.equal(prompts.length, 2);
  assert.match(prompts[1] ?? "", /<\/exec_result>[\s\S]*<user_message>\nuse pnpm\n<\/user_message>/);
});

test("a steered message does not repeat the reply when a session is replayed", () => {
  const lines = [
    { type: "user", text: "go" },
    { type: "assistant", text: "done" },
    { type: "user", text: "use pnpm", steered: true },
    { type: "exchange", user: "go\n\nuse pnpm", assistant: "done" },
  ];
  const parsed = parseSession(lines.map((l) => JSON.stringify(l)).join("\n"));
  assert.deepEqual(
    parsed.history.map((h) => h.kind),
    ["user", "assistant", "user"],
  );
});

test("shell output is reported while the command runs", async () => {
  let seen = "";
  await runShellCommand({ workspaceRoot: process.cwd(), command: "echo hello", timeoutMs: 20_000, onOutput: (c) => (seen += c) });
  assert.match(seen, /hello/);
});

test("the spinner shows the latest output line, or what is being typed", () => {
  const err = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number };
  err.isTTY = true;
  err.columns = 100;
  let written = "";
  err.on("data", (d) => (written += String(d)));
  const ui = new Ui({ color: false, out: new PassThrough(), err });
  ui.startSpinner("Running exec");
  ui.showOutput("compiling\nstep 2 of 3\n");
  ui.startSpinner("Running exec");
  assert.match(written, /step 2 of 3/);
  ui.typedAhead = () => "wait, stop";
  ui.startSpinner("Running exec");
  assert.match(written, /› wait, stop/);
  ui.stopSpinner();
});
