import { ToolError, type ToolNamespace, type ToolSpec } from "./types.js";
import { asObject, getString } from "./validate.js";

export const ASK_TOOL = "ask.user";
const MAX_QUESTION_CHARS = 2_000;
const MAX_OPTIONS = 20;
const MAX_OPTION_CHARS = 200;
const MAX_DEFAULT_CHARS = 500;

/** What the model asked the user. Already validated and normalized. */
export interface AskUserRequest {
  question: string;
  /** Numbered choices, shown as `1. …`, `2. …`. */
  options?: string[];
  /** Returned when the user presses Enter on an empty line. */
  default?: string;
}

/** How the host answered (or refused) a question. */
export type AskUserOutcome =
  | { status: "answered"; answer: string }
  | { status: "cancelled" }
  | { status: "aborted" }
  | { status: "unavailable" };

export type AskUser = (request: AskUserRequest) => Promise<AskUserOutcome>;

function parseRequest(args: unknown): AskUserRequest {
  const tool = ASK_TOOL;
  const o = asObject(args, tool);
  const question = getString(o, "question", tool).trim();
  if (question.length === 0) throw new ToolError(`${tool}: "question" must not be blank`);
  if (question.length > MAX_QUESTION_CHARS) {
    throw new ToolError(`${tool}: "question" must be at most ${MAX_QUESTION_CHARS} characters`);
  }

  let options: string[] | undefined;
  const rawOptions = o["options"];
  if (rawOptions !== undefined && rawOptions !== null) {
    if (!Array.isArray(rawOptions)) {
      throw new ToolError(`${tool}: "options" must be an array of strings when provided`);
    }
    if (rawOptions.length > MAX_OPTIONS) {
      throw new ToolError(`${tool}: "options" must have at most ${MAX_OPTIONS} entries`);
    }
    const cleaned: string[] = [];
    for (const item of rawOptions) {
      if (typeof item !== "string") {
        throw new ToolError(`${tool}: every entry in "options" must be a string`);
      }
      const option = item.replace(/\s+/g, " ").trim();
      if (option.length === 0) throw new ToolError(`${tool}: "options" entries must not be empty`);
      if (option.length > MAX_OPTION_CHARS) {
        throw new ToolError(`${tool}: "options" entries must be at most ${MAX_OPTION_CHARS} characters`);
      }
      cleaned.push(option);
    }
    if (cleaned.length > 0) options = cleaned;
  }

  let fallback: string | undefined;
  const rawDefault = o["default"];
  if (rawDefault !== undefined && rawDefault !== null) {
    if (typeof rawDefault !== "string") {
      throw new ToolError(`${tool}: "default" must be a string when provided`);
    }
    const trimmed = rawDefault.trim();
    if (trimmed.length === 0) throw new ToolError(`${tool}: "default" must not be empty when provided`);
    if (trimmed.length > MAX_DEFAULT_CHARS) {
      throw new ToolError(`${tool}: "default" must be at most ${MAX_DEFAULT_CHARS} characters`);
    }
    if (options !== undefined) {
      const match = options.find((option) => option.toLowerCase() === trimmed.toLowerCase());
      if (match === undefined) {
        throw new ToolError(`${tool}: "default" must match one of the "options" when both are provided`);
      }
      fallback = match;
    } else {
      fallback = trimmed;
    }
  }

  return {
    question,
    ...(options !== undefined ? { options } : {}),
    ...(fallback !== undefined ? { default: fallback } : {}),
  };
}

export function createAskNamespace(opts: { askUser: AskUser }): ToolNamespace {
  const tools: ToolSpec[] = [
    {
      name: "user",
      description:
        'Ask the user a question in the terminal and return their typed answer. Use it only when you genuinely need the user\'s decision or information you cannot find yourself. options are shown as numbered choices: the user can reply with a number, type an option word-for-word, or type any other answer (free text is returned trimmed). default is returned when they press Enter on an empty line. The exec timeout is paused while waiting. Fails in non-interactive runs (no terminal input), so fall back to stating your assumption there.',
      signature:
        "function user(args: { question: string; options?: string[]; default?: string }): Promise<{ answer: string }>;",
      run: async (args: unknown) => {
        const request = parseRequest(args);
        const outcome = await opts.askUser(request);
        switch (outcome.status) {
          case "answered":
            return { answer: outcome.answer };
          case "cancelled":
            throw new ToolError(
              `${ASK_TOOL}: the user cancelled the question without answering. Continue without their answer or explain what you need in your reply.`,
            );
          case "aborted":
            throw new ToolError(`${ASK_TOOL}: interrupted`);
          case "unavailable":
            throw new ToolError(
              `${ASK_TOOL}: cannot ask the user — this run is non-interactive (no terminal input is available). Make your best judgment from what you have, or explain what you need in your reply.`,
            );
        }
      },
    },
  ];
  return { name: "ask", tools };
}
