import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createAgentNamespace,
  type RunSubagent,
  type SubagentRequest,
  type SubagentResult,
} from "../src/tools/agent.js";
import { ToolError, type ToolSpec } from "../src/tools/types.js";

function pickTool(runSubagent: RunSubagent, signal?: AbortSignal): ToolSpec {
  const ns = createAgentNamespace({
    runSubagent,
    ...(signal ? { getSignal: () => signal } : {}),
  });
  assert.equal(ns.name, "agent");
  const found = ns.tools.find((t) => t.name === "run");
  assert.ok(found, "agent.run exists");
  return found;
}

const okResult: SubagentResult = { text: "  report  ", stopReason: "end_turn", requests: 2, execCalls: 1 };

describe("agent.run tool", () => {
  it("validates the prompt and maxTurns and applies the default", async () => {
    const seen: SubagentRequest[] = [];
    const tool = pickTool(async (request) => {
      seen.push(request);
      return okResult;
    });
    const result = await tool.run({ prompt: "  Research the parser  " });
    assert.deepEqual(result, { text: "  report  ", stopReason: "end_turn", requests: 2, execCalls: 1 });
    assert.deepEqual(seen[0], { prompt: "Research the parser", maxTurns: 8 });

    await tool.run({ prompt: "Q", maxTurns: 20 });
    assert.deepEqual(seen[1], { prompt: "Q", maxTurns: 20 });
  });

  it("rejects malformed arguments before running a sub-agent", async () => {
    let calls = 0;
    const tool = pickTool(async () => {
      calls++;
      return okResult;
    });
    await assert.rejects(() => tool.run(), /"prompt" is required and must be a string/);
    await assert.rejects(() => tool.run({ prompt: 42 }), /"prompt" is required and must be a string/);
    await assert.rejects(() => tool.run({ prompt: "" }), /"prompt" must not be empty/);
    await assert.rejects(() => tool.run({ prompt: "   \n\t" }), /"prompt" must not be blank/);
    await assert.rejects(() => tool.run({ prompt: "x".repeat(20_001) }), /"prompt" must be at most 20000 characters/);
    await assert.rejects(() => tool.run({ prompt: "Q", maxTurns: 0 }), /"maxTurns" must be a positive integer/);
    await assert.rejects(() => tool.run({ prompt: "Q", maxTurns: 1.5 }), /"maxTurns" must be a positive integer/);
    await assert.rejects(() => tool.run({ prompt: "Q", maxTurns: "3" }), /"maxTurns" must be a positive integer/);
    await assert.rejects(() => tool.run({ prompt: "Q", maxTurns: 21 }), /"maxTurns" must be between 1 and 20/);
    assert.equal(calls, 0);
  });

  it("passes the current exec signal and refuses a pre-aborted one without starting", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const tool = pickTool(async (_request, signal) => {
      seenSignal = signal;
      return okResult;
    }, controller.signal);
    await tool.run({ prompt: "Q" });
    assert.equal(seenSignal, controller.signal);

    let calls = 0;
    const aborted = new AbortController();
    aborted.abort();
    const blocked = pickTool(async () => {
      calls++;
      return okResult;
    }, aborted.signal);
    await assert.rejects(() => blocked.run({ prompt: "Q" }), /agent\.run: interrupted/);
    assert.equal(calls, 0);
  });

  it("wraps sub-agent failures as ToolErrors", async () => {
    const generic = pickTool(async () => {
      throw new Error("network down");
    });
    await assert.rejects(() => generic.run({ prompt: "Q" }), (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.equal(err.message, "agent.run: network down");
      return true;
    });
    const mapped = pickTool(async () => {
      throw new ToolError("agent.run: interrupted");
    });
    await assert.rejects(() => mapped.run({ prompt: "Q" }), /^ToolError: agent\.run: interrupted$|agent\.run: interrupted/);
  });
});
