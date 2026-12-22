import assert from "node:assert/strict";
import { test } from "node:test";
import type { PromptReader } from "../src/input.js";
import { notificationCommands, notifyOnPrompts } from "../src/notify.js";
import { parseSession } from "../src/sessions.js";

test("a session keeps its latest permissions", () => {
  const row = (mode: string, prefixes: string[]) =>
    JSON.stringify({ type: "permissions", mode, allShell: false, allWrites: true, prefixes }) + "\n";
  assert.deepEqual(parseSession(row("edit", []) + row("ask", ["npm"])).permissions, {
    mode: "ask",
    allShell: false,
    allWrites: true,
    prefixes: ["npm"],
  });
  assert.equal(parseSession("").permissions, undefined);
});

test("prompts notify; the main prompt only after a long turn", async () => {
  const sent: string[] = [];
  let time = 0;
  const reader = { question: async () => "y" } as unknown as PromptReader;
  notifyOnPrompts(reader, (m) => sent.push(m), () => time);
  await reader.question("> ", { kind: "main" });
  time = 1_000;
  await reader.question("> ", { kind: "main" });
  assert.equal(sent.length, 0);
  await reader.question("? ", { kind: "approval" });
  time = 60_000;
  await reader.question("> ", { kind: "main" });
  assert.equal(sent.length, 2);
  assert.equal(notificationCommands("hi", "win32")[0]?.[0], "powershell.exe");
});
