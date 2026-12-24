import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MIN_BUN_VERSION,
  MIN_NODE_VERSION,
  TUI_FALLBACK_HINT,
  TUI_FFI_FLAG,
  TUI_REEXEC_ENV,
  TUI_STANDALONE_HINT,
  checkRuntimeSupport,
  compareVersions,
  detectRuntime,
  ensureTuiRuntime,
  findBun,
  parseVersion,
  planTuiLaunch,
  versionAtLeast,
  type SpawnLike,
  type SpawnOptions,
  type SpawnResult,
} from "../src/tui-runtime.js";

interface SpawnCall {
  command: string;
  args: string[];
  options: SpawnOptions;
}

function fakeSpawn(handler: (call: SpawnCall) => SpawnResult): { spawn: SpawnLike; calls: SpawnCall[] } {
  const calls: SpawnCall[] = [];
  const spawn: SpawnLike = (command, args, options) => {
    const call = { command, args: [...args], options };
    calls.push(call);
    return handler(call);
  };
  return { spawn, calls };
}

describe("version helpers", () => {
  it("parses versions with prefixes/suffixes and missing patch numbers", () => {
    assert.deepEqual(parseVersion("25.2.1"), [25, 2, 1]);
    assert.deepEqual(parseVersion("v1.4"), [1, 4, 0]);
    assert.deepEqual(parseVersion("bun 1.3.14-canary.1"), [1, 3, 14]);
    assert.equal(parseVersion("unknown"), null);
  });

  it("compares versions numerically by major/minor/patch", () => {
    assert.ok(compareVersions("1.3.14", "1.3.13") > 0);
    assert.ok(compareVersions("1.10.0", "1.9.9") > 0);
    assert.equal(compareVersions("1.3.14", "1.3.14"), 0);
    assert.equal(compareVersions("bad", "bad"), 0);
    assert.ok(compareVersions("bad", "1.0.0") < 0);
    assert.ok(compareVersions("1.0.0", "bad") > 0);
    assert.equal(versionAtLeast("1.3.14", MIN_BUN_VERSION), true);
    assert.equal(versionAtLeast("1.3.13", MIN_BUN_VERSION), false);
    assert.equal(versionAtLeast("26.4.0", MIN_NODE_VERSION), true);
    assert.equal(versionAtLeast("26.3.9", MIN_NODE_VERSION), false);
  });
});

describe("detectRuntime", () => {
  it("reports Bun without needing the FFI flag", () => {
    assert.deepEqual(detectRuntime({ bunVersion: "1.4.4", nodeVersion: "25.2.1", execArgv: [], env: {} }), {
      runtime: "bun",
      version: "1.4.4",
      ffi: false,
    });
  });

  it("treats an empty bunVersion override as Node and detects FFI from execArgv or NODE_OPTIONS", () => {
    assert.deepEqual(detectRuntime({ bunVersion: "", nodeVersion: "26.4.0", execArgv: [], env: {} }), {
      runtime: "node",
      version: "26.4.0",
      ffi: false,
    });
    assert.deepEqual(detectRuntime({ bunVersion: "", nodeVersion: "26.4.0", execArgv: [TUI_FFI_FLAG], env: {} }), {
      runtime: "node",
      version: "26.4.0",
      ffi: true,
    });
    assert.deepEqual(
      detectRuntime({ bunVersion: "", nodeVersion: "26.4.0", execArgv: [], env: { NODE_OPTIONS: "--trace-warnings " + TUI_FFI_FLAG } }),
      { runtime: "node", version: "26.4.0", ffi: true },
    );
    assert.deepEqual(detectRuntime({ bunVersion: "", nodeVersion: "26.4.0", execArgv: [], env: { NODE_OPTIONS: "   " } }), {
      runtime: "node",
      version: "26.4.0",
      ffi: false,
    });
  });
});

