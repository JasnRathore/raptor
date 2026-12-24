import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import {
  cliCommand,
  cliExecArgs,
  cliRuntime,
  cliRuntimeFromEntry,
  isStandaloneExecutable,
  moduleFileUrl,
  sameExecutablePath,
} from "../src/cli-runtime.js";
import { daemonMatches, type DaemonInfo } from "../src/daemon.js";

const info = (overrides: Partial<DaemonInfo> = {}): DaemonInfo => ({
  protocol: 1,
  pid: 1234,
  port: 4567,
  token: "test-token",
  startedAt: "2026-12-24T00:00:00Z",
  ...overrides,
});

describe("CLI runtime", () => {
  it("runs Node mode as node <entry> <args>", () => {
    const execPath = path.resolve("tools", "node.exe");
    const entry = path.resolve("dist", "cli.js");
    const runtime = cliRuntime({ standalone: false, execPath, argv: [execPath, entry, "--version"] });
    assert.deepEqual(runtime, { mode: "node", entry, command: execPath });
    assert.deepEqual(cliExecArgs(["--daemon", "--bridge"], runtime), [entry, "--daemon", "--bridge"]);
    assert.deepEqual(cliCommand(["--client"], runtime), {
      command: execPath,
      args: [entry, "--client"],
    });
  });

  it("runs standalone mode as the executable <args> without a script argument", () => {
    const execPath = path.resolve("app", "raptor-cli.exe");
    const runtime = cliRuntime({
      standalone: true,
      execPath,
      argv: [execPath, execPath, "--daemon"],
    });
    assert.deepEqual(runtime, { mode: "standalone", entry: execPath, command: execPath });
    assert.deepEqual(cliExecArgs(["--daemon", "--bridge"], runtime), ["--daemon", "--bridge"]);
    assert.deepEqual(cliCommand(["--client"], runtime), { command: execPath, args: ["--client"] });
  });

  it("uses an explicit Node entry but keeps the standalone executable for standalone mode", () => {
    const execPath = path.resolve("tools", "node.exe");
    const entry = path.resolve("custom", "cli.js");
    const node = cliRuntimeFromEntry("custom/cli.js", {
      standalone: false,
      execPath,
      argv: [execPath, path.resolve("dist", "cli.js")],
    });
    assert.equal(node.entry, entry);
    const standalone = cliRuntimeFromEntry("ignored.js", {
      standalone: true,
      execPath,
      argv: [execPath, execPath],
    });
    assert.deepEqual(standalone, { mode: "standalone", entry: execPath, command: execPath });
  });

  it("compares Windows executable paths case-insensitively", () => {
    const upper = path.resolve("Tools", "Raptor.exe");
    const lower = path.resolve("tools", "raptor.exe");
    assert.equal(sameExecutablePath(upper, lower, "win32"), true);
    assert.equal(sameExecutablePath(path.resolve("tools", "a.exe"), path.resolve("tools", "b.exe"), "win32"), false);
    assert.equal(sameExecutablePath(path.resolve("tools", "Raptor.exe"), path.resolve("tools", "raptor.exe"), "linux"), false);
  });

  it("reports module URL and standalone detection for plain Node", () => {
    assert.equal(isStandaloneExecutable(), false);
    const url = moduleFileUrl();
    assert.ok(url !== null && url.startsWith("file:"));
  });
});

describe("daemon runtime metadata matching", () => {
  it("matches only daemons started by the same CLI mode and entry", () => {
    const runtime = { mode: "standalone" as const, entry: path.resolve("app", "raptor-cli.exe") };
    assert.equal(daemonMatches(info({ runtime: "standalone", entry: runtime.entry }), runtime, "linux"), true);
    assert.equal(daemonMatches(info({ runtime: "node", entry: runtime.entry }), runtime, "linux"), false);
    assert.equal(
      daemonMatches(info({ runtime: "standalone", entry: path.resolve("app", "other.exe") }), runtime, "linux"),
      false,
    );
    assert.equal(daemonMatches(info(), runtime, "linux"), false, "older daemon files have no runtime metadata");
    const nodeRuntime = { mode: "node" as const, entry: path.resolve("dist", "cli.js") };
    assert.equal(daemonMatches(info({ runtime: "node", entry: nodeRuntime.entry }), nodeRuntime, "linux"), true);
  });
});
