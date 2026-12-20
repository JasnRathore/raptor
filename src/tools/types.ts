/**
 * A tool failed in a way the model should see and react to (missing file,
 * ambiguous edit, denied approval, ...). The message is sent back to the model
 * as a tool error without a noisy stack trace.
 */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export interface ToolSpec {
  /** Function name inside its namespace, e.g. `readFile`. */
  name: string;
  /** Short description rendered as a JSDoc comment above the declaration. */
  description: string;
  /** TypeScript declaration line, e.g. `function readFile(args: {...}): Promise<...>;` */
  signature: string;
  /** Host implementation. Arguments come from the sandbox and must be validated. */
  run: (args: any) => Promise<unknown>;
}

export interface ToolNamespace {
  name: string;
  tools: ToolSpec[];
}

/** `tools` object injected into the sandbox: namespace -> function name -> host function. */
export type RuntimeTools = Record<string, Record<string, (args?: unknown) => Promise<unknown>>>;