describe("checkRuntimeSupport", () => {
  it("accepts Bun >= 1.3.14 and rejects older Bun with the minimum version", () => {
    assert.deepEqual(checkRuntimeSupport({ runtime: "bun", version: "1.3.14", ffi: false }), { supported: true, reason: "" });
    assert.equal(checkRuntimeSupport({ runtime: "bun", version: "1.4.4", ffi: false }).supported, true);
    const old = checkRuntimeSupport({ runtime: "bun", version: "1.2.0", ffi: false });
    assert.equal(old.supported, false);
    assert.match(old.reason, /Bun 1\.2\.0/);
    assert.match(old.reason, /1\.3\.14/);
  });

  it("requires Node >= 26.4.0 and the FFI flag", () => {
    assert.equal(checkRuntimeSupport({ runtime: "node", version: "26.4.0", ffi: true }).supported, true);
    assert.equal(checkRuntimeSupport({ runtime: "node", version: "27.0.0", ffi: true }).supported, true);
    const oldNode = checkRuntimeSupport({ runtime: "node", version: "25.2.1", ffi: true });
    assert.equal(oldNode.supported, false);
    assert.match(oldNode.reason, /Node 25\.2\.1/);
    assert.match(oldNode.reason, /Bun >= 1\.3\.14/);
    const noFfi = checkRuntimeSupport({ runtime: "node", version: "26.4.0", ffi: false });
    assert.equal(noFfi.supported, false);
    assert.match(noFfi.reason, /--experimental-ffi/);
  });

  it("rejects unknown runtimes", () => {
    assert.equal(checkRuntimeSupport({ runtime: "unknown", version: "1.0.0", ffi: false }).supported, false);
  });
});

describe("findBun", () => {
  it("finds bun on PATH and returns its version", () => {
    const { spawn, calls } = fakeSpawn(({ command }) =>
      command === "bun" ? { status: 0, stdout: "1.4.4\n", stderr: "", signal: null } : { status: null, stdout: "", stderr: "", error: new Error("not found"), signal: null },
    );
    assert.deepEqual(findBun({}, spawn), { command: "bun", version: "1.4.4" });
    assert.deepEqual(calls.map((c) => [c.command, c.args]), [["bun", ["--version"]]]);
  });

  it("tries RAPTOR_BUN first and falls back to bun on PATH", () => {
    const { spawn, calls } = fakeSpawn(({ command }) => {
      if (command === "C:\\custom\\bun.exe") return { status: 1, stdout: "", stderr: "boom", signal: null };
      if (command === "bun") return { status: 0, stdout: "", stderr: "1.5.0\n", signal: null };
      return { status: null, stdout: "", stderr: "", error: new Error("unexpected"), signal: null };
    });
    assert.deepEqual(findBun({ RAPTOR_BUN: "C:\\custom\\bun.exe" }, spawn), { command: "bun", version: "1.5.0" });
    assert.deepEqual(calls.map((c) => c.command), ["C:\\custom\\bun.exe", "bun"]);
  });

  it("skips old, failing, unparsable and throwing candidates and returns null when none work", () => {
    const old = findBun({}, fakeSpawn(() => ({ status: 0, stdout: "1.3.13\n", stderr: "", signal: null })).spawn);
    assert.equal(old, null);
    const missing = findBun({}, fakeSpawn(() => ({ status: null, stdout: "", stderr: "", error: new Error("ENOENT"), signal: null })).spawn);
    assert.equal(missing, null);
    const garbage = findBun({}, fakeSpawn(() => ({ status: 0, stdout: "hello", stderr: "", signal: null })).spawn);
    assert.equal(garbage, null);
    const throwing = findBun({}, () => {
      throw new Error("spawn failed");
    });
    assert.equal(throwing, null);
  });

  it("does not query RAPTOR_BUN twice when it is literally bun", () => {
    const { spawn, calls } = fakeSpawn(() => ({ status: 0, stdout: "1.4.4", stderr: "", signal: null }));
    assert.deepEqual(findBun({ RAPTOR_BUN: " bun " }, spawn), { command: "bun", version: "1.4.4" });
    assert.equal(calls.length, 1);
  });
});

