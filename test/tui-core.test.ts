import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  InputHistory,
  MAX_HISTORY,
  SPINNER_FRAMES,
  maskText,
  parseAnsi,
  stripAnsi,
  truncateText,
} from "../src/tui-core.js";

describe("stripAnsi", () => {
  it("removes SGR colours and cursor/OSC sequences and drops carriage returns", () => {
    assert.equal(stripAnsi("\x1b[1;31mred\x1b[0m plain"), "red plain");
    assert.equal(stripAnsi("\x1b[?25lhidden\x1b[?25h"), "hidden");
    assert.equal(stripAnsi("a\x1b]0;window title\x07b"), "ab");
    assert.equal(stripAnsi("a\x1b]0;title\x1b\\b"), "ab");
    assert.equal(stripAnsi("one\rtwo\r\n"), "onetwo\n");
    assert.equal(stripAnsi("no escapes"), "no escapes");
  });
});

describe("parseAnsi", () => {
  it("maps basic/bright colours and style codes into runs", () => {
    assert.deepEqual(parseAnsi("\x1b[31mred\x1b[0m plain"), [
      { text: "red", fg: "red" },
      { text: " plain" },
    ]);
    assert.deepEqual(parseAnsi("\x1b[1;3;4;7;9;94mstyled\x1b[0m"), [
      { text: "styled", fg: "brightBlue", bold: true, italic: true, underline: true, inverse: true, strikethrough: true },
    ]);
    for (let i = 0; i < 8; i++) {
      const colors = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
      assert.equal(parseAnsi(`\x1b[${30 + i}mx\x1b[0m`)[0]?.fg, colors[i]);
      const bright = ["gray", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"] as const;
      assert.equal(parseAnsi(`\x1b[${90 + i}mx\x1b[0m`)[0]?.fg, bright[i]);
    }
  });

  it("handles partial resets and default colour", () => {
    assert.deepEqual(parseAnsi("\x1b[1;2;31ma\x1b[22mb\x1b[39mc\x1b[0md"), [
      { text: "a", fg: "red", bold: true, dim: true },
      { text: "b", fg: "red" },
      { text: "cd" },
    ]);
    assert.deepEqual(parseAnsi("\x1b[3;4;7;9ma\x1b[23mb\x1b[24mc\x1b[27md\x1b[29me"), [
      { text: "a", italic: true, underline: true, inverse: true, strikethrough: true },
      { text: "b", underline: true, inverse: true, strikethrough: true },
      { text: "c", inverse: true, strikethrough: true },
      { text: "d", strikethrough: true },
      { text: "e" },
    ]);
    assert.deepEqual(parseAnsi("\x1b[mplain\x1b[m again"), [{ text: "plain again" }]);
  });

  it("merges adjacent runs with the same style and drops unknown escapes", () => {
    assert.deepEqual(parseAnsi("\x1b[32ma\x1b[32mb\x1b[0mc"), [{ text: "ab", fg: "green" }, { text: "c" }]);
    assert.deepEqual(parseAnsi("a\x1b[?25lb\x1b]0;t\x07c"), [{ text: "abc" }]);
  });

  it("skips extended 256/truecolour parameters without losing later styles", () => {
    assert.deepEqual(parseAnsi("\x1b[38;5;196;1mbold\x1b[0m normal"), [
      { text: "bold", bold: true },
      { text: " normal" },
    ]);
    assert.deepEqual(parseAnsi("\x1b[32;48;2;1;2;3;4munder\x1b[0m"), [
      { text: "under", fg: "green", underline: true },
    ]);
  });

  it("preserves newlines/tabs, strips carriage returns, and returns [] for empty or escape-only text", () => {
    assert.deepEqual(parseAnsi("a\r\n\tb"), [{ text: "a\n\tb" }]);
    assert.deepEqual(parseAnsi(""), []);
    assert.deepEqual(parseAnsi("\x1b[31m\x1b[0m"), []);
  });
});

describe("InputHistory", () => {
  it("seeds oldest-first, drops blanks, and caps the list", () => {
    const history = new InputHistory(["one", "", "  ", "two"]);
    assert.deepEqual(history.all(), ["one", "two"]);
    assert.equal(history.length, 2);
    const many = Array.from({ length: MAX_HISTORY + 5 }, (_, i) => `entry ${i}`);
    const capped = new InputHistory(many);
    assert.equal(capped.length, MAX_HISTORY);
    assert.equal(capped.all()[0], "entry 5");
    assert.equal(capped.all().at(-1), `entry ${MAX_HISTORY + 4}`);
  });

  it("pushes non-blank entries, ignores immediate duplicates, and trims to MAX_HISTORY", () => {
    const history = new InputHistory();
    history.push("first");
    history.push("first");
    history.push("   ");
    history.push("second");
    assert.deepEqual(history.all(), ["first", "second"]);
    for (let i = 0; i < MAX_HISTORY + 3; i++) history.push(`extra ${i}`);
    assert.equal(history.length, MAX_HISTORY);
    assert.equal(history.all().at(-1), `extra ${MAX_HISTORY + 2}`);
    // all() returns a copy.
    history.all().push("mutated");
    assert.equal(history.length, MAX_HISTORY);
  });

  it("walks entries with a saved draft and stops at the oldest entry", () => {
    const history = new InputHistory(["oldest", "middle", "newest"]);
    assert.equal(history.navigating, false);
    assert.equal(history.prev("my draft"), "newest");
    assert.equal(history.navigating, true);
    assert.equal(history.prev("ignored"), "middle");
    assert.equal(history.prev("ignored"), "oldest");
    assert.equal(history.prev("ignored"), "oldest");
    assert.equal(history.next(), "middle");
    assert.equal(history.next(), "newest");
    assert.equal(history.next(), "my draft");
    assert.equal(history.navigating, false);
    assert.equal(history.next(), null);
  });

  it("returns null from prev/next on empty history and resets browsing", () => {
    const empty = new InputHistory();
    assert.equal(empty.prev("draft"), null);
    assert.equal(empty.next(), null);
    const history = new InputHistory(["a", "b"]);
    history.prev("draft");
    history.reset();
    assert.equal(history.navigating, false);
    // After reset the next prev() saves the new current text as the draft.
    assert.equal(history.prev("fresh"), "b");
    assert.equal(history.next(), "fresh");
    // A push resets browsing too.
    history.prev("draft");
    history.push("c");
    assert.equal(history.navigating, false);
    assert.deepEqual(history.all(), ["a", "b", "c"]);
  });
});

describe("masking and truncation helpers", () => {
  it("truncateText keeps short text, cuts long text with an ellipsis, and handles tiny limits", () => {
    assert.equal(truncateText("hello", 10), "hello");
    assert.equal(truncateText("hello", 5), "hello");
    assert.equal(truncateText("hello world", 8), "hello w…");
    assert.equal(truncateText("hello", 1), "…");
    assert.equal(truncateText("hello", 0), "");
    assert.equal(truncateText("hello", -3), "");
  });

  it("maskText emits one bullet per code point", () => {
    assert.equal(maskText(""), "");
    assert.equal(maskText("abc"), "•••");
    assert.equal(maskText("😀a"), "••");
    assert.equal(maskText("abc", "*"), "***");
  });

  it("ships a non-empty spinner frame set", () => {
    assert.ok(SPINNER_FRAMES.length >= 8);
    assert.ok(SPINNER_FRAMES.every((frame) => frame.length > 0));
  });
});
