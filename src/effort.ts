export type EffortLevel = "low" | "medium" | "high";

export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high"];

const ALIASES = new Map<string, EffortLevel>([
  ["low", "low"],
  ["min", "low"],
  ["medium", "medium"],
  ["med", "medium"],
  ["default", "medium"],
  ["high", "high"],
  ["max", "high"],
]);

export function parseEffort(input: string): EffortLevel | null {
  return ALIASES.get(input.trim().toLowerCase()) ?? null;
}

const GUIDANCE: Record<EffortLevel, string> = {
  low: "Work quickly: explore only what you need, use as few steps as you can, keep answers short, and skip optional verification.",
  medium: "Normal effort: explore as needed and verify your changes before finishing.",
  high: "Work thoroughly: explore widely, consider edge cases, verify with tests and the typecheck, and double-check your work before finishing.",
};

/** What the level means for the person using freecode; GUIDANCE is the wording for Claude. */
const SUMMARY: Record<EffortLevel, string> = {
  low: "Quicker, shorter answers with less checking.",
  medium: "A balance of speed and checking.",
  high: "More thorough work and checking; can take longer and use more of your usage limit.",
};

export function effortSummary(level: EffortLevel): string {
  return SUMMARY[level];
}

export function effortGuidance(level: EffortLevel): string {
  return GUIDANCE[level];
}

/** For the injected instructions of a new conversation. */
export function effortNote(level: EffortLevel): string {
  return "Effort: " + level + ". " + GUIDANCE[level];
}

/** Sent ahead of the next user message when the level changes mid-conversation. */
export function effortNotice(level: EffortLevel): string {
  return "[freecode] Effort changed to " + level + ". " + GUIDANCE[level];
}