describe("planTuiLaunch", () => {
  const baseInput = {
    info: { runtime: "node" as const, version: "25.2.1", ffi: false },
    execPath: "C:\\Program Files\\nodejs\\node.exe",
    entry: "dist/cli.js",
    args: ["--tui"],
    env: { EXISTING: "1" },
    bun: null as string | null,
    reexecAlready: false,
  };

  it("runs directly when the current runtime is supported", () => {
    assert.deepEqual(planTuiLaunch({ ...baseInput, info: { runtime: "bun", version: "1.4.4", ffi: false } }), { kind: "run" });
    assert.deepEqual(planTuiLaunch({ ...baseInput, info: { runtime: "node", version: "26.4.0", ffi: true } }), { kind: "run" });
  });

  it("relaunches under Bun when Node is too old and Bun is available", () => {
    const plan = planTuiLaunch({ ...baseInput, bun: "D:\\bun\\bun.exe" });
    assert.deepEqual(plan, {
      kind: "reexec",
      command: "D:\\bun\\bun.exe",
      args: ["dist/cli.js", "--tui"],
      env: { EXISTING: "1", [TUI_REEXEC_ENV]: "1" },
    });
  });

  it("relaunches Node >= 26.4 with --experimental-ffi before falling back to Bun", () => {
    const plan = planTuiLaunch({
      ...baseInput,
      info: { runtime: "node", version: "26.4.0", ffi: false },
      args: ["--tui", "--model", "x"],
      bun: "bun",
    });
    assert.deepEqual(plan, {
      kind: "reexec",
      command: baseInput.execPath,
      args: ["--experimental-ffi", "dist/cli.js", "--tui", "--model", "x"],
      env: { EXISTING: "1", [TUI_REEXEC_ENV]: "1" },
    });
  });

  it("falls back with a reason when no supported runtime is available", () => {
    const plan = planTuiLaunch(baseInput);
    assert.equal(plan.kind, "fallback");
    if (plan.kind === "fallback") assert.match(plan.reason, /Node 25\.2\.1/);
  });

  it("never relaunches twice or without an entry script", () => {
    const already = planTuiLaunch({ ...baseInput, bun: "bun", reexecAlready: true });
    assert.equal(already.kind, "fallback");
    if (already.kind === "fallback") assert.match(already.reason, /already relaunched once/);
    const noEntry = planTuiLaunch({ ...baseInput, bun: "bun", entry: "" });
    assert.equal(noEntry.kind, "fallback");
    if (noEntry.kind === "fallback") assert.match(noEntry.reason, /entry script is unknown/);
  });

  it("falls back instead of relaunching a standalone executable", () => {
    const plan = planTuiLaunch({
      ...baseInput,
      info: { runtime: "node", version: "26.4.0", ffi: true },
      bun: "bun",
      standalone: true,
    });
    assert.equal(plan.kind, "fallback");
    if (plan.kind === "fallback") assert.match(plan.reason, /standalone/);
  });
});

