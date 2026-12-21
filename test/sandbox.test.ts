import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runExec, type ExecTimeoutControl, type SandboxEvent } from "../src/sandbox.js";
import { ToolError, type RuntimeTools } from "../src/tools/types.js";

function mathTools(): RuntimeTools {
  return {
    math: {
      add: async (args) => {
        const { a, b } = (args ?? {}) as { a: number; b: number };
        return a + b;
      },
      fail: async () => {
        throw new ToolError("math.fail: nope");
      },
    },
  };
}

describe("sandbox exec", () => {
  it("returns only text() output, formatted for non-strings", async () => {
    const res = await runExec(
      `const sum = await tools.math.add({ a: 2, b: 3 });
       text("sum:", sum);
       text({ doubled: sum * 2, items: [1, 2] });`,
      { tools: mathTools() },
    );
    assert.equal(res.isError, false);
    assert.equal(res.hasOutput, true);
    assert.equal(res.output, 'sum: 5\n{\n  "doubled": 10,\n  "items": [\n    1,\n    2\n  ]\n}');
  });

  it("falls back to a returned value, then to console logs", async () => {
    const returned = await runExec("return { ok: true };", { tools: mathTools() });
    assert.equal(returned.output, '{\n  "ok": true\n}');

    const logged = await runExec("console.log('only logged', 7);", { tools: mathTools() });
    assert.equal(logged.output, "only logged 7");
    assert.deepEqual(logged.logs, ["only logged 7"]);
    assert.equal(logged.isError, false);
  });

  it("reports a placeholder when nothing produced output", async () => {
    const res = await runExec("const x = 1 + 1;", { tools: mathTools() });
    assert.equal(res.isError, false);
    assert.equal(res.hasOutput, false);
    assert.match(res.output, /no output/);
  });

  it("supports store()/load() across calls with a shared map", async () => {
    const store = new Map<string, unknown>();
    await runExec(`const data = await tools.math.add({ a: 1, b: 1 }); store("count", { value: data });`, {
      tools: mathTools(),
      store,
    });
    const res = await runExec(`const c = load("count"); text(c.value + 10);`, { tools: mathTools(), store });
    assert.equal(res.output, "12");

    const bad = await runExec(`store("", 1)`, { tools: mathTools(), store });
    assert.equal(bad.isError, true);
    assert.match(bad.error ?? "", /non-empty string/);
  });

  it("propagates ToolError messages to the script and to the model", async () => {
    const caught = await runExec(
      `try { await tools.math.fail(); } catch (err) { text("caught:", err.message); }`,
      { tools: mathTools() },
    );
    assert.equal(caught.isError, false);
    assert.equal(caught.output, "caught: math.fail: nope");

    const uncaught = await runExec(`await tools.math.fail();`, { tools: mathTools() });
    assert.equal(uncaught.isError, true);
    assert.equal(uncaught.error, "math.fail: nope");
  });

  it("reports script errors with name and message", async () => {
    const res = await runExec(`const o = null; text(o.missing);`, { tools: mathTools() });
    assert.equal(res.isError, true);
    assert.match(res.error ?? "", /TypeError/);
    assert.match(res.error ?? "", /missing/);
  });

  it("reports syntax errors with the real message and the line in the model's script", async () => {
    const res = await runExec(`const a = 1;\nconst b = ;\ntext(a);`, { tools: mathTools() });
    assert.equal(res.isError, true);
    assert.match(res.error ?? "", /^SyntaxError: /);
    assert.match(res.error ?? "", /line 2 of the script/);
    assert.doesNotMatch(res.error ?? "", /^exec\.js:\d+$/m);
  });

  it("keeps output produced before an error", async () => {
    const res = await runExec(`text("partial"); throw new Error("boom");`, { tools: mathTools() });
    assert.equal(res.isError, true);
    assert.equal(res.hasOutput, true);
    assert.equal(res.output, "partial");
    assert.match(res.error ?? "", /boom/);
  });

  it("enforces the wall-clock timeout on sync loops", async () => {
    const res = await runExec("while (true) {}", { tools: mathTools(), timeoutMs: 200 });
    assert.equal(res.isError, true);
    assert.match(res.error ?? "", /timed out after 200 ms/);
  });

  it("enforces the wall-clock timeout on stuck awaited calls", async () => {
    let timeouts = 0;
    const res = await runExec("await new Promise(() => {});", {
      tools: mathTools(),
      timeoutMs: 150,
      onTimeout: () => {
        timeouts++;
      },
    });
    assert.equal(res.isError, true);
    assert.match(res.error ?? "", /timed out after 150 ms/);
    assert.equal(timeouts, 1);
  });

  it("pauses the wall-clock timeout while a tool waits for the user and resumes it afterwards", async () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let control: ExecTimeoutControl | undefined;
    let timeouts = 0;
    const tools: RuntimeTools = {
      wait: {
        ask: async () => {
          control?.pause();
          await sleep(200); // four times the 50 ms budget
          control?.resume();
          return "approved";
        },
      },
    };
    const res = await runExec("text(await tools.wait.ask());", {
      tools,
      timeoutMs: 50,
      onTimeoutControl: (c) => {
        control = c;
      },
      onTimeout: () => {
        timeouts++;
      },
    });
    assert.equal(res.isError, false, res.error);
    assert.equal(res.output, "approved");
    assert.equal(timeouts, 0);
    // The handle is inert once the script has ended.
    control?.pause();
    control?.resume();
  });

  it("resumes the timeout with the time that was left after a pause", async () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let control: ExecTimeoutControl | undefined;
    let timeouts = 0;
    const tools: RuntimeTools = {
      wait: {
        stall: async () => {
          control?.pause();
          await sleep(60);
          control?.resume();
          await sleep(300); // hangs after the pause: the remaining budget runs out
        },
      },
    };
    const res = await runExec("await tools.wait.stall();", {
      tools,
      timeoutMs: 100,
      onTimeoutControl: (c) => {
        control = c;
      },
      onTimeout: () => {
        timeouts++;
      },
    });
    assert.equal(res.isError, true);
    assert.match(res.error ?? "", /timed out after 100 ms/);
    assert.equal(timeouts, 1);
  });

  it("supports nested pauses and ignores unbalanced resumes", async () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    let control: ExecTimeoutControl | undefined;
    let timeouts = 0;
    const tools: RuntimeTools = {
      wait: {
        ask: async () => {
          control?.resume(); // no pause yet: ignored
          control?.pause();
          control?.pause();
          await sleep(120);
          control?.resume(); // still paused once
          await sleep(80);
          control?.resume();
          return "ok";
        },
      },
    };
    const res = await runExec("text(await tools.wait.ask());", {
      tools,
      timeoutMs: 60,
      onTimeoutControl: (c) => {
        control = c;
      },
      onTimeout: () => {
        timeouts++;
      },
    });
    assert.equal(res.isError, false, res.error);
    assert.equal(res.output, "ok");
    assert.equal(timeouts, 0);
  });

  it("reports a timeout, not an interruption, when onTimeout aborts the script signal", async () => {
    // Like the CLI: on timeout the per-script signal is aborted to cancel
    // pending approval prompts. The result must still be a timeout error.
    const controller = new AbortController();
    let aborts = 0;
    const tools: RuntimeTools = {
      wait: {
        hang: () => new Promise(() => {}),
      },
    };
    const res = await runExec("await tools.wait.hang();", {
      tools,
      timeoutMs: 60,
      signal: controller.signal,
      onTimeout: () => {
        controller.abort();
      },
      onAbort: () => {
        aborts++;
      },
    });
    assert.equal(res.isError, true);
    assert.match(res.error ?? "", /timed out after 60 ms/);
    assert.notEqual(res.aborted, true);
    assert.equal(aborts, 0, "onAbort is not called for a timeout");
  });

  it("calls onTimeout when a synchronous loop hits the vm timeout", async () => {
    let timeouts = 0;
    const res = await runExec("while (true) {}", {
      tools: mathTools(),
      timeoutMs: 80,
      onTimeout: () => {
        timeouts++;
      },
    });
    assert.equal(res.isError, true);
    assert.match(res.error ?? "", /timed out after 80 ms/);
    assert.equal(timeouts, 1);
  });

  it("hides host globals and blocks eval", async () => {
    const res = await runExec(
      `const names = [typeof process, typeof require, typeof module, typeof globalThis.process];
       let evalResult = "allowed";
       try { eval("1 + 1"); } catch (err) { evalResult = err.name; }
       text(names.join(","), evalResult);`,
      { tools: mathTools() },
    );
    assert.equal(res.isError, false);
    assert.equal(res.output, "undefined,undefined,undefined,undefined EvalError");
  });

  it("emits observability events for tools and logs", async () => {
    const events: SandboxEvent[] = [];
    await runExec(`console.log("hi"); await tools.math.add({ a: 1, b: 2 }); await tools.math.fail().catch(() => {});`, {
      tools: mathTools(),
      onEvent: (event) => events.push(event),
    });
    assert.deepEqual(
      events.map((e) => (e.type === "log" ? `log:${e.line}` : e.type === "tool-end" ? `end:${e.name}:${e.ok}` : e.type)),
      ["log:hi", "tool-start", "end:math.add:true", "tool-start", "end:math.fail:false"],
    );
  });

  it("truncates oversized output and stashes the full text in store()", async () => {
    const store = new Map<string, unknown>();
    const full = "x".repeat(400) + "END";
    const res = await runExec(`text("x".repeat(400) + "END");`, { tools: mathTools(), maxOutputChars: 100, store });
    assert.equal(res.isError, false);
    assert.ok(res.output.startsWith("x".repeat(100)), "keeps the head of the output");
    assert.match(res.output, /output truncated: 303 more characters/);
    assert.match(res.output, /403-character output is in store\(\) under "__output_1"/);
    assert.match(res.output, /load\("__output_1"\) in a later exec script/);
    assert.equal(store.get("__output_1"), full);

    const next = await runExec(`const all = load("__output_1"); text(all.length, all.slice(-3));`, {
      tools: mathTools(),
      store,
    });
    assert.equal(next.output, "403 END");

    // A returned value (not just text()) goes through the same truncation path.
    const viaReturn = await runExec(`return "r".repeat(150);`, { tools: mathTools(), maxOutputChars: 100, store });
    assert.match(viaReturn.output, /load\("__output_2"\)/);
    assert.equal(store.get("__output_2"), "r".repeat(150));
  });

  it("picks fresh stash keys, reuses an identical stash and leaves small output unstashed", async () => {
    const store = new Map<string, unknown>();
    store.set("__output_1", "user value");
    const first = await runExec(`text("a".repeat(150));`, { tools: mathTools(), maxOutputChars: 100, store });
    assert.match(first.output, /load\("__output_2"\)/);
    assert.equal(store.get("__output_1"), "user value", "a user key is never overwritten");
    assert.equal(store.get("__output_2"), "a".repeat(150));

    const again = await runExec(`text("a".repeat(150));`, { tools: mathTools(), maxOutputChars: 100, store });
    assert.match(again.output, /load\("__output_2"\)/);
    assert.equal(store.size, 2, "an identical oversized output reuses its stash");

    const other = await runExec(`text("b".repeat(150));`, { tools: mathTools(), maxOutputChars: 100, store });
    assert.match(other.output, /load\("__output_3"\)/);
    assert.equal(store.get("__output_3"), "b".repeat(150));

    // Output produced before a thrown error is still truncated and stashed.
    const failed = await runExec(`text("e".repeat(150)); throw new Error("boom");`, {
      tools: mathTools(),
      maxOutputChars: 100,
      store,
    });
    assert.equal(failed.isError, true);
    assert.match(failed.output, /load\("__output_4"\)/);
    assert.equal(store.get("__output_4"), "e".repeat(150));

    const small = await runExec(`text("ok");`, { tools: mathTools(), maxOutputChars: 100, store });
    assert.equal(small.output, "ok");
    assert.equal(store.size, 4);
  });

  it("exposes tools.describe backed by the host describeTool callback", async () => {
    const seen: string[] = [];
    const res = await runExec(
      `const docs = tools.describe("git");
       let unavailable = "";
       try { tools.describe("nope"); } catch (err) { unavailable = err.message; }
       text(docs, "|", unavailable);`,
      {
        tools: mathTools(),
        describeTool: (name) => {
          seen.push(name);
          if (name === "git") return "declare namespace tools { namespace git { function status(): Promise<unknown>; } }";
          throw new ToolError(`tools.describe: unknown namespace or tool "${name}"`);
        },
      },
    );
    assert.equal(res.isError, false);
    assert.equal(
      res.output,
      'declare namespace tools { namespace git { function status(): Promise<unknown>; } } | tools.describe: unknown namespace or tool "nope"',
    );
    assert.deepEqual(seen, ["git", "nope"]);

    const badArg = await runExec(`tools.describe(42);`, {
      tools: mathTools(),
      describeTool: () => "x",
    });
    assert.equal(badArg.isError, true);
    assert.match(badArg.error ?? "", /tools\.describe\(name\): name must be a string/);

    const missing = await runExec(`tools.describe("git");`, { tools: mathTools() });
    assert.equal(missing.isError, true);
    assert.match(missing.error ?? "", /tools\.describe is not available in this sandbox/);
  });

  it("supports timers inside the sandbox", async () => {
    const res = await runExec(
      `const waited = await new Promise((resolve) => setTimeout(() => resolve("done"), 20)); text(waited);`,
      { tools: mathTools() },
    );
    assert.equal(res.output, "done");
  });

  it("includes args, result and error on tool-end events", async () => {
    const events: SandboxEvent[] = [];
    await runExec(
      `await tools.math.add({ a: 4, b: 6 });
       await tools.math.fail().catch(() => {});`,
      { tools: mathTools(), onEvent: (event) => events.push(event) },
    );
    const ends = events.filter((e): e is Extract<SandboxEvent, { type: "tool-end" }> => e.type === "tool-end");
    assert.equal(ends.length, 2);
    // The args object is allocated inside the vm realm, so compare as plain JSON.
    assert.deepEqual(JSON.parse(JSON.stringify(ends[0].args)), { a: 4, b: 6 });
    assert.equal(ends[0].ok, true);
    assert.equal(ends[0].result, 10);
    assert.equal(ends[0].error, undefined);
    assert.equal(ends[1].args, undefined);
    assert.equal(ends[1].ok, false);
    assert.equal(ends[1].error, "math.fail: nope");
    assert.equal(ends[1].result, undefined);
  });

  it("returns an interrupted result when aborted mid-script", async () => {
    const controller = new AbortController();
    let aborts = 0;
    const events: SandboxEvent[] = [];
    const pending = runExec(
      `text("before");
       await new Promise(() => {});
       text("after");`,
      {
        tools: mathTools(),
        signal: controller.signal,
        onAbort: () => {
          aborts++;
        },
        onEvent: (event) => events.push(event),
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const res = await pending;
    assert.equal(res.isError, true);
    assert.equal(res.aborted, true);
    assert.equal(res.error, "Interrupted.");
    assert.equal(res.hasOutput, true);
    assert.equal(res.output, "before");
    assert.equal(aborts, 1);
  });

  it("skips the script entirely when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    let aborts = 0;
    const events: SandboxEvent[] = [];
    const res = await runExec(`console.log("should not run"); text("nope");`, {
      tools: mathTools(),
      signal: controller.signal,
      onAbort: () => {
        aborts++;
      },
      onEvent: (event) => events.push(event),
    });
    assert.equal(res.isError, true);
    assert.equal(res.aborted, true);
    assert.equal(res.error, "Interrupted.");
    assert.equal(res.output, "");
    assert.equal(res.durationMs, 0);
    assert.equal(aborts, 1);
    assert.deepEqual(events, []);
  });

  it("does not start new tools or emit events after an abort closes the run", async () => {
    const controller = new AbortController();
    let toolCalls = 0;
    const tools: RuntimeTools = {
      slow: {
        wait: async () => {
          toolCalls++;
          controller.abort();
          // The script keeps going after the awaited call settles, but the run is closed.
          await new Promise((resolve) => setTimeout(resolve, 5));
          return "late";
        },
        after: async () => {
          toolCalls++;
          return "should never happen";
        },
      },
    };
    const events: SandboxEvent[] = [];
    const res = await runExec(
      `await tools.slow.wait();
       try { await tools.slow.after(); } catch (err) { console.log("caught", err.message); }
       console.log("late log");`,
      { tools, signal: controller.signal, onEvent: (event) => events.push(event), timeoutMs: 500 },
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(res.aborted, true);
    assert.equal(res.error, "Interrupted.");
    assert.equal(toolCalls, 1, "a tool requested after the abort must not run");
    assert.ok(
      events.every((e) => !(e.type === "log" && e.line.includes("late log"))),
      "logs after the abort are ignored",
    );
    assert.ok(
      events.every((e) => !(e.type === "tool-start" && e.name === "slow.after")),
      "no tool-start after the abort",
    );
  });
});
