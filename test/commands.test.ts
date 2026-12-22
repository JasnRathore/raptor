import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  MAX_COMMAND_CHARS,
  expandCustomCommand,
  formatCustomCommand,
  loadCustomCommands,
  parseCommandFile,
  splitCommandArguments,
  type CustomCommand,
} from "../src/commands.js";

const command = (template: string, extra: Partial<CustomCommand> = {}): CustomCommand => ({
  name: "review",
  description: "",
  argumentHint: "",
  template,
  source: "project",
  file: "/ws/.codemode/commands/review.md",
  truncated: false,
  ...extra,
});

describe("parseCommandFile", () => {
  it("reads frontmatter fields and strips them from the template", () => {
    const parsed = parseCommandFile(
      '---\ndescription: "Review a file carefully"\nargument-hint: <file> [focus]\n---\n\nLook at $ARGUMENTS and review it.\n',
    );
    assert.equal(parsed.description, "Review a file carefully");
    assert.equal(parsed.argumentHint, "<file> [focus]");
    assert.equal(parsed.template, "Look at $ARGUMENTS and review it.");
  });

  it("handles single quotes, unknown keys and CRLF/BOM", () => {
    const parsed = parseCommandFile("\uFEFF---\r\ndescription: 'Fix it'\r\nmodel: anything\r\n---\r\nFix $1 please.\r\n");
    assert.equal(parsed.description, "Fix it");
    assert.equal(parsed.argumentHint, "");
    assert.equal(parsed.template, "Fix $1 please.");
  });

  it("treats a file without frontmatter (or with an unclosed one) as all template", () => {
    const plain = parseCommandFile("# Heading\n\nSummarise the diff.\n");
    assert.equal(plain.template, "# Heading\n\nSummarise the diff.");
    assert.equal(plain.description, "Summarise the diff.", "description falls back to the first prose line");
    const unclosed = parseCommandFile("---\ndescription: x\nBody without closing marker");
    assert.equal(unclosed.template, "---\ndescription: x\nBody without closing marker");
    assert.equal(unclosed.description, "description: x");
  });

  it("truncates very long derived descriptions", () => {
    const parsed = parseCommandFile("x".repeat(500));
    assert.equal(parsed.description.length, 200);
    assert.ok(parsed.description.endsWith("..."));
  });
});

describe("splitCommandArguments", () => {
  it("splits on whitespace and honours quotes", () => {
    assert.deepEqual(splitCommandArguments(""), []);
    assert.deepEqual(splitCommandArguments("   "), []);
    assert.deepEqual(splitCommandArguments("a b   c"), ["a", "b", "c"]);
    assert.deepEqual(splitCommandArguments('"two words" tail'), ["two words", "tail"]);
    assert.deepEqual(splitCommandArguments("'single quoted' \"x\" \"\""), ["single quoted", "x", ""]);
    assert.deepEqual(splitCommandArguments('unterminated "quote stays'), ["unterminated", "quote stays"]);
    assert.deepEqual(splitCommandArguments("src\\a.ts b"), ["src\\a.ts", "b"], "backslashes are literal");
  });
});

describe("expandCustomCommand", () => {
  it("replaces $ARGUMENTS with the raw argument string", () => {
    assert.equal(expandCustomCommand(command("Review $ARGUMENTS now."), "src/a.ts focused"), "Review src/a.ts focused now.");
    assert.equal(expandCustomCommand(command("Review [$ARGUMENTS]."), ""), "Review [].");
  });

  it("replaces positional $1..$9 placeholder whose argument exists and leaves the rest as typed", () => {
    assert.equal(
      expandCustomCommand(command("Compare $1 with $2 and $3."), 'src/a.ts "src/b c.ts"'),
      "Compare src/a.ts with src/b c.ts and $3.",
    );
    assert.equal(expandCustomCommand(command("$2 then $1"), "one two"), "two then one");
    assert.equal(expandCustomCommand(command("$2 then $1"), "one"), "$2 then one");
    assert.equal(expandCustomCommand(command("$9 only"), "one"), "$9 only\n\none", "no placeholder matched, so args are appended");
  });

  it("does not replace $ARGUMENTS_X or a literal price", () => {
    assert.equal(expandCustomCommand(command("cost $5 and $ARGUMENTS_X"), "ignored"), "cost $5 and $ARGUMENTS_X\n\nignored");
    assert.equal(expandCustomCommand(command("cost $5."), ""), "cost $5.");
  });

  it("appends arguments when the template has no placeholder", () => {
    assert.equal(expandCustomCommand(command("Summarise the diff."), "src/a.ts"), "Summarise the diff.\n\nsrc/a.ts");
    assert.equal(expandCustomCommand(command("Summarise the diff."), "   "), "Summarise the diff.");
  });

  it("does not double-expand dollar patterns inside argument values", () => {
    assert.equal(expandCustomCommand(command("Args: $ARGUMENTS"), "$& $1"), "Args: $& $1");
  });
});

