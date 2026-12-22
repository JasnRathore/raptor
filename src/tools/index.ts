import { createAgentNamespace, type RunSubagent } from "./agent.js";
import { createAskNamespace, type AskUser } from "./ask.js";
import { createDiagnosticsNamespace } from "./diagnostics.js";
import { createFsNamespace } from "./fs.js";
import { createGitNamespace } from "./git.js";
import { createShellNamespace } from "./shell.js";
import { createSkillsNamespace, type Skill } from "../skills.js";
import { createWebNamespace } from "./web.js";
import { ToolError, type RuntimeTools, type ToolNamespace, type ToolSpec } from "./types.js";

export { ToolError } from "./types.js";
export type { RuntimeTools, ToolNamespace, ToolSpec } from "./types.js";

export interface ToolRuntimeOptions {
  workspaceRoot: string;
  /** Loaded skills; adds tools.skills.load. */
  skills?: () => readonly Skill[];
  approveShell: (command: string) => Promise<boolean | string>;
  /** Output of a running shell command, as it arrives. */
  onShellOutput?: (chunk: string) => void;
  /** Asks the user a question from inside an exec script (`tools.ask.user`). */
  askUser: AskUser;
  /** Runs a self-contained sub-agent task (`tools.agent.run`). */
  runSubagent: RunSubagent;
  /** Abort signal for the current turn (interrupts running shell commands). */
  getSignal?: () => AbortSignal | undefined;
}

export function buildNamespaces(opts: ToolRuntimeOptions): ToolNamespace[] {
  return [
    createFsNamespace(opts.workspaceRoot),
    createShellNamespace({
      workspaceRoot: opts.workspaceRoot,
      approve: opts.approveShell,
      ...(opts.onShellOutput ? { onOutput: opts.onShellOutput } : {}),
      ...(opts.getSignal ? { getSignal: opts.getSignal } : {}),
    }),
    createGitNamespace({
      workspaceRoot: opts.workspaceRoot,
      ...(opts.getSignal ? { getSignal: opts.getSignal } : {}),
    }),
    createDiagnosticsNamespace({ workspaceRoot: opts.workspaceRoot }),
    createWebNamespace({ ...(opts.getSignal ? { getSignal: opts.getSignal } : {}) }),
    createAskNamespace({ askUser: opts.askUser }),
    createAgentNamespace({
      runSubagent: opts.runSubagent,
      ...(opts.getSignal ? { getSignal: opts.getSignal } : {}),
    }),
    ...(opts.skills ? [createSkillsNamespace(opts.skills)] : []),
  ];
}

function renderNamespaceLines(ns: ToolNamespace, tools: ToolSpec[], indent: string): string[] {
  const lines: string[] = [`${indent}namespace ${ns.name} {`];
  for (const tool of tools) {
    // Line comments (not JSDoc) so glob examples like "src/**/*.ts" can never close the comment.
    lines.push(`${indent}  // ${tool.description}`);
    lines.push(`${indent}  ${tool.signature}`);
  }
  lines.push(`${indent}}`);
  return lines;
}

/** Render the tool catalog as compact TypeScript declarations for the model. */
export function renderToolDeclarations(namespaces: ToolNamespace[]): string {
  const lines: string[] = [
    "declare namespace tools {",
    "  // Meta helper: returns the full declarations above for one namespace or tool, e.g. tools.describe(\"git\") or tools.describe(\"git.status\").",
    "  function describe(name: string): string;",
  ];
  for (const ns of namespaces) lines.push(...renderNamespaceLines(ns, ns.tools, "  "));
  lines.push("}");
  return lines.join("\n");
}

/**
 * Compact lazy catalog: namespace and tool names only, plus the `tools.describe`
 * declaration. Used when `--lazy-tools` is on so the first message stays small;
 * the model fetches full declarations on demand with `tools.describe(...)`.
 */
export function renderToolIndex(namespaces: ToolNamespace[]): string {
  const lines: string[] = [
    "declare namespace tools {",
    "  // Lazy tool declarations: only names are listed. Call tools.describe(\"<namespace>\") or tools.describe(\"<namespace>.<fn>\") for the full TypeScript declaration and description before using a namespace for the first time.",
    "  function describe(name: string): string;",
  ];
  for (const ns of namespaces) {
    const names = ns.tools.map((t) => t.name).join(", ");
    lines.push(`  // ${ns.name}: ${names}`);
  }
  lines.push("}");
  return lines.join("\n");
}

function unknownDescribeError(namespaces: ToolNamespace[], query: string, namespace?: ToolNamespace): ToolError {
  if (namespace !== undefined) {
    const names = namespace.tools.map((t) => t.name).join(", ");
    return new ToolError(
      `tools.describe: unknown tool "${query}". Available in ${namespace.name}: ${names}. Call tools.describe("${namespace.name}") to list them all.`,
    );
  }
  const list = namespaces.map((ns) => `${ns.name} (${ns.tools.map((t) => t.name).join(", ")})`).join("; ");
  return new ToolError(
    `tools.describe: unknown namespace or tool "${query}". Available namespaces: ${list}. Call tools.describe("<namespace>") or tools.describe("<namespace>.<fn>").`,
  );
}

/**
 * Resolve a `tools.describe(name)` request against the declared namespaces.
 * Accepts a namespace ("git"), or a tool as "git.status" / "tools.git.status".
 */
export function describeToolDeclarations(namespaces: ToolNamespace[], rawName: string): string {
  const query = rawName.trim();
  const bare = query.replace(/^tools\./, "").replace(/\(\)$/, "");
  if (bare.length === 0) {
    throw new ToolError('tools.describe(name): name must be a non-empty string such as "git" or "git.status"');
  }
  const lower = bare.toLowerCase();
  const dot = bare.indexOf(".");
  if (dot < 0) {
    const ns = namespaces.find((n) => n.name === bare) ?? namespaces.find((n) => n.name.toLowerCase() === lower);
    if (ns === undefined) throw unknownDescribeError(namespaces, query);
    return ["declare namespace tools {", ...renderNamespaceLines(ns, ns.tools, "  "), "}"].join("\n");
  }
  const nsPart = bare.slice(0, dot);
  const toolPart = bare.slice(dot + 1);
  const ns =
    namespaces.find((n) => n.name === nsPart) ?? namespaces.find((n) => n.name.toLowerCase() === nsPart.toLowerCase());
  if (ns === undefined) throw unknownDescribeError(namespaces, query);
  const tool =
    ns.tools.find((t) => t.name === toolPart) ??
    ns.tools.find((t) => t.name.toLowerCase() === toolPart.toLowerCase());
  if (tool === undefined) throw unknownDescribeError(namespaces, query, ns);
  return ["declare namespace tools {", ...renderNamespaceLines(ns, [tool], "  "), "}"].join("\n");
}

/** Build the `tools` object exposed inside the sandbox from the registry. */
export function buildRuntimeTools(namespaces: ToolNamespace[]): RuntimeTools {
  const runtime: RuntimeTools = {};
  for (const ns of namespaces) {
    const group: Record<string, (args?: unknown) => Promise<unknown>> = {};
    for (const tool of ns.tools) {
      group[tool.name] = (args?: unknown) => Promise.resolve().then(() => tool.run(args));
    }
    runtime[ns.name] = group;
  }
  return runtime;
}

export function listToolNames(namespaces: ToolNamespace[]): string[] {
  return namespaces.flatMap((ns) => ns.tools.map((t) => `tools.${ns.name}.${t.name}`));
}
