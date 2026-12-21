import { createAgentNamespace, type RunSubagent } from "./agent.js";
import { createAskNamespace, type AskUser } from "./ask.js";
import { createFsNamespace } from "./fs.js";
import { createGitNamespace } from "./git.js";
import { createShellNamespace } from "./shell.js";
import { createWebNamespace } from "./web.js";
import type { RuntimeTools, ToolNamespace } from "./types.js";

export { ToolError } from "./types.js";
export type { RuntimeTools, ToolNamespace, ToolSpec } from "./types.js";

export interface ToolRuntimeOptions {
  workspaceRoot: string;
  approveShell: (command: string) => Promise<boolean>;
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
      ...(opts.getSignal ? { getSignal: opts.getSignal } : {}),
    }),
    createGitNamespace({
      workspaceRoot: opts.workspaceRoot,
      ...(opts.getSignal ? { getSignal: opts.getSignal } : {}),
    }),
    createWebNamespace({ ...(opts.getSignal ? { getSignal: opts.getSignal } : {}) }),
    createAskNamespace({ askUser: opts.askUser }),
    createAgentNamespace({
      runSubagent: opts.runSubagent,
      ...(opts.getSignal ? { getSignal: opts.getSignal } : {}),
    }),
  ];
}

/** Render the tool catalog as compact TypeScript declarations for the model. */
export function renderToolDeclarations(namespaces: ToolNamespace[]): string {
  const lines: string[] = ["declare namespace tools {"];
  for (const ns of namespaces) {
    lines.push(`  namespace ${ns.name} {`);
    for (const tool of ns.tools) {
      // Line comments (not JSDoc) so glob examples like "src/**/*.ts" can never close the comment.
      lines.push(`    // ${tool.description}`);
      lines.push(`    ${tool.signature}`);
    }
    lines.push("  }");
  }
  lines.push("}");
  return lines.join("\n");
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