describe("loadCustomCommands", () => {
  let base: string;
  let n = 0;
  before(async () => {
    base = await fsp.mkdtemp(path.join(os.tmpdir(), "freecode-commands-"));
  });
  after(async () => {
    await fsp.rm(base, { recursive: true, force: true });
  });

  async function setup(globalFiles: Record<string, string>, projectFiles: Record<string, string>) {
    const dir = path.join(base, "t" + ++n);
    const ws = path.join(dir, "ws");
    const home = path.join(dir, "home");
    await fsp.mkdir(path.join(home, "commands"), { recursive: true });
    await fsp.mkdir(path.join(ws, ".codemode", "commands"), { recursive: true });
    for (const [name, content] of Object.entries(globalFiles)) await fsp.writeFile(path.join(home, "commands", name), content, "utf8");
    for (const [name, content] of Object.entries(projectFiles)) await fsp.writeFile(path.join(ws, ".codemode", "commands", name), content, "utf8");
    return { ws, home };
  }

  it("loads global and project commands sorted by name, with project overriding global", async () => {
    const { ws, home } = await setup(
      { "zeta.md": "Global zeta", "review.md": "---\ndescription: Global review\n---\nGlobal body" },
      { "review.md": "---\ndescription: Project review\nargument-hint: <file>\n---\nProject $ARGUMENTS", "alpha.md": "Alpha body" },
    );
    const loaded = await loadCustomCommands(ws, home);
    assert.deepEqual(loaded.warnings, []);
    assert.deepEqual(loaded.commands.map((c) => c.name), ["alpha", "review", "zeta"]);
    const review = loaded.commands.find((c) => c.name === "review")!;
    assert.equal(review.source, "project");
    assert.equal(review.description, "Project review");
    assert.equal(review.argumentHint, "<file>");
    assert.equal(review.template, "Project $ARGUMENTS");
    assert.equal(loaded.commands.find((c) => c.name === "zeta")!.source, "global");
    assert.equal(loaded.files.length, 3);
    assert.equal(loaded.dirs.length, 2);
  });

  it("ignores non-markdown files, directories and bad names", async () => {
    const { ws, home } = await setup({}, { "notes.txt": "no", "9bad.md": "no", "has space.md": "no", "ok_1-x.md": "yes" });
    await fsp.mkdir(path.join(ws, ".codemode", "commands", "nested.md"));
    const loaded = await loadCustomCommands(ws, home);
    assert.deepEqual(loaded.commands.map((c) => c.name), ["ok_1-x"]);
    assert.equal(loaded.warnings.length, 2, "bad names warned, txt/dir ignored silently");
    assert.ok(loaded.warnings.some((w) => w.includes("9bad.md")));
    assert.ok(loaded.warnings.some((w) => w.includes("has space.md")));
  });

  it("refuses to shadow built-in commands and skips empty files", async () => {
    const { ws, home } = await setup({ "help.md": "shadow" }, { "empty.md": "   \n", "Exit.md": "x" });
    const loaded = await loadCustomCommands(ws, home);
    assert.deepEqual(loaded.commands, []);
    assert.equal(loaded.warnings.length, 3);
    assert.ok(loaded.warnings.some((w) => w.includes('"/help"') && w.includes("built-in")));
    assert.ok(loaded.warnings.some((w) => w.includes('"/exit"') && w.includes("built-in")));
    assert.ok(loaded.warnings.some((w) => w.includes('"/empty"') && w.includes("no prompt text")));
  });

  it("truncates templates over the limit with a warning", async () => {
    const { ws, home } = await setup({}, { "big.md": "a".repeat(MAX_COMMAND_CHARS + 50) });
    const loaded = await loadCustomCommands(ws, home);
    const big = loaded.commands[0]!;
    assert.equal(big.truncated, true);
    assert.ok(big.template.startsWith("a".repeat(MAX_COMMAND_CHARS)));
    assert.ok(big.template.endsWith("[truncated]"));
    assert.ok(loaded.warnings.some((w) => w.includes("longer than")));
  });

  it("works when neither commands directory exists", async () => {
    const dir = path.join(base, "missing" + ++n);
    const ws = path.join(dir, "ws");
    const home = path.join(dir, "home");
    await fsp.mkdir(ws, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    const loaded = await loadCustomCommands(ws, home);
    assert.deepEqual(loaded.commands, []);
    assert.deepEqual(loaded.warnings, []);
    assert.deepEqual(loaded.dirs, []);
  });

  it("skips symlinked command files in the project directory", async (t) => {
    const { ws, home } = await setup({}, {});
    const outside = path.join(base, "outside-" + n + ".md");
    await fsp.writeFile(outside, "From outside", "utf8");
    let linkOk = true;
    try {
      await fsp.symlink(outside, path.join(ws, ".codemode", "commands", "linked.md"), "file");
    } catch {
      linkOk = false;
    }
    if (!linkOk) {
      t.diagnostic("symlinks are not available here");
      return;
    }
    const loaded = await loadCustomCommands(ws, home);
    assert.deepEqual(loaded.commands, []);
    assert.ok(loaded.warnings.some((w) => w.includes("linked.md") && w.includes("link")));
  });
});

describe("formatCustomCommand", () => {
  it("shows name, hint, description and source", () => {
    const line = formatCustomCommand(command("x", { name: "review", argumentHint: "<file>", description: "Review a file" }));
    assert.match(line, /^ {2}\/review <file> +Review a file +\[project\]$/);
    assert.match(formatCustomCommand(command("x", { name: "x", source: "global" })), /\/x +\[global\]$/);
  });
});