describe("ensureTuiRuntime", () => {
  it("returns run without spawning when the current runtime is supported", () => {
    const { spawn, calls } = fakeSpawn(() => ({ status: 0, stdout: "", stderr: "", signal: null }));
    const outcome = ensureTuiRuntime({ detect: { bunVersion: "1.4.4" }, spawn });
    assert.deepEqual(outcome, { kind: "run" });
    assert.equal(calls.length, 0);
  });

  it("relaunches under Bun with inherited stdio and reports its exit status", () => {
    const { spawn, calls } = fakeSpawn(({ args }) => {
      if (args[0] === "--version") return { status: 0, stdout: "1.4.4\n", stderr: "", signal: null };
      return { status: 7, stdout: null, stderr: null, signal: null };
    });
    const outcome = ensureTuiRuntime({
      detect: { bunVersion: "", nodeVersion: "25.2.1", execArgv: [], env: {} },
      env: { EXISTING: "1" },
      argv: ["--tui", "--mode", "plan"],
      execPath: "node",
      entry: "dist/cli.js",
      spawn,
    });
    assert.deepEqual(outcome, { kind: "relaunched", status: 7 });
    assert.equal(calls.length, 2);
    const reexec = calls[1]!;
    assert.equal(reexec.command, "bun");
    assert.deepEqual(reexec.args, ["dist/cli.js", "--tui", "--mode", "plan"]);
    assert.equal(reexec.options.stdio, "inherit");
    assert.equal(reexec.options.env?.["EXISTING"], "1");
    assert.equal(reexec.options.env?.[TUI_REEXEC_ENV], "1");
    assert.equal(reexec.options.windowsHide, false);
  });

  it("maps a signal-killed child to a non-zero status", () => {
    const { spawn } = fakeSpawn(({ args }) =>
      args[0] === "--version"
        ? { status: 0, stdout: "1.4.4", stderr: "", signal: null }
        : { status: null, stdout: null, stderr: null, signal: "SIGTERM" },
    );
    const outcome = ensureTuiRuntime({
      detect: { bunVersion: "", nodeVersion: "25.2.1", execArgv: [], env: {} },
      env: {},
      argv: ["--tui"],
      entry: "dist/cli.js",
      spawn,
    });
    assert.deepEqual(outcome, { kind: "relaunched", status: 1 });
  });

  it("falls back with the hint when Bun is missing or the relaunch fails", () => {
    const noBun = fakeSpawn(() => ({ status: null, stdout: "", stderr: "", error: new Error("ENOENT"), signal: null }));
    const outcome = ensureTuiRuntime({
      detect: { bunVersion: "", nodeVersion: "25.2.1", execArgv: [], env: {} },
      env: {},
      argv: ["--tui"],
      entry: "dist/cli.js",
      spawn: noBun.spawn,
    });
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind === "fallback") {
      assert.match(outcome.reason, /Node 25\.2\.1/);
      assert.equal(outcome.hint, TUI_FALLBACK_HINT);
    }

    const failingBun = fakeSpawn(({ args }) => {
      if (args[0] === "--version") return { status: 0, stdout: "1.4.4", stderr: "", signal: null };
      return { status: null, stdout: null, stderr: null, error: new Error("access denied"), signal: null };
    });
    const failed = ensureTuiRuntime({
      detect: { bunVersion: "", nodeVersion: "25.2.1", execArgv: [], env: {} },
      env: {},
      argv: ["--tui"],
      entry: "dist/cli.js",
      spawn: failingBun.spawn,
    });
    assert.equal(failed.kind, "fallback");
    if (failed.kind === "fallback") assert.match(failed.reason, /access denied/);
  });

  it("falls back with the standalone hint and does not probe Bun", () => {
    const { spawn, calls } = fakeSpawn(() => ({ status: 0, stdout: "1.4.4", stderr: "", signal: null }));
    const outcome = ensureTuiRuntime({
      detect: { bunVersion: "", nodeVersion: "26.4.0", execArgv: ["--experimental-ffi"], env: {} },
      env: {},
      argv: ["--tui"],
      standalone: true,
      spawn,
    });
    assert.equal(outcome.kind, "fallback");
    if (outcome.kind === "fallback") {
      assert.match(outcome.reason, /standalone/);
      assert.equal(outcome.hint, TUI_STANDALONE_HINT);
    }
    assert.equal(calls.length, 0);
  });

  it("does not relaunch when the re-exec marker is already set", () => {
    const { spawn, calls } = fakeSpawn(({ args }) =>
      args[0] === "--version" ? { status: 0, stdout: "1.4.4", stderr: "", signal: null } : { status: 0, stdout: null, stderr: null, signal: null },
    );
    const outcome = ensureTuiRuntime({
      detect: { bunVersion: "", nodeVersion: "25.2.1", execArgv: [], env: {} },
      env: { [TUI_REEXEC_ENV]: "1" },
      argv: ["--tui"],
      entry: "dist/cli.js",
      spawn,
    });
    assert.equal(outcome.kind, "fallback");
    assert.equal(calls.length, 1, "only the bun --version probe runs");
    if (outcome.kind === "fallback") assert.match(outcome.reason, /already relaunched once/);
  });
});
