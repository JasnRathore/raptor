import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runTurn, type Complete, type TurnUi } from "../src/agent.js";
import type { CompletionResult } from "../src/claude-web.js";
import { buildMisfenceNudge } from "../src/prompt.js";
import { runExec, type ExecResult } from "../src/sandbox.js";
import { findMisfencedToolCode } from "../src/toolparse.js";
import type { RuntimeTools } from "../src/tools/types.js";

const F = "```";
const fenced = (info: string, code: string): string => F + info + "\n" + code + "\n" + F + "\n";
const CALL = 'const r = await tools.math.add({ a: 2, b: 3 }); text("sum", r);';

describe("findMisfencedToolCode", () => {
  it("finds tool calls in js, ts and bare fences", () => {
    for (const info of ["js", "javascript", "ts", "typescript", ""]) {
      assert.equal(findMisfencedToolCode("Sure:\n" + fenced(info, CALL)), CALL, "info: " + info);
    }
  });

  it("ignores exec fences, other languages and code that does not call tools", () => {
    assert.equal(findMisfencedToolCode(fenced("exec", CALL)), null);
    assert.equal(findMisfencedToolCode(fenced("bash", "tools.fs.glob(x)")), null);
    assert.equal(findMisfencedToolCode(fenced("json", '{"tools.fs.glob(": 1}')), null);
    assert.equal(findMisfencedToolCode(fenced("js", "const x = 1;\nconsole.log(x);")), null);
    assert.equal(findMisfencedToolCode("Use tools.fs.glob() to find files."), null);
  });

  it("ignores fences nested inside a longer fence", () => {
    const outer = "````markdown\n" + fenced("js", CALL) + "````\n";
    assert.equal(findMisfencedToolCode(outer), null);
  });

  it("handles CRLF replies and an unclosed final fence", () => {
    assert.equal(findMisfencedToolCode(("go\n" + fenced("js", CALL)).split("\n").join("\r\n")), CALL);
    assert.equal(findMisfencedToolCode(F + "js\n" + CALL), CALL);
  });
});

type Reply = { text: string; stopReason?: string };

function scripted(replies: Reply[]) {
  const prompts: string[] = [];
  let index = 0;
  const complete: Complete = async (req) => {
    prompts.push(req.prompt);
    const next = replies[index++];
    if (next === undefined) throw new Error("scripted model ran out of replies");
    req.onTextDelta?.(next.text);
    const result: CompletionResult = {
      text: next.text,
      stopReason: next.stopReason ?? "end_turn",
      model: "claude-sonnet-5-5",
      usage: null,
      messageUuid: null,
      stoppedEarly: false,
    };
    return result;
  };
  return { complete, prompts };
}

function env() {
  const runtime: RuntimeTools = {
    math: {
      add: async (args) => {
        const { a, b } = (args ?? {}) as { a: number; b: number };
        return a + b;
      },
    },
  };
  const store = new Map<string, unknown>();
  return { runExec: (code: string): Promise<ExecResult> => runExec(code, { tools: runtime, store, timeoutMs: 5_000 }) };
}

const base = { prompt: "add", instructions: "I", firstMessage: false, maxTurns: 6 };

describe("misfenced tool code nudge", () => {
  it("asks once, then runs the exec block the model resends", async () => {
    const { complete, prompts } = scripted([
      { text: "Here:\n" + fenced("js", CALL) },
      { text: "Right, resending.\n" + fenced("exec", CALL) },
      { text: "The sum is 5." },
    ]);
    const infos: string[] = [];
    const ui: TurnUi = { onInfo: (m) => infos.push(m) };
    const summary = await runTurn({ ...base, complete, runExec: env().runExec, ui });
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.requests, 3);
    assert.equal(summary.execCalls, 1);
    assert.equal(prompts[1], buildMisfenceNudge());
    assert.equal(prompts[2], '<exec_result status="ok">\nsum 5\n</exec_result>');
    assert.equal(infos.length, 1);
  });

  it("nudges at most once per turn", async () => {
    const { complete, prompts } = scripted([
      { text: fenced("js", CALL) },
      { text: "Still just an example:\n" + fenced("ts", CALL) },
    ]);
    const summary = await runTurn({ ...base, complete, runExec: env().runExec });
    assert.equal(summary.stopReason, "end_turn");
    assert.equal(summary.requests, 2);
    assert.equal(summary.execCalls, 0);
    assert.equal(prompts.length, 2);
  });

  it("can be switched off", async () => {
    const { complete } = scripted([{ text: fenced("js", CALL) }]);
    const summary = await runTurn({ ...base, complete, runExec: env().runExec, nudgeMisfencedCode: false });
    assert.equal(summary.requests, 1);
    assert.equal(summary.stopReason, "end_turn");
  });

  it("does not nudge ordinary code, refusals or truncated replies", async () => {
    for (const reply of [
      { text: fenced("js", "console.log(1);") },
      { text: fenced("js", CALL), stopReason: "refusal" },
      { text: fenced("js", CALL), stopReason: "max_tokens" },
    ]) {
      const { complete } = scripted([reply]);
      const summary = await runTurn({ ...base, complete, runExec: env().runExec });
      assert.equal(summary.requests, 1);
    }
  });
});
