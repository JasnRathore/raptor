import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WriteRequest } from "../src/approval.js";
import { EFFORT_LEVELS, effortNotice, effortNote, parseEffort } from "../src/effort.js";
import {
  MODE_NAMES,
  applyPermissions,
  describeMode,
  describeWrite,
  modeNotice,
  parseMode,
  type PermissionMode,
} from "../src/permissions.js";
import type { RuntimeTools } from "../src/tools/types.js";

function fakeTools(calls: string[]): RuntimeTools {
  const make = (name: string) => async (args?: unknown) => {
    calls.push(name);
    return { name, args };
  };
  return {
    fs: { readFile: make("fs.readFile"), writeFile: make("fs.writeFile"), editFile: make("fs.editFile"), listDir: make("fs.listDir") },
    shell: { run: make("shell.run") },
  };
}

function harness(initial: PermissionMode, answer: boolean) {
  const calls: string[] = [];
  const asked: WriteRequest[] = [];
  let mode = initial;
  const tools = applyPermissions(fakeTools(calls), {
    getMode: () => mode,
    approveWrite: async (req) => {
      asked.push(req);
      return answer;
    },
  });
  return { tools, calls, asked, setMode: (m: PermissionMode) => (mode = m) };
}

describe("parseMode", () => {
  it("accepts the four modes and a few aliases, case-insensitively", () => {
    assert.deepEqual(MODE_NAMES, ["plan", "ask", "edit", "auto"]);
    assert.equal(parseMode("PLAN"), "plan");
    assert.equal(parseMode(" read-only "), "plan");
    assert.equal(parseMode("default"), "edit");
    assert.equal(parseMode("auto"), "auto");
    assert.equal(parseMode("constructor"), null);
    assert.equal(parseMode("yolo"), null);
    assert.equal(parseMode(""), null);
  });

  it("describes every mode", () => {
    for (const mode of MODE_NAMES) {
      assert.match(describeMode(mode), new RegExp("^Permission mode: " + mode + "\\. "));
      assert.match(modeNotice(mode), new RegExp("^\\[freecode\\] Permission mode changed to " + mode + "\\. "));
    }
  });
});

describe("applyPermissions", () => {
  it("plan mode allows reads and blocks writes and shell without calling them", async () => {
    const h = harness("plan", true);
    await h.tools["fs"]!["readFile"]!({ path: "a" });
    await h.tools["fs"]!["listDir"]!({});
    await assert.rejects(() => h.tools["fs"]!["writeFile"]!({ path: "a", content: "x" }), /permission mode is "plan"/);
    await assert.rejects(() => h.tools["fs"]!["editFile"]!({ path: "a", oldString: "x", newString: "y" }), /disabled/);
    await assert.rejects(() => h.tools["shell"]!["run"]!({ command: "ls" }), /shell\.run is disabled/);
    assert.deepEqual(h.calls, ["fs.readFile", "fs.listDir"]);
    assert.equal(h.asked.length, 0);
  });

  it("ask mode asks before every write and edit, and runs them only when approved", async () => {
    const yes = harness("ask", true);
    await yes.tools["fs"]!["writeFile"]!({ path: "a.txt", content: "hi" });
    await yes.tools["fs"]!["editFile"]!({ path: "a.txt", oldString: "hi", newString: "ho" });
    await yes.tools["fs"]!["readFile"]!({ path: "a.txt" });
    assert.deepEqual(yes.calls, ["fs.writeFile", "fs.editFile", "fs.readFile"]);
    assert.deepEqual(yes.asked.map((a) => a.tool), ["fs.writeFile", "fs.editFile"]);

    const no = harness("ask", false);
    await assert.rejects(() => no.tools["fs"]!["writeFile"]!({ path: "a.txt", content: "hi" }), /denied by the user/);
    assert.deepEqual(no.calls, []);
    await no.tools["fs"]!["readFile"]!({ path: "a.txt" });
    assert.deepEqual(no.calls, ["fs.readFile"]);
  });

  it("does not gate shell itself outside plan mode (the shell approver does)", async () => {
    for (const mode of ["ask", "edit", "auto"] as const) {
      const h = harness(mode, false);
      await h.tools["shell"]!["run"]!({ command: "ls" });
      assert.deepEqual(h.calls, ["shell.run"], mode);
    }
  });

  it("edit and auto modes apply writes without asking", async () => {
    for (const mode of ["edit", "auto"] as const) {
      const h = harness(mode, false);
      await h.tools["fs"]!["writeFile"]!({ path: "a", content: "x" });
      assert.deepEqual(h.calls, ["fs.writeFile"]);
      assert.equal(h.asked.length, 0);
    }
  });

  it("checks the mode on every call, so a switch takes effect immediately", async () => {
    const h = harness("edit", true);
    await h.tools["fs"]!["writeFile"]!({ path: "a", content: "x" });
    h.setMode("plan");
    await assert.rejects(() => h.tools["fs"]!["writeFile"]!({ path: "a", content: "x" }), /disabled/);
    h.setMode("ask");
    await h.tools["fs"]!["writeFile"]!({ path: "a", content: "x" });
    assert.deepEqual(h.calls, ["fs.writeFile", "fs.writeFile"]);
    assert.equal(h.asked.length, 1);
  });
});

describe("describeWrite", () => {
  it("shows removed and added lines for edits and clips long ones", () => {
    const req = describeWrite("fs.editFile", { path: "src/a.ts", oldString: "a\nb", newString: "c", replaceAll: true });
    assert.equal(req.path, "src/a.ts");
    assert.deepEqual(req.preview, ["(replaces every occurrence)", "- a", "- b", "+ c"]);
    const long = describeWrite("fs.editFile", { path: "p", oldString: "x".repeat(400), newString: Array.from({ length: 15 }, (_, i) => "l" + i).join("\n") });
    assert.ok(long.preview[0]!.endsWith("\u2026"));
    assert.ok(long.preview.some((l) => l === "+ \u2026 (5 more lines)"));
  });

  it("summarises a write with line and byte counts", () => {
    const req = describeWrite("fs.writeFile", { path: "n.txt", content: "one\ntwo\n" });
    assert.match(req.preview[0]!, /3 lines, 8 bytes/);
    assert.equal(req.preview[1], "+ one");
    assert.equal(describeWrite("fs.writeFile", { path: "e", content: "" }).preview[0], "creates or overwrites the file: 0 lines, 0 bytes");
  });

  it("tolerates malformed arguments", () => {
    assert.equal(describeWrite("fs.editFile", null).path, "(unknown path)");
    assert.equal(describeWrite("fs.writeFile", { path: 5 }).path, "(unknown path)");
  });
});

describe("effort", () => {
  it("parses levels and aliases", () => {
    assert.deepEqual(EFFORT_LEVELS, ["low", "medium", "high"]);
    assert.equal(parseEffort("HIGH"), "high");
    assert.equal(parseEffort("min"), "low");
    assert.equal(parseEffort("default"), "medium");
    assert.equal(parseEffort("toString"), null);
    assert.equal(parseEffort("extreme"), null);
  });

  it("builds notes and notices for every level", () => {
    for (const level of EFFORT_LEVELS) {
      assert.match(effortNote(level), new RegExp("^Effort: " + level + "\\. "));
      assert.match(effortNotice(level), new RegExp("^\\[freecode\\] Effort changed to " + level + "\\. "));
    }
  });
});
