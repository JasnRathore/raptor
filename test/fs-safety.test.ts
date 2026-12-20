import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { createFsNamespace } from "../src/tools/fs.js";
import { planEdit } from "../src/tools/fsutil.js";
import type { ToolSpec } from "../src/tools/types.js";

describe("planEdit", () => {
  it("matches exactly when it can", () => {
    const plan = planEdit("one two three", "two", "2", false);
    assert.deepEqual(plan, { count: 1, next: "one 2 three" });
  });

  it("matches an LF oldString in a CRLF file and keeps CRLF", () => {
    const plan = planEdit("a\r\nb\r\nc\r\n", "a\nb", "x\ny", false);
    assert.equal(plan.count, 1);
    assert.equal(plan.next, "x\r\ny\r\nc\r\n");
  });

  it("matches a CRLF oldString in an LF file and keeps LF", () => {
    const plan = planEdit("a\nb\nc\n", "a\r\nb", "x\r\ny", false);
    assert.equal(plan.count, 1);
    assert.equal(plan.next, "x\ny\nc\n");
  });

  it("does not guess in files with mixed line endings", () => {
    assert.equal(planEdit("a\r\nb\nc\n", "a\nb", "x", false).count, 0);
  });

  it("reports ambiguous matches and honours replaceAll", () => {
    assert.equal(planEdit("a b a", "a", "z", false).count, 2);
    assert.equal(planEdit("a b a", "a", "z", true).next, "z b z");
  });

  it("keeps replacement patterns literal", () => {
    assert.equal(planEdit("a b a", "a", "$&", true).next, "$& b $&");
    assert.equal(planEdit("a", "a", "$1", false).next, "$1");
  });

  it("returns the original text when nothing matches", () => {
    assert.deepEqual(planEdit("abc", "zzz", "x", false), { count: 0, next: "abc" });
  });
});

describe("fs tools: CRLF edits, atomic writes, symlink containment", () => {
  let base: string;
  let root: string;
  let outsideDir: string;
  let linkOk = true;
  let readFile: ToolSpec;
  let writeFile: ToolSpec;
  let editFile: ToolSpec;
  let listDir: ToolSpec;

  const pick = (name: string): ToolSpec => {
    const found = createFsNamespace(root).tools.find((t) => t.name === name);
    assert.ok(found, "tool " + name + " exists");
    return found;
  };

  before(async () => {
    base = await fsp.mkdtemp(path.join(os.tmpdir(), "codemode-fssafe-"));
    root = path.join(base, "workspace");
    outsideDir = path.join(base, "outside");
    await fsp.mkdir(root, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });
    await fsp.writeFile(path.join(outsideDir, "secret.txt"), "secret", "utf8");
    await fsp.mkdir(path.join(root, "real"), { recursive: true });
    await fsp.writeFile(path.join(root, "real", "a.txt"), "inside", "utf8");
    try {
      await fsp.symlink(outsideDir, path.join(root, "escape"), "junction");
      await fsp.symlink(path.join(root, "real"), path.join(root, "inner"), "junction");
    } catch {
      linkOk = false;
    }
    readFile = pick("readFile");
    writeFile = pick("writeFile");
    editFile = pick("editFile");
    listDir = pick("listDir");
  });

  after(async () => {
    await fsp.rm(base, { recursive: true, force: true });
  });

  it("editFile matches LF text in a CRLF file and preserves CRLF", async () => {
    await fsp.writeFile(path.join(root, "crlf.txt"), "l1\r\nl2\r\nl3\r\n", "utf8");
    const res = (await editFile.run({ path: "crlf.txt", oldString: "l1\nl2", newString: "A\nB" })) as {
      replacements: number;
    };
    assert.equal(res.replacements, 1);
    assert.equal(await fsp.readFile(path.join(root, "crlf.txt"), "utf8"), "A\r\nB\r\nl3\r\n");
  });

  it("editFile still fails loudly on mixed line endings", async () => {
    await fsp.writeFile(path.join(root, "mixed.txt"), "a\r\nb\nc\n", "utf8");
    await assert.rejects(() => editFile.run({ path: "mixed.txt", oldString: "a\nb", newString: "x" }), /not found/);
    assert.equal(await fsp.readFile(path.join(root, "mixed.txt"), "utf8"), "a\r\nb\nc\n");
  });

  it("writeFile and editFile leave no temporary files behind", async () => {
    await writeFile.run({ path: "atomic.txt", content: "first\n" });
    await writeFile.run({ path: "atomic.txt", content: "second\n" });
    await editFile.run({ path: "atomic.txt", oldString: "second", newString: "third" });
    assert.equal(await fsp.readFile(path.join(root, "atomic.txt"), "utf8"), "third\n");
    const names = await fsp.readdir(root);
    assert.deepEqual(names.filter((n) => n.endsWith(".tmp")), []);
  });

  it("refuses to read, write, edit or list through a link that leaves the workspace", async (t) => {
    if (!linkOk) {
      t.skip("symlinks/junctions are not available here");
      return;
    }
    await assert.rejects(() => readFile.run({ path: "escape/secret.txt" }), /outside the workspace/);
    await assert.rejects(() => writeFile.run({ path: "escape/new.txt", content: "x" }), /outside the workspace/);
    await assert.rejects(
      () => editFile.run({ path: "escape/secret.txt", oldString: "secret", newString: "changed" }),
      /outside the workspace/,
    );
    await assert.rejects(() => listDir.run({ path: "escape" }), /outside the workspace/);
    assert.equal(await fsp.readFile(path.join(outsideDir, "secret.txt"), "utf8"), "secret");
    await assert.rejects(() => fsp.access(path.join(outsideDir, "new.txt")));
  });

  it("still allows links that stay inside the workspace", async (t) => {
    if (!linkOk) {
      t.skip("symlinks/junctions are not available here");
      return;
    }
    const res = (await readFile.run({ path: "inner/a.txt" })) as { content: string; path: string };
    assert.equal(res.content, "inside");
    assert.equal(res.path, "inner/a.txt");
  });
});
