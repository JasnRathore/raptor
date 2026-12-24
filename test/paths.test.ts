import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { runPathsCommand } from "../src/paths.js";

describe("raptor paths command", () => {
  let root: string;

  before(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-paths-test-"));
  });

  after(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  function capture(): { out: () => string; err: () => string; stdout: (text: string) => void; stderr: (text: string) => void } {
    let stdout = "";
    let stderr = "";
    return {
      out: () => stdout,
      err: () => stderr,
      stdout: (text) => {
        stdout += text;
      },
      stderr: (text) => {
        stderr += text;
      },
    };
  }

  it("prints status as JSON and reads saved executable paths", async () => {
    const userHome = path.join(root, "status-home");
    await fsp.mkdir(userHome, { recursive: true });
    const cliFile = path.join(userHome, "raptor-cli.js");
    await fsp.writeFile(cliFile, "// cli\n", "utf8");
    const io = capture();
    const set = await runPathsCommand(
      { setCli: cliFile, json: true },
      { env: {}, userHome, cwd: userHome, stdout: io.stdout, stderr: io.stderr },
    );
    assert.equal(set, 0, io.err());
    const setPayload = JSON.parse(io.out().trim()) as {
      changed: { cliPath: string | null };
      status: { savedCliPath: string | null; source: string; home: string };
    };
    assert.equal(setPayload.changed.cliPath, cliFile);
    assert.equal(setPayload.status.savedCliPath, cliFile);
    assert.equal(setPayload.status.source, "default");

    const io2 = capture();
    const show = await runPathsCommand(
      { json: true },
      { env: {}, userHome, cwd: userHome, stdout: io2.stdout, stderr: io2.stderr },
    );
    assert.equal(show, 0, io2.err());
    const status = JSON.parse(io2.out().trim()) as {
      home: string;
      configFile: string;
      source: string;
      savedCliPath: string | null;
      savedNodePath: string | null;
      overrides: { home: string | null; cli: string | null; node: string | null };
    };
    assert.equal(status.home, path.join(userHome, ".raptor"));
    assert.equal(status.configFile, path.join(userHome, ".raptor", "config.json"));
    assert.equal(status.source, "default");
    assert.equal(status.savedCliPath, cliFile);
    assert.equal(status.savedNodePath, null);
    assert.deepEqual(status.overrides, { home: null, cli: null, node: null });
  });

  it("sets and resets the data folder, CLI path and Node path", async () => {
    const userHome = path.join(root, "mutate-home");
    await fsp.mkdir(path.join(userHome, ".raptor"), { recursive: true });
    await fsp.writeFile(path.join(userHome, ".raptor", "config.json"), '{"accounts":{}}', "utf8");
    const target = path.join(userHome, "data-elsewhere");
    const io = capture();
    const moved = await runPathsCommand(
      { setData: target, json: true },
      { env: {}, userHome, cwd: userHome, stdout: io.stdout, stderr: io.stderr },
    );
    assert.equal(moved, 0, io.err());
    const movedJson = JSON.parse(io.out().trim()) as {
      changed: { data: { home: string; migrated: boolean; copiedFiles: number } };
      status: { home: string; source: string };
    };
    assert.equal(movedJson.changed.data.home, target);
    assert.equal(movedJson.changed.data.migrated, true);
    assert.equal(movedJson.changed.data.copiedFiles, 1);
    assert.equal(movedJson.status.home, target);
    assert.equal(movedJson.status.source, "custom");

    const cliFile = path.join(userHome, "custom-cli.js");
    const nodeFile = path.join(userHome, "node.exe");
    await fsp.writeFile(cliFile, "// cli\n", "utf8");
    await fsp.writeFile(nodeFile, "node", "utf8");
    const io2 = capture();
    const saved = await runPathsCommand(
      { setCli: cliFile, setNode: nodeFile, json: true },
      { env: {}, userHome, cwd: userHome, stdout: io2.stdout, stderr: io2.stderr },
    );
    assert.equal(saved, 0, io2.err());
    const savedJson = JSON.parse(io2.out().trim()) as {
      changed: { cliPath: string | null; nodePath: string | null };
      status: { savedCliPath: string | null; savedNodePath: string | null; customHome: string | null };
    };
    assert.equal(savedJson.changed.cliPath, cliFile);
    assert.equal(savedJson.changed.nodePath, nodeFile);
    assert.equal(savedJson.status.savedCliPath, cliFile);
    assert.equal(savedJson.status.savedNodePath, nodeFile);
    assert.equal(savedJson.status.customHome, target);

    // Remove the old default folder so the reset copies the custom data back.
    await fsp.rm(path.join(userHome, ".raptor"), { recursive: true, force: true });
    const io3 = capture();
    const reset = await runPathsCommand(
      { resetCli: true, resetNode: true, resetData: true, json: true },
      { env: {}, userHome, cwd: userHome, stdout: io3.stdout, stderr: io3.stderr },
    );
    assert.equal(reset, 0, io3.err());
    const resetJson = JSON.parse(io3.out().trim()) as {
      changed: { data: { home: string; migrated: boolean }; cliPath: string | null; nodePath: string | null };
      status: { home: string; source: string; savedCliPath: string | null; savedNodePath: string | null };
    };
    assert.equal(resetJson.changed.data.home, path.join(userHome, ".raptor"));
    assert.equal(resetJson.changed.data.migrated, true);
    assert.equal(resetJson.changed.cliPath, null);
    assert.equal(resetJson.changed.nodePath, null);
    assert.equal(resetJson.status.home, path.join(userHome, ".raptor"));
    assert.equal(resetJson.status.source, "default");
    assert.equal(resetJson.status.savedCliPath, null);
    assert.equal(resetJson.status.savedNodePath, null);
  });

  it("prints readable status, reports mutations and rejects conflicting flags", async () => {
    const userHome = path.join(root, "human-home");
    await fsp.mkdir(userHome, { recursive: true });
    const io = capture();
    const show = await runPathsCommand({}, { env: {}, userHome, stdout: io.stdout, stderr: io.stderr });
    assert.equal(show, 0, io.err());
    assert.match(io.out(), /Data folder:/);
    assert.match(io.out(), /source: default/);
    assert.match(io.out(), /Saved CLI path: \(not set\)/);

    const io2 = capture();
    const conflict = await runPathsCommand(
      { setData: path.join(userHome, "x"), resetData: true },
      { env: {}, userHome, stdout: io2.stdout, stderr: io2.stderr },
    );
    assert.equal(conflict, 1);
    assert.match(io2.err(), /either --set-data or --reset-data/);

    const io3 = capture();
    const missing = await runPathsCommand(
      { setCli: path.join(userHome, "missing-cli.js") },
      { env: {}, userHome, stdout: io3.stdout, stderr: io3.stderr },
    );
    assert.equal(missing, 1);
    assert.match(io3.err(), /not found/i);

    const io4 = capture();
    const blocked = await runPathsCommand(
      { setData: path.join(userHome, "blocked") },
      { env: { RAPTOR_HOME: path.join(userHome, "override") }, userHome, stdout: io4.stdout, stderr: io4.stderr },
    );
    assert.equal(blocked, 1);
    assert.match(io4.err(), /RAPTOR_HOME\/CODEMODE_HOME is set/i);
  });
});
