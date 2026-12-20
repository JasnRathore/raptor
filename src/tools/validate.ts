import { ToolError } from "./types.js";

/** Runtime argument checks. The model writes JavaScript, so TS types are not enforced. */

export function asObject(args: unknown, tool: string): Record<string, unknown> {
  if (args === undefined || args === null) return {};
  if (typeof args !== "object" || Array.isArray(args)) {
    throw new ToolError(`${tool}: expected a single object argument`);
  }
  return args as Record<string, unknown>;
}

export function getString(
  obj: Record<string, unknown>,
  key: string,
  tool: string,
  opts: { allowEmpty?: boolean } = {},
): string {
  const value = obj[key];
  if (typeof value !== "string") {
    throw new ToolError(`${tool}: "${key}" is required and must be a string`);
  }
  if (!opts.allowEmpty && value.length === 0) {
    throw new ToolError(`${tool}: "${key}" must not be empty`);
  }
  return value;
}

export function getOptionalString(
  obj: Record<string, unknown>,
  key: string,
  tool: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.length === 0) {
    throw new ToolError(`${tool}: "${key}" must be a non-empty string when provided`);
  }
  return value;
}

export function getOptionalPositiveInt(
  obj: Record<string, unknown>,
  key: string,
  tool: string,
): number | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new ToolError(`${tool}: "${key}" must be a positive integer when provided`);
  }
  return value;
}

export function getOptionalBoolean(
  obj: Record<string, unknown>,
  key: string,
  tool: string,
): boolean | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new ToolError(`${tool}: "${key}" must be a boolean when provided`);
  }
  return value;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
