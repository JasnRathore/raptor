import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatDuration, formatTokens } from "../src/format.js";
import {
  buildChatInstructions,
  buildExecResultMessage,
  buildFirstMessage,
  DEFAULT_MODEL,
} from "../src/prompt.js";
import { buildNamespaces, renderToolDeclarations } from "../src/tools/index.js";
import { formatPlanLabel } from "../src/ui.js";

describe("formatting", () => {
  it("formats token counts compactly", () => {
    assert.equal(formatTokens(0), "0");
    assert.equal(formatTokens(-5), "0");
    assert.equal(formatTokens(950), "950");
    assert.equal(formatTokens(12_400), "12.4k");
    assert.equal(formatTokens(1_000), "1.00k");
    assert.equal(formatTokens(1_200_000), "1.20M");
  });

  it("formats durations", () => {
    assert.equal(formatDuration(420), "420ms");
    assert.equal(formatDuration(8_300), "8.3s");
    assert.equal(formatDuration(125_000), "2m 05s");
  });

  it("formats plan labels", () => {
    assert.equal(formatPlanLabel("claude_free"), "free");
    assert.equal(formatPlanLabel("claude_pro"), "pro");
    assert.equal(formatPlanLabel("claude_max_5x"), "max 5x");
    assert.equal(formatPlanLabel("claude_team_premium"), "team premium");
    assert.equal(formatPlanLabel(""), "unknown");
  });
});

describe("prompt and tool catalog", () => {
  const namespaces = buildNamespaces({
    workspaceRoot: "D:\\work",
    approveShell: async () => false,
    askUser: async () => ({ status: "answered", answer: "ok" }),
    runSubagent: async () => ({ text: "ok", stopReason: "end_turn", requests: 1, execCalls: 0 }),
  });

  it("renders compact declarations for every tool", () => {
    const declarations = renderToolDeclarations(namespaces);
    assert.match(declarations, /^declare namespace tools \{/);
    assert.match(declarations, /namespace fs \{/);
    assert.match(declarations, /namespace shell \{/);
    assert.match(declarations, /namespace git \{/);
    assert.match(declarations, /namespace diagnostics \{/);
    assert.match(declarations, /namespace web \{/);
    assert.match(declarations, /namespace ask \{/);
    assert.match(declarations, /namespace agent \{/);
    assert.match(declarations, /function readFile\(args:/);
    assert.match(declarations, /function run\(args: \{ command: string/);
    assert.match(declarations, /function status\(\): Promise</);
    assert.match(declarations, /function run\(\): Promise<\{ workspaceRoot/);
    assert.match(declarations, /function fetch\(args: \{ url: string/);
    assert.match(declarations, /function user\(args: \{ question: string/);
    assert.match(declarations, /function run\(args: \{ prompt: string/);
    assert.match(declarations, /function describe\(name: string\): string;/);
    assert.ok(declarations.trimEnd().endsWith("}"));
  });

  it("chat instructions embed the declarations, the exec protocol and the helpers", () => {
    const instructions = buildChatInstructions({ workspaceRoot: "D:\\work", platform: "win32", namespaces });
    assert.match(instructions, /Workspace root: D:\\work/);
    assert.match(instructions, /Platform: win32/);
    assert.ok(instructions.includes("```exec\n"), "shows an exec fence example");
    assert.ok(instructions.includes("declare namespace tools {"));
    assert.ok(instructions.includes(renderToolDeclarations(namespaces)));
    assert.match(instructions, /<exec_result status="ok">/);
    assert.match(instructions, /`text\(\.\.\.parts\)`/);
    assert.match(instructions, /`store\(key, value\)`/);
    assert.match(instructions, /`load\(key\)`/);
    assert.match(instructions, /no `exec` block/);
  });

  it("only documents tools that are actually declared", () => {
    const withoutAgent = namespaces.filter((ns) => ns.name !== "agent");
    const instructions = buildChatInstructions({ workspaceRoot: "D:\\work", namespaces: withoutAgent });
    assert.ok(!instructions.includes("tools.agent.run"));
    assert.ok(!instructions.includes("namespace agent {"));
    assert.ok(instructions.includes("tools.ask.user"));
    assert.ok(instructions.includes("tools.diagnostics.run()"));
    const bare = namespaces.filter((ns) => ns.name === "fs");
    const bareInstructions = buildChatInstructions({ workspaceRoot: "D:\\work", namespaces: bare });
    assert.ok(!bareInstructions.includes("tools.git.status"));
    assert.ok(!bareInstructions.includes("tools.diagnostics.run"));
    assert.ok(!bareInstructions.includes("tools.web.fetch"));
    assert.ok(!bareInstructions.includes("tools.ask.user"));
    assert.ok(!bareInstructions.includes("`shell.run`"));
  });

  it("sends a compact tool index instead of full declarations in lazy mode", () => {
    const instructions = buildChatInstructions({ workspaceRoot: "D:\\work", platform: "win32", namespaces, lazyTools: true });
    assert.ok(instructions.includes("Lazy tool declarations"));
    assert.ok(instructions.includes('tools.describe("<namespace>")'));
    assert.ok(instructions.includes("function describe(name: string): string;"));
    assert.ok(instructions.includes("// git: status, diff, log"));
    assert.ok(instructions.includes("// diagnostics: run"));
    assert.ok(instructions.includes("// fs: readFile, writeFile, editFile, listDir, glob, grep"));
    assert.ok(instructions.includes("// agent: run"));
    assert.ok(!instructions.includes("namespace git {"), "full declarations are left out");
    assert.ok(!instructions.includes("function status(): Promise<"), "full signatures are left out");
    assert.ok(!instructions.includes("declare namespace tools {\n  namespace"), "only the index is embedded");
    assert.ok(!buildChatInstructions({ workspaceRoot: "D:\\work", namespaces }).includes("Lazy tool declarations"));
  });

  it("tells the model that replies and sub-agents spend the user's usage limit", () => {
    const instructions = buildChatInstructions({ workspaceRoot: "D:\\work", namespaces });
    assert.ok(instructions.includes("Every reply spends the user's claude.ai usage limit"));
    assert.ok(instructions.includes("Work economically: batch tool calls"));
    assert.ok(instructions.includes("`tools.agent.run` sub-agents spend the same usage limit"));
    const withoutAgent = buildChatInstructions({
      workspaceRoot: "D:\\work",
      namespaces: namespaces.filter((ns) => ns.name !== "agent"),
    });
    assert.ok(withoutAgent.includes("Every reply spends the user's claude.ai usage limit"));
    assert.ok(!withoutAgent.includes("sub-agents spend the same usage limit"), "no sub-agent line without the tool");
  });

  it("wraps the first message with instructions and the user message", () => {
    const first = buildFirstMessage("INSTRUCTIONS", "do the thing");
    assert.equal(
      first,
      [
        "<codemode_instructions>",
        "INSTRUCTIONS",
        "</codemode_instructions>",
        "",
        "<user_message>",
        "do the thing",
        "</user_message>",
      ].join("\n"),
    );
  });

  it("formats exec results as tagged blocks", () => {
    assert.equal(
      buildExecResultMessage([
        { ok: true, content: "hello" },
        { ok: false, content: "Error: boom" },
      ]),
      '<exec_result status="ok">\nhello\n</exec_result>\n\n<exec_result status="error">\nError: boom\n</exec_result>',
    );
  });

  it("has a fallback default model", () => {
    assert.equal(DEFAULT_MODEL, "claude-sonnet-5-5");
  });
});
