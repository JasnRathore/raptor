import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createCompleter } from "../src/completion.js";
import { LineReader } from "../src/input.js";

async function workspace(): Promise<string> {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "freecode-complete-"));
  await fsp.mkdir(path.join(root, "src"));
  await fsp.mkdir(path.join(root, "node_modules"));
  for (const file of ["src/agent.ts", "src/approval.ts", "my notes.md", ".env"]) await fsp.writeFile(path.join(root, file), "x");
  return root;
}

test("completes commands and @files without leaving the workspace", async () => {
  const root = await workspace();
  const complete = createCompleter({ workspaceRoot: root, commands: () => ["mode", "model", "models", "help"] });
  assert.deepEqual(complete("/he"), { line: "/help ", candidates: [] });
  assert.deepEqual(complete("/mo"), { line: "/mode", candidates: ["/mode", "/model", "/models"] });
  assert.equal(complete("see @sr")?.line, "see @src/");
  assert.equal(complete("see @src/ag")?.line, "see @src/agent.ts ");
  assert.equal(complete("@src/a")?.candidates.length, 2);
  assert.equal(complete("@my")?.line, '@"my notes.md" ');
  for (const line of ["hello", "/help me", "a@b", "@../", "@nothing"]) assert.equal(complete(line), null, line);
  assert.ok(!complete("@")?.candidates.some((c) => c === "node_modules/" || c === ".env"));
  await fsp.rm(root, { recursive: true, force: true });
});

test("@file suggestions are fuzzy and work at the caret", async () => {
  const root = await workspace();
  const complete = createCompleter({ workspaceRoot: root, commands: () => [] });
  assert.equal(complete("@apvl")?.line, "@src/approval.ts ");
  assert.equal(complete("@agent#2-4")?.line, "@src/agent.ts#2-4 ");
  const middle = complete("see @agt please", 8);
  assert.equal(middle?.line, "see @src/agent.ts please");
  assert.equal(middle?.cursor, "see @src/agent.ts ".length);
  assert.equal(complete("@agt", 2), null);
  await fsp.rm(root, { recursive: true, force: true });
});

test("Tab and Shift+Tab work in the terminal prompt and pasted tabs survive", async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => {} });
  const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
  output.resume();
  const reader = new LineReader({ input, output });
  let cycled = 0;
  reader.completer = (line) => (line === "/he" ? { line: "/help ", candidates: [] } : null);
  reader.onCycleMode = () => cycled++;
  const answer = reader.question("> ", { kind: "main" });
  input.write("/he");
  input.write("\t");
  input.write("\x1b[Z");
  input.write("\r");
  assert.equal(await answer, "/help ");
  assert.equal(cycled, 1);
  const indented = reader.question("> ", { kind: "main" });
  input.write("a\tb\r");
  assert.equal(await indented, "a\tb");
  reader.close();
});
