import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createShellNamespace, runShellCommand } from "../src/tools/shell.js";
import { ToolError, type ToolNamespace, type ToolSpec } from "../src/tools/types.js";

function shellTool(approve: (command: string) => Promise<boolean>): ToolSpec {
  const ns: ToolNamespace = createShellNamespace({ workspaceRoot: process.cwd(), approve });
  const tool = ns.tools.find((t) => t.name === "run");
  assert.ok(tool);
  return tool;
}

describe("shell tool", () => {
  it("runShellCommand captures stdout and a zero exit code", async () => {
    const res = await runShellCommand({
      workspaceRoot: process.cwd(),
      command: 'node -e "console.log(\'hello shell\')"',
      timeoutMs: 20_000,
    });
    assert.equal(res.exitCode, 0);
    assert.match(res.stdout, /hello shell/);
    assert.equal(res.stderr, "");
    assert.equal(res.timedOut, false);
  });

  it("runShellCommand returns non-zero exits and stderr without throwing", async () => {
    const res = await runShellCommand({
      workspaceRoot: process.cwd(),
      command: 'node -e "console.error(\'oops\'); process.exit(3)"',
      timeoutMs: 20_000,
    });
    assert.equal(res.exitCode, 3);
    assert.match(res.stderr, /oops/);
  });

  it("runShellCommand kills commands that exceed the timeout", async () => {
    const startedAt = Date.now();
    const res = await runShellCommand({
      workspaceRoot: process.cwd(),
      command: 'node -e "setTimeout(() => {}, 60000)"',
      timeoutMs: 500,
    });
    assert.equal(res.timedOut, true);
    assert.ok(Date.now() - startedAt < 10_000, "should return soon after the timeout");
  });

  it("runShellCommand resolves immediately with aborted:true for an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const startedAt = Date.now();
    const res = await runShellCommand({
      workspaceRoot: process.cwd(),
      // If this ran it would create a file; it must not spawn at all.
      command: 'node -e "console.log(\'should not run\')"',
      timeoutMs: 20_000,
      signal: controller.signal,
    });
    assert.equal(res.aborted, true);
    assert.equal(res.exitCode, null);
    assert.equal(res.stdout, "");
    assert.equal(res.timedOut, false);
    assert.equal(res.durationMs, 0);
    assert.ok(Date.now() - startedAt < 1000);
  });

  it("runShellCommand kills a running command and resolves when aborted", async () => {
    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = runShellCommand({
      workspaceRoot: process.cwd(),
      command: 'node -e "setTimeout(() => {}, 60000)"',
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 150);
    const res = await pending;
    assert.equal(res.aborted, true);
    assert.equal(res.timedOut, false);
    assert.ok(Date.now() - startedAt < 10_000, "aborting should stop the command promptly");
  });

  it("shell.run refuses to start when the turn was interrupted while awaiting approval", async () => {
    const controller = new AbortController();
    const ns = createShellNamespace({
      workspaceRoot: process.cwd(),
      approve: async () => {
        controller.abort();
        return true;
      },
      getSignal: () => controller.signal,
    });
    const tool = ns.tools.find((t) => t.name === "run");
    assert.ok(tool);
    await assert.rejects(tool.run({ command: 'node -e "console.log(\'nope\')"' }), (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.match(err.message, /interrupted before the command started/);
      return true;
    });
  });

  it("strips Anthropic credentials from the environment of shell children", async () => {
    const keys = ["ANTHROPIC_API_KEY", "CLAUDE_SESSION_KEY", "CLAUDE_COOKIE"] as const;
    const previous = keys.map((k) => process.env[k]);
    for (const k of keys) process.env[k] = `secret-${k}`;
    try {
      const probe = keys.map((k) => `process.env.${k} === undefined`).join(" && ");
      const res = await runShellCommand({
        workspaceRoot: process.cwd(),
        command: `node -e "console.log(${probe} ? 'stripped' : 'leaked')"`,
        timeoutMs: 20_000,
      });
      assert.equal(res.exitCode, 0);
      assert.match(res.stdout, /stripped/);
      for (const k of keys) assert.ok(!res.stdout.includes(`secret-${k}`));
    } finally {
      keys.forEach((k, i) => {
        const value = previous[i];
        if (value === undefined) delete process.env[k];
        else process.env[k] = value;
      });
    }
  });

  it("shell.run asks for approval and refuses when denied", async () => {
    const seen: string[] = [];
    const tool = shellTool(async (command) => {
      seen.push(command);
      return false;
    });
    await assert.rejects(tool.run({ command: "echo should-not-run" }), (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.match(err.message, /did not approve/);
      return true;
    });
    assert.deepEqual(seen, ["echo should-not-run"]);
  });

  it("shell.run executes after approval and validates arguments", async () => {
    const tool = shellTool(async () => true);
    const res = (await tool.run({ command: 'node -e "console.log(40 + 2)"' })) as {
      exitCode: number;
      stdout: string;
    };
    assert.equal(res.exitCode, 0);
    assert.match(res.stdout, /42/);

    await assert.rejects(tool.run({}), /"command" is required/);
    await assert.rejects(tool.run({ command: "echo hi", timeoutMs: -1 }), /positive integer/);
  });
});
