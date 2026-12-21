import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createUserAsker } from "../src/ask.js";
import { LineReader } from "../src/input.js";
import { createAskNamespace, type AskUserRequest } from "../src/tools/ask.js";
import type { ToolSpec } from "../src/tools/types.js";
import { Ui } from "../src/ui.js";

function setup(noReader = false) {
  const input = new PassThrough();
  const err = new PassThrough();
  let written = "";
  err.on("data", (chunk: Buffer) => {
    written += chunk.toString();
  });
  // A TTY-like prompt stream so the prompt text itself can be asserted on.
  const promptOut = new PassThrough();
  (promptOut as PassThrough & { isTTY?: boolean }).isTTY = true;
  let prompts = "";
  promptOut.on("data", (chunk: Buffer) => {
    prompts += chunk.toString();
  });
  const reader = new LineReader({ input, output: promptOut });
  const ui = new Ui({ out: new PassThrough(), err, color: false });
  const controller = new AbortController();
  let waitStarts = 0;
  let waitEnds = 0;
  const asker = createUserAsker({
    reader: noReader ? null : reader,
    ui,
    getSignal: () => controller.signal,
    onWaitStart: () => {
      waitStarts++;
    },
    onWaitEnd: () => {
      waitEnds++;
    },
  });
  return {
    input,
    reader,
    ui,
    controller,
    asker,
    get output() {
      return written;
    },
    get prompts() {
      return prompts;
    },
    get waitStarts() {
      return waitStarts;
    },
    get waitEnds() {
      return waitEnds;
    },
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function pickTool(askUser: Parameters<typeof createAskNamespace>[0]["askUser"]): ToolSpec {
  const ns = createAskNamespace({ askUser });
  const found = ns.tools.find((t) => t.name === "user");
  assert.ok(found, "ask.user exists");
  return found;
}

describe("user question prompts", () => {
  it("asks a plain question and returns the trimmed answer", async () => {
    const env = setup();
    const pending = env.asker({ question: "Where should I write the file?" });
    await tick();
    assert.equal(env.waitStarts, 1, "the exec timeout is paused while the question waits");
    assert.equal(env.waitEnds, 0);
    env.input.write("  src/out.ts  \n");
    assert.deepEqual(await pending, { status: "answered", answer: "src/out.ts" });
    assert.equal(env.waitEnds, 1);
    assert.match(env.output, /ask\.user/);
    assert.match(env.output, /Where should I write the file\?/);
    assert.match(env.prompts, /Answer › $/);
    env.reader.close();
  });

  it("shows numbered options and accepts a number, an option word or free text", async () => {
    const env = setup();
    const ask = (question: string) => env.asker({ question, options: ["Alpha", "Beta"] });

    const first = ask("Pick one");
    await tick();
    assert.match(env.output, /1\. Alpha/);
    assert.match(env.output, /2\. Beta/);
    env.input.write("2\n");
    assert.deepEqual(await first, { status: "answered", answer: "Beta" });

    const second = ask("Pick one");
    env.input.write("alpha\n");
    assert.deepEqual(await second, { status: "answered", answer: "Alpha" }, "option words match case-insensitively");

    const third = ask("Pick one");
    env.input.write("something else\n");
    assert.deepEqual(await third, { status: "answered", answer: "something else" }, "free text is returned as typed");

    const fourth = ask("Pick one");
    env.input.write("9\nnot an option?\n");
    assert.deepEqual(await fourth, { status: "answered", answer: "not an option?" });
    assert.match(env.output, /Please choose a number from 1 to 2/);
    env.reader.close();
  });

  it("uses the default on an empty line and re-prompts on empty without one", async () => {
    const env = setup();
    const withDefault = env.asker({ question: "Branch?", default: "main" });
    await tick();
    assert.match(env.prompts, /Answer \[main\] › /);
    env.input.write("\n");
    assert.deepEqual(await withDefault, { status: "answered", answer: "main" });

    const withoutDefault = env.asker({ question: "Name?" });
    await tick();
    env.input.write("\n");
    await tick();
    assert.match(env.output, /Please type an answer/);
    env.input.write("api\n");
    assert.deepEqual(await withoutDefault, { status: "answered", answer: "api" });
    env.reader.close();
  });

  it("resolves cancelled when the question is cancelled and keeps the next line", async () => {
    const env = setup();
    const pending = env.asker({ question: "Continue?" });
    await tick();
    env.reader.cancelPending();
    assert.deepEqual(await pending, { status: "cancelled" });
    assert.match(env.output, /Cancelled\./);

    env.input.write("after\n");
    assert.equal(await env.reader.question("next › "), "after");
    env.reader.close();
  });

  it("aborting the turn cancels a waiting question and resolves aborted", async () => {
    const env = setup();
    const pending = env.asker({ question: "Continue?" });
    await tick();
    env.controller.abort();
    assert.deepEqual(await pending, { status: "aborted" });
    assert.equal(env.waitEnds, 1);
    assert.match(env.output, /Cancelled\./);

    env.input.write("after\n");
    assert.equal(await env.reader.question("next › "), "after", "the cancelled question must not eat the next line");
    env.reader.close();
  });

  it("returns unavailable immediately when running non-interactively", async () => {
    const env = setup(true);
    assert.deepEqual(await env.asker({ question: "Which   branch should I use?" }), { status: "unavailable" });
    assert.match(env.output, /user question skipped \(running non-interactively\): Which branch should I use\?/);
    assert.equal(env.waitStarts, 0);
    assert.equal(env.waitEnds, 0);
    env.reader.close();
  });

  it("serializes concurrent questions and does not prompt queued ones after an abort", async () => {
    const env = setup();
    const first = env.asker({ question: "First?" });
    const second = env.asker({ question: "Second?" });
    await tick();
    assert.equal(env.prompts.match(/Answer › /g)?.length, 1, "only the first question is shown");
    assert.equal(env.waitStarts, 1);
    env.input.write("one\n");
    assert.deepEqual(await first, { status: "answered", answer: "one" });
    await tick();
    assert.equal(env.prompts.match(/Answer › /g)?.length, 2);
    assert.equal(env.waitStarts, 2);
    env.input.write("two\n");
    assert.deepEqual(await second, { status: "answered", answer: "two" });
    assert.equal(env.waitEnds, 2);

    const third = env.asker({ question: "Third?" });
    const fourth = env.asker({ question: "Fourth?" });
    await tick();
    assert.equal(env.prompts.match(/Answer › /g)?.length, 3);
    env.controller.abort();
    assert.deepEqual(await third, { status: "aborted" });
    assert.deepEqual(await fourth, { status: "aborted" });
    assert.equal(env.prompts.match(/Answer › /g)?.length, 3, "the queued question never prompted after the abort");
    env.reader.close();
  });
});

describe("ask.user tool", () => {
  it("validates and normalizes the question, options and default", async () => {
    const seen: AskUserRequest[] = [];
    const tool = pickTool(async (request) => {
      seen.push(request);
      return { status: "answered", answer: "Beta" };
    });
    const result = await tool.run({ question: "  Pick one  ", options: ["  Alpha ", "Beta\n"], default: "beta" });
    assert.deepEqual(result, { answer: "Beta" });
    assert.deepEqual(seen, [{ question: "Pick one", options: ["Alpha", "Beta"], default: "Beta" }]);

    await tool.run({ question: "Q?", options: [] });
    assert.deepEqual(seen[1], { question: "Q?" }, "an empty options array is treated as no options");
    await tool.run({ question: "Q?", default: "  yes please " });
    assert.deepEqual(seen[2], { question: "Q?", default: "yes please" });
  });

  it("maps cancelled, aborted and unavailable outcomes to clear errors", async () => {
    const cancelled = pickTool(async () => ({ status: "cancelled" }));
    await assert.rejects(() => cancelled.run({ question: "Q?" }), /ask\.user: the user cancelled the question without answering/);
    const aborted = pickTool(async () => ({ status: "aborted" }));
    await assert.rejects(() => aborted.run({ question: "Q?" }), /ask\.user: interrupted/);
    const unavailable = pickTool(async () => ({ status: "unavailable" }));
    await assert.rejects(() => unavailable.run({ question: "Q?" }), /ask\.user: cannot ask the user — this run is non-interactive/);
  });

  it("rejects malformed arguments before asking", async () => {
    let calls = 0;
    const tool = pickTool(async () => {
      calls++;
      return { status: "answered", answer: "x" };
    });
    await assert.rejects(() => tool.run(), /"question" is required and must be a string/);
    await assert.rejects(() => tool.run({ question: 42 }), /"question" is required and must be a string/);
    await assert.rejects(() => tool.run({ question: "" }), /"question" must not be empty/);
    await assert.rejects(() => tool.run({ question: "   " }), /"question" must not be blank/);
    await assert.rejects(() => tool.run({ question: "x".repeat(2_001) }), /"question" must be at most 2000 characters/);
    await assert.rejects(() => tool.run({ question: "Q?", options: "yes" }), /"options" must be an array of strings/);
    await assert.rejects(() => tool.run({ question: "Q?", options: Array(21).fill("x") }), /"options" must have at most 20 entries/);
    await assert.rejects(() => tool.run({ question: "Q?", options: [1] }), /every entry in "options" must be a string/);
    await assert.rejects(() => tool.run({ question: "Q?", options: ["  "] }), /"options" entries must not be empty/);
    await assert.rejects(() => tool.run({ question: "Q?", options: ["x".repeat(201)] }), /"options" entries must be at most 200 characters/);
    await assert.rejects(() => tool.run({ question: "Q?", default: 5 }), /"default" must be a string/);
    await assert.rejects(() => tool.run({ question: "Q?", default: "  " }), /"default" must not be empty/);
    await assert.rejects(() => tool.run({ question: "Q?", default: "x".repeat(501) }), /"default" must be at most 500 characters/);
    await assert.rejects(
      () => tool.run({ question: "Q?", options: ["Yes", "No"], default: "Maybe" }),
      /"default" must match one of the "options"/,
    );
    assert.equal(calls, 0);
  });
});
