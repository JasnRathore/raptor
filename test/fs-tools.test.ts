import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createFsNamespace, resolveInWorkspace } from "../src/tools/fs.js";
import { ToolError, type ToolNamespace, type ToolSpec } from "../src/tools/types.js";

function tool(ns: ToolNamespace, name: string): ToolSpec {
  const found = ns.tools.find((t) => t.name === name);
  assert.ok(found, `tool ${name} exists`);
  return found;
}

describe("fs tools", () => {
  let root: string;
  let outside: string;
  let ns: ToolNamespace;
  let readFile: ToolSpec;
  let writeFile: ToolSpec;
  let editFile: ToolSpec;
  let listDir: ToolSpec;
  let glob: ToolSpec;
  let grep: ToolSpec;

  before(async () => {
    const base = await fsp.mkdtemp(path.join(os.tmpdir(), "codemode-fs-"));
    root = path.join(base, "workspace");
    outside = path.join(base, "outside.txt");
    await fsp.mkdir(root, { recursive: true });
    await fsp.writeFile(outside, "secret", "utf8");
    ns = createFsNamespace(root);
    readFile = tool(ns, "readFile");
    writeFile = tool(ns, "writeFile");
    editFile = tool(ns, "editFile");
    listDir = tool(ns, "listDir");
    glob = tool(ns, "glob");
    grep = tool(ns, "grep");
  });

  after(async () => {
    await fsp.rm(path.dirname(root), { recursive: true, force: true });
  });

  it("writeFile creates parent directories and reports created", async () => {
    const created = (await writeFile.run({ path: "src/a.ts", content: "export const a = 1;\n" })) as {
      path: string;
      bytes: number;
      created: boolean;
    };
    assert.deepEqual(created, { path: "src/a.ts", bytes: 20, created: true });

    const again = (await writeFile.run({ path: "src/a.ts", content: "export const a = 2;\n" })) as {
      created: boolean;
    };
    assert.equal(again.created, false);
    assert.equal(await fsp.readFile(path.join(root, "src", "a.ts"), "utf8"), "export const a = 2;\n");
  });

  it("readFile returns line info and supports offset/limit", async () => {
    await writeFile.run({ path: "lines.txt", content: "one\ntwo\nthree\nfour\n" });
    const all = (await readFile.run({ path: "lines.txt" })) as {
      content: string;
      startLine: number;
      endLine: number;
      totalLines: number;
      truncated: boolean;
    };
    assert.equal(all.content, "one\ntwo\nthree\nfour\n");
    assert.equal(all.startLine, 1);
    assert.equal(all.endLine, 4);
    assert.equal(all.totalLines, 4);
    assert.equal(all.truncated, false);

    const slice = (await readFile.run({ path: "lines.txt", offset: 2, limit: 2 })) as typeof all;
    assert.equal(slice.content, "two\nthree");
    assert.equal(slice.startLine, 2);
    assert.equal(slice.endLine, 3);
    assert.equal(slice.truncated, true);

    const tail = (await readFile.run({ path: "lines.txt", offset: 4, limit: 10 })) as typeof all;
    assert.equal(tail.content, "four\n");
    assert.equal(tail.truncated, false);
  });

  it("readFile round-trips files without a trailing newline and empty files", async () => {
    await writeFile.run({ path: "no-newline.txt", content: "a\nb" });
    const res = (await readFile.run({ path: "no-newline.txt" })) as { content: string; totalLines: number };
    assert.equal(res.content, "a\nb");
    assert.equal(res.totalLines, 2);

    await writeFile.run({ path: "empty.txt", content: "" });
    const empty = (await readFile.run({ path: "empty.txt" })) as { content: string; totalLines: number };
    assert.equal(empty.content, "");
    assert.equal(empty.totalLines, 0);

    await writeFile.run({ path: "blank-line.txt", content: "\n" });
    const blank = (await readFile.run({ path: "blank-line.txt" })) as { content: string; totalLines: number };
    assert.equal(blank.content, "\n");
    assert.equal(blank.totalLines, 1);
  });

  it("readFile reports missing files and directories as ToolError", async () => {
    await assert.rejects(readFile.run({ path: "nope.txt" }), (err: unknown) => {
      assert.ok(err instanceof ToolError);
      assert.match(err.message, /file not found/);
      return true;
    });
    await assert.rejects(readFile.run({ path: "src" }), /is a directory/);
  });

  it("readFile validates arguments", async () => {
    await assert.rejects(readFile.run({}), /"path" is required/);
    await assert.rejects(readFile.run({ path: "lines.txt", offset: 0 }), /positive integer/);
    await assert.rejects(readFile.run({ path: "lines.txt", limit: "5" }), /positive integer/);
    await assert.rejects(readFile.run("lines.txt"), /object argument/);
  });

  it("editFile replaces a unique occurrence and reports how many", async () => {
    await writeFile.run({ path: "edit.txt", content: "alpha beta alpha\n" });
    const res = (await editFile.run({ path: "edit.txt", oldString: "beta", newString: "BETA" })) as {
      replacements: number;
    };
    assert.equal(res.replacements, 1);
    assert.equal(await fsp.readFile(path.join(root, "edit.txt"), "utf8"), "alpha BETA alpha\n");

    await assert.rejects(
      editFile.run({ path: "edit.txt", oldString: "alpha", newString: "x" }),
      /matches 2 times/,
    );
    const all = (await editFile.run({
      path: "edit.txt",
      oldString: "alpha",
      newString: "x",
      replaceAll: true,
    })) as { replacements: number };
    assert.equal(all.replacements, 2);
    assert.equal(await fsp.readFile(path.join(root, "edit.txt"), "utf8"), "x BETA x\n");
  });

  it("editFile treats replacement patterns literally and reports missing text", async () => {
    await writeFile.run({ path: "literal.txt", content: "value = OLD;\n" });
    await editFile.run({ path: "literal.txt", oldString: "OLD", newString: "$& $1 $$" });
    assert.equal(await fsp.readFile(path.join(root, "literal.txt"), "utf8"), "value = $& $1 $$;\n");

    await assert.rejects(
      editFile.run({ path: "literal.txt", oldString: "NOT_THERE", newString: "x" }),
      /oldString was not found/,
    );
    await assert.rejects(
      editFile.run({ path: "missing.txt", oldString: "a", newString: "b" }),
      /file not found/,
    );
  });

  it("listDir puts directories first and reports totals", async () => {
    await writeFile.run({ path: "list-test/b.txt", content: "b" });
    await writeFile.run({ path: "list-test/a.txt", content: "a" });
    await fsp.mkdir(path.join(root, "list-test", "sub"), { recursive: true });
    const res = (await listDir.run({ path: "list-test" })) as {
      path: string;
      entries: Array<{ name: string; type: string; size?: number }>;
      total: number;
      truncated: boolean;
    };
    assert.equal(res.path, "list-test");
    assert.deepEqual(
      res.entries.map((e) => [e.name, e.type]),
      [
        ["sub", "directory"],
        ["a.txt", "file"],
        ["b.txt", "file"],
      ],
    );
    assert.equal(res.total, 3);
    assert.equal(res.truncated, false);

    const rootRes = (await listDir.run(undefined)) as { path: string };
    assert.equal(rootRes.path, ".");
  });

  it("glob finds files and ignores node_modules and .git by default", async () => {
    await writeFile.run({ path: "node_modules/pkg/index.ts", content: "ignored" });
    await writeFile.run({ path: ".git/hooks/pre.ts", content: "ignored" });
    await writeFile.run({ path: "src/nested/deep/b.ts", content: "export const b = 2;\n" });
    await writeFile.run({ path: ".hidden/c.ts", content: "hidden" });

    const res = (await glob.run({ pattern: "**/*.ts" })) as { files: string[]; total: number; truncated: boolean };
    assert.ok(res.files.includes("src/a.ts"));
    assert.ok(res.files.includes("src/nested/deep/b.ts"));
    assert.ok(!res.files.some((f) => f.startsWith("node_modules/")));
    assert.ok(!res.files.some((f) => f.startsWith(".git/")));
    assert.ok(!res.files.some((f) => f.startsWith(".hidden/")));
    assert.equal(res.files.length, res.total);

    const limited = (await glob.run({ pattern: "**/*.ts", limit: 1 })) as typeof res;
    assert.equal(limited.files.length, 1);
    assert.equal(limited.total, res.total);
    assert.equal(limited.truncated, true);

    const arrayPattern = (await glob.run({ pattern: ["src/*.ts", "list-test/*.txt"] })) as typeof res;
    assert.ok(arrayPattern.files.includes("src/a.ts"));
    assert.ok(arrayPattern.files.includes("list-test/a.txt"));
  });

  it("glob rejects patterns that escape the workspace", async () => {
    await assert.rejects(glob.run({ pattern: "../outside.txt" }), /relative to the workspace/);
    await assert.rejects(glob.run({ pattern: "/etc/*" }), /relative to the workspace/);
    await assert.rejects(glob.run({ pattern: "src/../../*.ts" }), /relative to the workspace/);
    await assert.rejects(glob.run({}), /non-empty string/);
  });

  it("grep searches files with line numbers and filters", async () => {
    await writeFile.run({ path: "grep/a.txt", content: "hello world\nsecond line\nHELLO again\n" });
    await writeFile.run({ path: "grep/b.md", content: "hello markdown\n" });
    await fsp.writeFile(path.join(root, "grep", "bin.dat"), Buffer.from([104, 101, 108, 108, 111, 0, 1]));

    const all = (await grep.run({ pattern: "hello" })) as {
      matches: Array<{ file: string; line: number; text: string }>;
      truncated: boolean;
    };
    assert.deepEqual(
      all.matches.filter((m) => m.file.startsWith("grep/")),
      [
        { file: "grep/a.txt", line: 1, text: "hello world" },
        { file: "grep/b.md", line: 1, text: "hello markdown" },
      ],
    );
    assert.equal(all.truncated, false);

    const insensitive = (await grep.run({ pattern: "hello", ignoreCase: true, path: "grep/a.txt" })) as typeof all;
    assert.equal(insensitive.matches.length, 2);
    assert.equal(insensitive.matches[1]?.line, 3);

    const included = (await grep.run({ pattern: "hello", include: "grep/**/*.md", path: "grep" })) as typeof all;
    assert.deepEqual(included.matches, [{ file: "grep/b.md", line: 1, text: "hello markdown" }]);

    const capped = (await grep.run({ pattern: "hello", path: "grep", maxResults: 1 })) as typeof all;
    assert.equal(capped.matches.length, 1);
    assert.equal(capped.truncated, true);
  });

  it("grep validates regex and paths", async () => {
    await assert.rejects(grep.run({ pattern: "(" }), /invalid regular expression/);
    await assert.rejects(grep.run({ pattern: "x", path: "missing-dir" }), /path not found/);
  });

  it("blocks paths that escape the workspace", async () => {
    for (const bad of ["../outside.txt", "..\\outside.txt", outside, path.join(root, "..", "outside.txt")]) {
      await assert.rejects(readFile.run({ path: bad }), /outside the workspace|file not found/);
    }
    await assert.rejects(writeFile.run({ path: "../escaped.txt", content: "x" }), /outside the workspace/);
    await assert.rejects(readFile.run({ path: "a\0b" }), /NUL byte/);
    await assert.rejects(fsp.stat(path.join(path.dirname(root), "escaped.txt")));
    assert.equal(resolveInWorkspace(root, ".", "test"), root);
  });
});
