import assert from "node:assert/strict";
import { test } from "node:test";
import type { PromptReader } from "../src/input.js";
import { notificationCommands, notifyOnPrompts, WINDOWS_APP_ID } from "../src/notify.js";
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
  const [cmd, args] = notificationCommands("hi", "win32", { iconPath: "C:\\raptor\\brand\\raptor.png" })[0]!;
  assert.equal(cmd, "powershell.exe");
  const encoded = args[args.indexOf("-EncodedCommand") + 1]!;
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  assert.match(script, new RegExp(WINDOWS_APP_ID.replace(/\./g, "\\.")));
  assert.match(script, /Set-ItemProperty -Path \$reg -Name 'DisplayName' -Value 'raptor'/);
  assert.match(script, /Set-ItemProperty -Path \$reg -Name 'IconUri' -Value 'C:\\raptor\\brand\\raptor\.png'/);
  assert.match(script, /appLogoOverride/);
  assert.doesNotMatch(script, /\$id = '\{1AC14E77.*\n.*CreateToastNotifier/);
});
