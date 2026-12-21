import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildNamespaces, describeToolDeclarations, renderToolDeclarations, renderToolIndex } from "../src/tools/index.js";

const namespaces = buildNamespaces({
  workspaceRoot: "D:\\work",
  approveShell: async () => false,
  askUser: async () => ({ status: "answered", answer: "ok" }),
  runSubagent: async () => ({ text: "ok", stopReason: "end_turn", requests: 1, execCalls: 0 }),
});

describe("tools.describe declarations", () => {
  it("returns the full block for a namespace", () => {
    const docs = describeToolDeclarations(namespaces, "git");
    assert.ok(docs.startsWith("declare namespace tools {\n  namespace git {\n"));
    assert.match(docs, /function status\(\): Promise</);
    assert.match(docs, /function diff\(args\?:/);
    assert.match(docs, /function log\(args\?:/);
    assert.ok(docs.trimEnd().endsWith("}"));
    assert.ok(!docs.includes("namespace fs {"));
    assert.ok(!docs.includes("function describe("));
  });

  it("returns a single tool for namespace.tool and accepts tools. prefixes, whitespace and case differences", () => {
    const single = describeToolDeclarations(namespaces, " web.fetch ");
    assert.ok(single.includes("namespace web {"));
    assert.ok(single.includes("function fetch(args: { url: string"));
    assert.ok(!single.includes("function status("));
    assert.ok(!single.includes("namespace git {"));

    const prefixed = describeToolDeclarations(namespaces, "tools.git.status");
    assert.ok(prefixed.includes("namespace git {"));
    assert.ok(prefixed.includes("function status(): Promise<"));
    assert.ok(!prefixed.includes("function diff("), "only the requested tool is returned");

    const looseCase = describeToolDeclarations(namespaces, "GIT.LOG");
    assert.ok(looseCase.includes("function log(args?:"));

    const withParens = describeToolDeclarations(namespaces, "ask.user()");
    assert.ok(withParens.includes("function user(args: { question: string"));
  });

  it("reports unknown names with helpful lists", () => {
    assert.throws(() => describeToolDeclarations(namespaces, "  "), /tools\.describe\(name\): name must be a non-empty string/);
    assert.throws(
      () => describeToolDeclarations(namespaces, "gt"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.name, "ToolError");
        assert.match(err.message, /unknown namespace or tool "gt"/);
        assert.match(err.message, /Available namespaces: fs \(readFile, /);
        assert.match(err.message, /git \(status, diff, log\)/);
        return true;
      },
    );
    assert.throws(
      () => describeToolDeclarations(namespaces, "git.nope"),
      /unknown tool "git\.nope"\. Available in git: status, diff, log\./,
    );
  });

  it("renders a compact index and declares describe in full declarations", () => {
    const index = renderToolIndex(namespaces);
    assert.ok(index.startsWith("declare namespace tools {"));
    assert.ok(index.includes("function describe(name: string): string;"));
    assert.ok(index.includes("// shell: run"));
    assert.ok(index.includes("// ask: user"));
    assert.ok(index.includes("// agent: run"));
    assert.ok(!index.includes("function run(args:"));
    assert.ok(index.length < renderToolDeclarations(namespaces).length / 3, "the index is much smaller than full declarations");
    assert.ok(renderToolDeclarations(namespaces).includes("function describe(name: string): string;"));
  });
});
