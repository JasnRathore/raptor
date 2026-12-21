import type { TurnStopReason } from "../agent.js";
import { ToolError, type ToolNamespace, type ToolSpec } from "./types.js";
import { asObject, errorMessage, getOptionalPositiveInt, getString } from "./validate.js";

export const AGENT_TOOL = "agent.run";
const DEFAULT_MAX_TURNS = 8;
const MAX_MAX_TURNS = 20;
const MAX_PROMPT_CHARS = 20_000;

/** A validated request to run a self-contained sub-agent task. */
export interface SubagentRequest {
  prompt: string;
  maxTurns: number;
}

export interface SubagentResult {
  /** The sub-agent's final plain-text reply (trimmed). May be partial or empty when stopReason is not "end_turn". */
  text: string;
  stopReason: TurnStopReason;
  requests: number;
  execCalls: number;
}

export type RunSubagent = (request: SubagentRequest, signal?: AbortSignal) => Promise<SubagentResult>;

function parseRequest(args: unknown): SubagentRequest {
  const tool = AGENT_TOOL;
  const o = asObject(args, tool);
  const prompt = getString(o, "prompt", tool).trim();
  if (prompt.length === 0) throw new ToolError(`${tool}: "prompt" must not be blank`);
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new ToolError(`${tool}: "prompt" must be at most ${MAX_PROMPT_CHARS} characters`);
  }
  const maxTurns = getOptionalPositiveInt(o, "maxTurns", tool) ?? DEFAULT_MAX_TURNS;
  if (maxTurns > MAX_MAX_TURNS) {
    throw new ToolError(`${tool}: "maxTurns" must be between 1 and ${MAX_MAX_TURNS}`);
  }
  return { prompt, maxTurns };
}

export function createAgentNamespace(opts: {
  runSubagent: RunSubagent;
  /** Signal for the current exec script, so an interrupt cancels the sub-agent. */
  getSignal?: () => AbortSignal | undefined;
}): ToolNamespace {
  const tools: ToolSpec[] = [
    {
      name: "run",
      description:
        'Run a self-contained task in a fresh sub-agent conversation with the same host tools (except agent.run) and return its final report. Use it to delegate research or verification whose intermediate steps do not need to stay in your context; put everything the sub-agent needs in prompt because it cannot see this conversation. maxTurns defaults to 8 (max 20). Returns { text, stopReason, requests, execCalls }; stopReason is "end_turn" when it finished normally, otherwise "max_turns", "max_tokens" or "refusal" (text may then be partial or empty). Sub-agent runs are serialized, and approvals and permission rules still apply to their tools.',
      signature:
        'function run(args: { prompt: string; maxTurns?: number }): Promise<{ text: string; stopReason: "end_turn" | "max_turns" | "max_tokens" | "refusal"; requests: number; execCalls: number }>;',
      run: async (args: unknown) => {
        const request = parseRequest(args);
        const signal = opts.getSignal?.();
        if (signal?.aborted) throw new ToolError(`${AGENT_TOOL}: interrupted`);
        try {
          const result = await opts.runSubagent(request, signal);
          return {
            text: result.text,
            stopReason: result.stopReason,
            requests: result.requests,
            execCalls: result.execCalls,
          };
        } catch (err) {
          if (err instanceof ToolError) throw err;
          throw new ToolError(`${AGENT_TOOL}: ${errorMessage(err)}`);
        }
      },
    },
  ];
  return { name: "agent", tools };
}
