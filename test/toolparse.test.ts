import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ExecStreamFilter } from "../src/toolparse.js";

const F = "```";

function collect(chunks: string[]): { prose: string; blocks: string[]; endedInExec: boolean } {
  const out: string[] = [];
  const filter = new ExecStreamFilter((text) => out.push(text));
  for (const chunk of chunks) filter.push(chunk);
  filter.finish();
  return { prose: out.join(""), blocks: filter.execBlocks, endedInExec: filter.endedInsideExec };
}

describe("ExecStreamFilter", () => {
  it("streams prose live and extracts a single exec block", () => {
    const out: string[] = [];
    const filter = new ExecStreamFilter((t) => out.push(t));
    filter.push("Let me check.\n");
    // Prose before the fence is forwarded before the reply ends.
    assert.equal(out.join(""), "Let me check.\n");
    filter.push(`${F}exec\ntext("hi");\n${F}\nAll done.`);
    filter.finish();
    assert.equal(out.join(""), "Let me check.\nAll done.");
    assert.deepEqual(filter.execBlocks, ['text("hi");']);
    assert.equal(filter.endedInsideExec, false);
  });

  it("gives the same result when the reply arrives one character at a time", () => {
    const reply = `Sure.\n${F}exec\nconst a = 1;\ntext(a);\n${F}\nMore prose.\n${F}exec\ntext(2);\n${F}\nBye.`;
    const whole = collect([reply]);
    const charByChar = collect([...reply]);
    assert.deepEqual(charByChar, whole);
    assert.equal(whole.prose, "Sure.\nMore prose.\nBye.");
    assert.deepEqual(whole.blocks, ["const a = 1;\ntext(a);", "text(2);"]);
  });

  it("handles multiple exec blocks and prose between and after them", () => {
    const result = collect([
      "Step one:\n",
      `${F}exec\nstore("a", 1);\ntext("stored");\n${F}\n`,
      "Step two:\n",
      `${F}exec\ntext(load("a"));\n${F}\n`,
      "Finished.",
    ]);
    assert.equal(result.prose, "Step one:\nStep two:\nFinished.");
    assert.deepEqual(result.blocks, ['store("a", 1);\ntext("stored");', 'text(load("a"));']);
  });

  it("passes non-exec fences through as prose and ignores exec-looking lines inside them", () => {
    const result = collect([
      "Example:\n",
      `${F}js\nconst x = 1;\n${F}exec\nnotARealCall();\n${F}\n`,
      "Done.\n",
    ]);
    assert.equal(result.prose, `Example:\n${F}js\nconst x = 1;\n${F}exec\nnotARealCall();\n${F}\nDone.\n`);
    assert.deepEqual(result.blocks, []);
  });

  it("treats an unclosed exec fence as a block and flags it", () => {
    const result = collect(["Running:\n", `${F}exec\ntext("partial")`]);
    assert.equal(result.prose, "Running:\n");
    assert.deepEqual(result.blocks, ['text("partial")']);
    assert.equal(result.endedInExec, true);
  });

  it("treats a closing fence at the very end of the reply as a closed block", () => {
    // Replies often end immediately after the closing fence, with no trailing newline.
    const reply = `Working.\n${F}exec\nconst a = 1;\ntext(a);\n${F}`;
    const whole = collect([reply]);
    assert.equal(whole.prose, "Working.\n");
    assert.deepEqual(whole.blocks, ["const a = 1;\ntext(a);"]);
    assert.equal(whole.endedInExec, false, "the closing fence is not code and the block is not unclosed");
    assert.deepEqual(collect([...reply]), whole);
  });

  it("supports fences longer than three backticks and code containing shorter fences", () => {
    const result = collect(["````exec\nconst md = ", F, ";\ntext(md);\n````\nok"]);
    assert.equal(result.prose, "ok");
    assert.deepEqual(result.blocks, [`const md = ${F};\ntext(md);`]);
  });

  it("accepts indented fences and extra info-string words", () => {
    const result = collect([`  ${F}exec title\nx();\n  ${F}  \nafter`]);
    assert.equal(result.prose, "after");
    assert.deepEqual(result.blocks, ["x();"]);
  });

  it("skips empty exec blocks and does not flag them as unclosed", () => {
    const result = collect([`${F}exec\n\n${F}\n`, "ok"]);
    assert.equal(result.prose, "ok");
    assert.deepEqual(result.blocks, []);
    assert.equal(result.endedInExec, false);
  });

  it("with stopAtFirstExec, halts at the first closed exec block and ignores the rest", () => {
    const out: string[] = [];
    const filter = new ExecStreamFilter((t) => out.push(t), { stopAtFirstExec: true });
    filter.push("Before.\n");
    assert.equal(filter.halted, false, "prose alone does not halt");
    // The closing fence, trailing prose and a second block all arrive in one delta.
    filter.push(`${F}exec\ntext(1);\n${F}\nAfter.\n${F}exec\ntext(2);\n${F}\n`);
    assert.equal(filter.halted, true);
    assert.equal(out.join(""), "Before.\n", "nothing after the closing fence is streamed");
    assert.deepEqual(filter.execBlocks, ["text(1);"]);
    // Later deltas and finish() are ignored without throwing.
    filter.push("More prose.\n");
    filter.finish();
    assert.equal(out.join(""), "Before.\n");
    assert.deepEqual(filter.execBlocks, ["text(1);"]);
    assert.equal(filter.endedInsideExec, false);
  });

  it("with stopAtFirstExec, gives the same result one character at a time", () => {
    const reply = `Sure.\n${F}exec\ntext(1);\n${F}\nMore.\n${F}exec\ntext(2);\n${F}\n`;
    const run = (chunks: string[]) => {
      const out: string[] = [];
      const filter = new ExecStreamFilter((t) => out.push(t), { stopAtFirstExec: true });
      for (const chunk of chunks) filter.push(chunk);
      filter.finish();
      return { prose: out.join(""), blocks: filter.execBlocks, halted: filter.halted };
    };
    const whole = run([reply]);
    assert.deepEqual(run([...reply]), whole);
    assert.equal(whole.prose, "Sure.\n");
    assert.deepEqual(whole.blocks, ["text(1);"]);
    assert.equal(whole.halted, true);
  });

  it("with stopAtFirstExec, does not halt on an empty exec block or before the closing fence completes", () => {
    const filter = new ExecStreamFilter(() => {}, { stopAtFirstExec: true });
    filter.push(`${F}exec\n\n${F}\n`);
    assert.equal(filter.halted, false, "an empty exec block is skipped and keeps reading");
    filter.push(`${F}exec\ntext(1);\n\`\``);
    assert.equal(filter.halted, false, "the closing fence is not complete without a third backtick");
    filter.push("`");
    assert.equal(filter.halted, false, "nor until its newline ends the line");
    filter.push("\nAfter");
    assert.equal(filter.halted, true);
    assert.deepEqual(filter.execBlocks, ["text(1);"]);
  });

  it("with stopAtFirstExec, reads a reply with no exec block to the end", () => {
    const out: string[] = [];
    const filter = new ExecStreamFilter((t) => out.push(t), { stopAtFirstExec: true });
    filter.push("Just prose.\n");
    filter.finish();
    assert.equal(filter.halted, false);
    assert.equal(out.join(""), "Just prose.\n");
    assert.deepEqual(filter.execBlocks, []);
  });

  it("flushes dangling fence-prefix text on finish as prose", () => {
    assert.equal(collect(["hello", "``"]).prose, "hello``");
    assert.equal(collect([F]).prose, F);
  });

  it("treats inline backticks at line start as prose", () => {
    const result = collect(["``inline`` and text\n", "ok"]);
    assert.equal(result.prose, "``inline`` and text\nok");
    assert.deepEqual(result.blocks, []);
  });

  it("normalises CRLF line endings", () => {
    const result = collect([`a\r\n${F}exec\r\nx()\r\n${F}\r\nb`]);
    assert.equal(result.prose, "a\nb");
    assert.deepEqual(result.blocks, ["x()"]);
  });

  it("is idempotent on finish", () => {
    const filter = new ExecStreamFilter();
    filter.push("hi");
    filter.finish();
    filter.finish();
    assert.throws(() => filter.push("more"), /push\(\) after finish\(\)/);
  });
});
