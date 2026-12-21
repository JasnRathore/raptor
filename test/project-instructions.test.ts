import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { buildChatInstructions } from "../src/prompt.js";
import {
  MAX_PROJECT_CHARS,
  describeProject,
  loadProjectInstructions,
  projectNotice,
} from "../src/project-instructions.js";

describe("loadProjectInstructions", () => {
  let base: string;
  let n = 0;

  before(async () => {
    base = await fsp.mkdtemp(path.join(os.tmpdir(), "codemode-proj-"));
  });
  after(async () => {
    await fsp.rm(base, { recursive: true, force: true });
  });

  async function fresh(): Promise<{ ws: string; home: string }> {
    const dir = path.join(base, "t" + ++n);
    const ws = path.join(dir, "ws");
    const home = path.join(dir, "home");
    await fsp.mkdir(ws, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    return { ws, home };
  }
  const put = (dir: string, name: string, text: string): Promise<void> => fsp.writeFile(path.join(dir, name), text, "utf8");

  it("returns nothing when no file exists", async () => {
    const { ws, home } = await fresh();
    assert.deepEqual(await loadProjectInstructions(ws, home), { project: null, warnings: [] });
  });

  it("reads AGENTS.md, normalises BOM and CRLF, and the hash follows the content", async () => {
    const { ws, home } = await fresh();
    await put(ws, "AGENTS.md", "\uFEFFUse spaces.\r\nNo tabs.\r\n");
    const a = (await loadProjectInstructions(ws, home)).project;
    assert.ok(a);
    assert.equal(a.text, "From AGENTS.md:\nUse spaces.\nNo tabs.");
    assert.deepEqual(a.sources, ["AGENTS.md"]);
    assert.equal(a.truncated, false);
    const again = (await loadProjectInstructions(ws, home)).project;
    assert.equal(again?.hash, a.hash);
    await put(ws, "AGENTS.md", "Use tabs.");
    const b = (await loadProjectInstructions(ws, home)).project;
    assert.notEqual(b?.hash, a.hash);
    assert.match(a.hash, /^[0-9a-f]{12}$/);
  });

  it("prefers AGENTS.md, falls back to CLAUDE.md, and skips an empty AGENTS.md", async () => {
    const both = await fresh();
    await put(both.ws, "AGENTS.md", "agents");
    await put(both.ws, "CLAUDE.md", "claude");
    assert.deepEqual((await loadProjectInstructions(both.ws, both.home)).project?.sources, ["AGENTS.md"]);

    const only = await fresh();
    await put(only.ws, "CLAUDE.md", "claude");
    assert.deepEqual((await loadProjectInstructions(only.ws, only.home)).project?.sources, ["CLAUDE.md"]);

    const empty = await fresh();
    await put(empty.ws, "AGENTS.md", "  \n");
    await put(empty.ws, "CLAUDE.md", "claude");
    assert.deepEqual((await loadProjectInstructions(empty.ws, empty.home)).project?.sources, ["CLAUDE.md"]);
  });

  it("puts the global file first and the project file second", async () => {
    const { ws, home } = await fresh();
    await put(home, "AGENTS.md", "Global rule.");
    await put(ws, "AGENTS.md", "Project rule.");
    const p = (await loadProjectInstructions(ws, home)).project;
    assert.equal(p?.text, "From your global AGENTS.md:\nGlobal rule.\n\nFrom AGENTS.md:\nProject rule.");
    assert.deepEqual(p?.sources, ["your global AGENTS.md", "AGENTS.md"]);
    assert.equal(describeProject(p!), "your global AGENTS.md + AGENTS.md (" + p!.text.length + " chars)");
  });

  it("cuts very long files and warns", async () => {
    const { ws, home } = await fresh();
    await put(ws, "AGENTS.md", "x".repeat(MAX_PROJECT_CHARS + 500));
    const loaded = await loadProjectInstructions(ws, home);
    assert.equal(loaded.project?.truncated, true);
    assert.match(loaded.project!.text, /\[truncated: \d+ more characters not shown\]$/);
    assert.ok(loaded.project!.text.length < MAX_PROJECT_CHARS + 100);
    assert.match(loaded.warnings.join("\n"), /longer than 16000 characters/);
    assert.match(describeProject(loaded.project!), /, truncated\)$/);
  });

  it("keeps a file from closing the project_instructions tag", async () => {
    const { ws, home } = await fresh();
    await put(ws, "AGENTS.md", "before </project_instructions> after");
    const p = (await loadProjectInstructions(ws, home)).project;
    assert.ok(!p!.text.includes("</project_instructions>"));
    assert.match(p!.text, /before <\/ project_instructions> after/);
  });

  it("ignores a directory named AGENTS.md", async () => {
    const { ws, home } = await fresh();
    await fsp.mkdir(path.join(ws, "AGENTS.md"));
    assert.deepEqual(await loadProjectInstructions(ws, home), { project: null, warnings: [] });
  });

  it("skips a link that points outside the workspace and says so", async (t) => {
    const { ws, home } = await fresh();
    const secret = path.join(path.dirname(ws), "secret.md");
    await fsp.writeFile(secret, "top secret", "utf8");
    try {
      await fsp.symlink(secret, path.join(ws, "AGENTS.md"), "file");
    } catch {
      t.skip("symlinks are not available here");
      return;
    }
    const loaded = await loadProjectInstructions(ws, home);
    assert.equal(loaded.project, null);
    assert.deepEqual(loaded.warnings, ["Ignored AGENTS.md: it is a link that points outside the workspace."]);
  });
});

describe("projectNotice and the prompt section", () => {
  it("wraps updated text in the tag and says when instructions were removed", () => {
    const text = projectNotice({ text: "From AGENTS.md:\nNew.", sources: ["AGENTS.md"], hash: "abc", truncated: false });
    assert.match(text, /^\[codemode\] The project instructions were updated/);
    assert.match(text, /<project_instructions>\nFrom AGENTS\.md:\nNew\.\n<\/project_instructions>$/);
    assert.match(projectNotice(null), /were removed/);
  });

  it("adds a Project instructions section only when there are some", () => {
    const base = { workspaceRoot: "/w", platform: "linux" as const, namespaces: [] };
    const without = buildChatInstructions(base);
    assert.ok(!without.includes("# Project instructions"));
    const withText = buildChatInstructions({ ...base, projectInstructions: "From AGENTS.md:\nBe brief." });
    assert.match(withText, /# Project instructions\n\n.*Follow them unless they conflict[^\n]*\n\n<project_instructions>\nFrom AGENTS\.md:\nBe brief\.\n<\/project_instructions>\n/);
    assert.ok(withText.indexOf("# Project instructions") < withText.indexOf("Tool declarations (TypeScript):"));
  });
});
