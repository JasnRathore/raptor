import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { ClaudeWebError } from "../src/claude-web.js";
import { LineReader } from "../src/input.js";
import { limitResetAt } from "../src/limits.js";
import { PICKER_ROWS, pickerLines, pickerStep } from "../src/picker.js";
import { parseSession } from "../src/sessions.js";
import { SnapshotStore } from "../src/snapshots.js";

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 60));

test("the reset time comes from Retry-After, the error body or an exhausted window", () => {
  const limit = (extra: { retryAfterMs?: number; detail?: string } = {}) => new ClaudeWebError("rate_limit", "limit", extra);
  assert.equal(limitResetAt(limit({ retryAfterMs: 5000 }), null, 1000), 6000);
  const body = JSON.stringify({ error: { message: JSON.stringify({ resetsAt: 1900000000 }) } });
  assert.equal(limitResetAt(limit({ detail: body }), null, 1000), 1900000000000);
  const usage = {
    withinLimit: false,
    resetsAt: null,
    windows: [
      { key: "5h", label: "5-hour limit", utilizationPercent: 100, resetsAtMs: 9000 },
      { key: "7d", label: "7-day limit", utilizationPercent: 40, resetsAtMs: 99000 },
    ],
  };
  assert.equal(limitResetAt(limit(), usage, 1000), 9000);
  assert.equal(limitResetAt(limit(), null, 1000), null);
  assert.equal(limitResetAt(new ClaudeWebError("network", "x"), usage, 1000), null);
});

test("the list wraps around and keeps the selection in view", () => {
  assert.equal(pickerStep(0, "up", 3), 2);
  assert.equal(pickerStep(2, "down", 3), 0);
  const items = Array.from({ length: 30 }, (_, i) => "item " + i);
  const lines = pickerLines("Pick", items, 25, 80);
  assert.equal(lines.length, PICKER_ROWS + 2);
  assert.ok(lines.includes("› item 25"));
});

test("arrow keys choose an item and Esc cancels", async () => {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (on: boolean) => void };
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new PassThrough() as PassThrough & { isTTY?: boolean };
  output.isTTY = true;
  output.resume();
  const reader = new LineReader({ input, output });
  const chosen = reader.pick("Pick", ["a", "b", "c"]);
  input.write("\x1b[B");
  input.write("\x1b[B");
  input.write("\r");
  assert.equal(await chosen, 2);
  const cancelled = reader.pick("Pick", ["a", "b"]);
  input.write("\x1b");
  await tick();
  assert.equal(await cancelled, null);
  assert.equal(reader.typedAhead, "");
  reader.close();
});

test("a rewound exchange is dropped when the session is loaded", () => {
  const events = [
    { type: "exchange", user: "one", assistant: "1" },
    { type: "exchange", user: "two", assistant: "2" },
    { type: "rewind", dropped: 1 },
  ];
  const parsed = parseSession(events.map((e) => JSON.stringify(e)).join("\n"));
  assert.deepEqual(parsed.exchanges.map((e) => e.user), ["one"]);
});

test("restore puts the files back to an earlier snapshot", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cm-rewind-"));
  const workspaceRoot = path.join(root, "ws");
  await fsp.mkdir(workspaceRoot);
  const file = path.join(workspaceRoot, "a.txt");
  await fsp.writeFile(file, "first");
  const store = await SnapshotStore.open({ workspaceRoot, home: path.join(root, "home") });
  await store.capture("start");
  const seq = store.currentSeq as number;
  await fsp.writeFile(file, "second version");
  await store.capture("next");
  await fsp.writeFile(file, "third version, longer");
  await store.capture("last");
  assert.equal((await store.restore(seq)).ok, true);
  assert.equal(await fsp.readFile(file, "utf8"), "first");
  await fsp.rm(root, { recursive: true, force: true });
});
