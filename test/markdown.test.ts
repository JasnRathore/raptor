import assert from "node:assert/strict";
import { test } from "node:test";
import pc from "picocolors";
import { MarkdownStream, renderMarkdown } from "../src/markdown.js";
import { stripAnsi } from "../src/tui-core.js";
import { Ui } from "../src/ui.js";
import { diffLines } from "../src/trace.js";

const c = pc.createColors(true);
const plain = (md: string, width?: number) => stripAnsi(renderMarkdown(md, c, width));

test("formats headings, emphasis, code, links, lists, quotes and tables", () => {
  assert.equal(plain("## Title\n- **bold** and `a**b`\n> quoted"), "Title\n• bold and a**b\n│ quoted");
  assert.equal(plain("[docs](https://x.io/a)"), "docs (https://x.io/a)");
  assert.equal(plain("| a | bb |\n|---|---|\n| 111 | 2 |\n"), "a   │ bb\n────┼───\n111 │ 2");
});

test("leaves code, globs and arithmetic alone", () => {
  const fenced = "```js\n# not a heading **x** | y |\n```";
  assert.equal(plain(fenced), fenced);
  assert.equal(plain("match **/*.ts and src/*.js, 2 * 3 * 4, snake_case_name"), "match **/*.ts and src/*.js, 2 * 3 * 4, snake_case_name");
});

test("streaming in small pieces gives the same text as rendering at once", () => {
  const md = "# H\n\nSome **bold words here** and `inline code` then [a link](https://x.io).\n\n| a |\n|---|\n| 1 |\nafter\n\n```\nx = 1\n```\nlast line";
  for (const size of [1, 3, 7, 50]) {
    const stream = new MarkdownStream(c);
    let out = "";
    for (let i = 0; i < md.length; i += size) out += stream.push(md.slice(i, i + size));
    assert.equal(stripAnsi(out + stream.flush()), plain(md), "chunk size " + size);
  }
});

test("prose appears before its line ends", () => {
  assert.equal(stripAnsi(new MarkdownStream(c).push("Hello there wor")), "Hello there ");
});

test("diffLines keeps changes with one line of context and caps long diffs", () => {
  assert.deepEqual(diffLines("a\nb\nc\nd\ne", "a\nb\nC\nd\ne"), [" b", "-c", "+C", " d"]);
  const long = diffLines("", Array.from({ length: 40 }, (_, i) => "l" + i).join("\n"));
  assert.equal(long.length, 17);
  assert.match(long[16] as string, /\+24 more lines/);
});

test("answers are formatted on a terminal and left raw when piped", () => {
  for (const isTTY of [true, false]) {
    let out = "";
    const stream = { write: (s: string) => ((out += s), true), isTTY } as unknown as NodeJS.WriteStream;
    const ui = new Ui({ out: stream, err: stream, color: true });
    ui.writeText("## Title\n\nSome **bo");
    ui.writeText("ld** text\n\n| a |\n|---|\n| 1 |");
    ui.ensureNewline();
    if (isTTY) assert.equal(stripAnsi(out), "Title\n\nSome bold text\n\na\n─\n1\n");
    else assert.equal(out, "## Title\n\nSome **bold** text\n\n| a |\n|---|\n| 1 |\n");
  }
});
