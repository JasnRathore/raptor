import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSession } from "../src/sessions.js";
import { Ui } from "../src/ui.js";

const row = (event: object) => JSON.stringify(event) + "\n";

function replay(items: ReturnType<typeof parseSession>["history"], maxMessages?: number): string {
  let out = "";
  const stream = { write: (s: string) => ((out += s), true), isTTY: false } as unknown as NodeJS.WriteStream;
  new Ui({ err: stream, out: stream, color: false } as never).printHistory(items, maxMessages);
  return out;
}

test("history keeps messages, tool lines and interrupted replies, across /new", () => {
  const { history, exchanges } = parseSession(
    row({ type: "user", text: "first" }) +
      row({ type: "assistant", text: "looking" }) +
      row({ type: "exec", code: "x" }) +
      row({ type: "tool", ok: true, text: "read a.ts" }) +
      row({ type: "exec_result", ok: false, ms: 5, output: "boom" }) +
      row({ type: "new" }) +
      row({ type: "user", text: "second" }) +
      row({ type: "assistant", text: "answer" }) +
      row({ type: "exchange", user: "second", assistant: "answer" }),
  );
  assert.equal(exchanges.length, 1);
  const out = replay(history);
  for (const part of ["first", "looking", "read a.ts", "boom", "new conversation", "second"]) assert.ok(out.includes(part), part);
  assert.equal(out.split("answer").length - 1, 1, "a reply is shown once");
});

test("sessions saved before assistant events still show replies", () => {
  const { history } = parseSession(
    row({ type: "user", text: "q" }) + row({ type: "exchange", user: "q", assistant: "old reply" }),
  );
  assert.ok(replay(history).includes("old reply"));
});

test("replay strips control sequences, collapses attachments and limits old messages", () => {
  const { history } = parseSession(
    row({ type: "user", text: "old one" }) +
      row({ type: "user", text: 'see <attached_file path="a.ts">\nSECRET BODY\n</attached_file>' }) +
      row({ type: "assistant", text: "a\u001b]0;title\u0007\u001b[2Jb\r\u0008c" }),
  );
  const out = replay(history, 1);
  assert.ok(out.includes("see @a.ts") && !out.includes("SECRET BODY"));
  assert.ok(out.includes("1 earlier message not shown") && !out.includes("old one"));
  assert.ok(out.includes("abc") && !/[\u001b\u0007\u0008\r]/.test(out));
});

test("replay keeps early messages but only the newest tool detail", () => {
  let log = row({ type: "user", text: "early question" });
  for (let i = 0; i < 100; i++) log += row({ type: "tool", ok: true, text: "read file-" + i + ".ts" });
  const out = replay(parseSession(log).history);
  assert.ok(out.includes("early question"));
  assert.ok(out.includes("file-99.ts") && out.includes("file-70.ts") && !out.includes("file-69.ts"));
  assert.ok(out.includes("tool output of 70 earlier steps not shown"));
});
