import { askLine as ask } from "./ask.js";
import type { PromptReader } from "./input.js";
import type { Verdict } from "./rules.js";
import type { Ui } from "./ui.js";

/** What the user chose to always allow. Saved with the session, so it survives a restart. */
export interface Grants {
  allShell: boolean;
  prefixes: string[];
  allWrites: boolean;
}

export function noGrants(): Grants {
  return { allShell: false, prefixes: [], allWrites: false };
}

export interface ShellApprovalOptions {
  /** Shared, mutable: replaced contents when another session is resumed. */
  grants?: Grants;
  /** Called after the user adds a grant. */
  onGrant?: () => void;
  /** Allow every command without asking (`--yes`, or permission mode auto). A function is checked on every command. */
  autoApprove: boolean | (() => boolean);
  /** The user's rules for a command: allow skips the prompt, ask forces it in every mode, deny refuses. */
  shellVerdict?: (command: string) => Verdict | null;
  /** The reader to ask on, or null when running non-interactively (deny by default). */
  reader: PromptReader | null;
  ui: Ui;
  /** Working directory of shell commands, shown in the approval prompt. */
  cwd?: string;
  /** Signal for the current turn (or exec script), so an interrupt cancels a pending prompt. */
  getSignal: () => AbortSignal | undefined;
  /** Called when the approval prompt starts waiting for the user (e.g. to pause the exec timeout). */
  onWaitStart?: () => void;
  /** Called when that wait ends. Paired with `onWaitStart`. */
  onWaitEnd?: () => void;
  /** Called when the user answers "q" at the approval prompt. */
  onQuit: () => void;
}

/** true = approved; false = denied; a string = denied, with the reason the user typed for Claude. */
export type ApprovalDecision = boolean | string;

export type ShellApprover = (command: string) => Promise<ApprovalDecision>;

/** The reason in an answer like "n use pnpm instead" or "no, not that file", else null. */
export function denialReason(answer: string): string | null {
  const match = /^\s*no?(?:\s*[,:;]\s*|\s+)(\S[\s\S]*)$/i.exec(answer);
  return match === null ? null : (match[1] as string).trim();
}

/**
 * The prefix remembered by "always": the command's first token (e.g. `npm` for
 * `npm test`). Commands that begin with an env assignment or a quoted path have
 * no safe short prefix, so the whole command is used instead.
 */
export function commandPrefix(command: string): string {
  const trimmed = command.trim();
  if (trimmed.length === 0) return "";
  const first = trimmed.split(/\s+/, 1)[0] ?? "";
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(first)) return trimmed;
  return first;
}

/** True when `command` is `prefix` itself or starts with `prefix` followed by whitespace. */
export function commandMatchesPrefix(command: string, prefix: string): boolean {
  if (prefix.length === 0) return false;
  const trimmed = command.trim();
  if (trimmed === prefix) return true;
  return trimmed.startsWith(prefix) && /\s/.test(trimmed.charAt(prefix.length));
}

/**
 * Gate for `tools.shell.run`. Every shell command the model asks for passes
 * through here: auto-approved with `--yes`, otherwise the user must answer the
 * prompt. Non-interactive runs deny by default.
 *
 * Answers: y = run once, n = deny, a = always allow this command prefix for the
 * session, s = allow every command for the session, q = quit. Anything else
 * re-prompts instead of denying by accident.
 */
export function createShellApprover(opts: ShellApprovalOptions): ShellApprover {
  const { ui } = opts;
  const c = ui.c;
  const grants = opts.grants ?? noGrants();

  const denyNonInteractive = (command: string, forcedBy: string | null): false => {
    ui.printWarning(
      forcedBy === null
        ? `shell command denied (running non-interactively without --yes): ${command}`
        : `shell command denied (your rule ${forcedBy} needs approval and this run is non-interactive): ${command}`,
    );
    return false;
  };

  const approveNow = async (command: string, signal: AbortSignal | undefined): Promise<ApprovalDecision> => {
    const verdict = opts.shellVerdict?.(command) ?? null;
    if (verdict?.action === "deny") {
      ui.printWarning(`shell command blocked by your rule ${verdict.rule.text}: ${command}`);
      return false;
    }
    if (verdict?.action === "allow") return true;
    const forced = verdict?.action === "ask";
    const auto = typeof opts.autoApprove === "function" ? opts.autoApprove() : opts.autoApprove;
    if (!forced && (auto || grants.allShell)) return true;
    if (!forced && grants.prefixes.some((prefix) => commandMatchesPrefix(command, prefix))) return true;
    const reader = opts.reader;
    if (reader === null) return denyNonInteractive(command, forced && verdict !== null ? verdict.rule.text : null);
    if (signal?.aborted) return false;

    const cwd = opts.cwd ?? process.cwd();
    const prefix = commandPrefix(command);
    const prefixLabel = prefix.length > 0 ? `${prefix} …` : "this command";
    // Hide the running spinner while the prompt is on screen: its redraws
    // would otherwise overwrite the question. Also pause the exec timeout so
    // time spent deciding does not count against the script's budget.
    const resumeSpinner = ui.suspendSpinner();
    opts.onWaitStart?.();
    try {
      if (forced && verdict !== null) ui.printInfo("  (your rule: " + verdict.rule.text + ")", { force: true });
      ui.printShellApprovalRequest(command, cwd);
      const prompt =
        `  Allow? ${c.bold("y")}es · ${c.bold("n")}o · ${c.bold("a")}lways allow "${prefixLabel}" · ` +
        `${c.bold("s")}ession · ${c.bold("q")}uit · ${c.bold("n <why>")} › `;

      for (;;) {
        const outcome = await ask(reader, prompt, signal, { remember: false, kind: "approval" });
        if (outcome.kind === "aborted") {
          ui.printInfo("  Cancelled.");
          return false;
        }
        if (outcome.answer === null) return false;
        const choice = outcome.answer.trim().toLowerCase();

        if (choice === "y" || choice === "yes") return true;
        if (choice === "n" || choice === "no") return false;
        const reason = denialReason(outcome.answer);
        if (reason !== null) return reason;
        if (choice === "a" || choice === "always") {
          if (prefix.length > 0) {
            if (!grants.prefixes.includes(prefix)) grants.prefixes.push(prefix);
            ui.printInfo(`  Commands starting with "${prefix}" will be allowed without asking for the rest of this session.`);
          } else {
            grants.allShell = true;
            ui.printInfo("  Shell commands will be allowed without asking for the rest of this session.");
          }
          opts.onGrant?.();
          return true;
        }
        if (choice === "s" || choice === "session") {
          grants.allShell = true;
          opts.onGrant?.();
          ui.printInfo("  All shell commands will be allowed without asking for the rest of this session.");
          return true;
        }
        if (choice === "q" || choice === "quit") {
          opts.onQuit();
          return false;
        }
        ui.printInfo(
          `  Please answer y (yes), n (no), a (always allow "${prefixLabel}"), s (session), or q (quit).`,
        );
      }
    } finally {
      opts.onWaitEnd?.();
      resumeSpinner();
    }
  };

  // Scripts can start several shell.run calls at once (Promise.all). Serialize
  // the prompts so only one question is pending on the reader at a time. The
  // signal is captured now, not when the queued turn comes: a script can end
  // (or time out) before its queued approval ever gets to prompt.
  let queue: Promise<unknown> = Promise.resolve();
  return (command: string): Promise<ApprovalDecision> => {
    const signal = opts.getSignal();
    const result = queue.then(() => approveNow(command, signal));
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}

/** A file change waiting for the user's approval (permission mode ask). */
export interface WriteRequest {
  tool: string;
  path: string;
  /** Lines to show before asking: "- old", "+ new" for edits. */
  preview: string[];
  /** True when a user rule (not the permission mode) asks for this approval: "all changes" does not apply. */
  forced?: boolean;
}

export type WriteApprover = (request: WriteRequest) => Promise<ApprovalDecision>;

export interface WriteApprovalOptions {
  grants?: Grants;
  onGrant?: () => void;
  /** The reader to ask on, or null when running non-interactively (deny). */
  reader: PromptReader | null;
  ui: Ui;
  getSignal: () => AbortSignal | undefined;
  onWaitStart?: () => void;
  onWaitEnd?: () => void;
  onQuit: () => void;
}

/**
 * Gate for file changes in permission mode "ask". Answers: y = apply, n = deny,
 * a = apply this and every later change this session, q = quit. Prompts are
 * serialized like shell approvals, and non-interactive runs deny.
 */
export function createWriteApprover(opts: WriteApprovalOptions): WriteApprover {
  const { ui } = opts;
  const c = ui.c;
  const grants = opts.grants ?? noGrants();

  const approveNow = async (request: WriteRequest, signal: AbortSignal | undefined): Promise<ApprovalDecision> => {
    if (grants.allWrites && request.forced !== true) return true;
    const reader = opts.reader;
    if (reader === null) {
      ui.printWarning(
        request.forced === true
          ? "file change denied (your ask rule needs approval and this run is non-interactive): " + request.tool + " " + request.path
          : "file change denied (permission mode ask, running non-interactively): " + request.tool + " " + request.path,
      );
      return false;
    }
    if (signal?.aborted) return false;

    const resumeSpinner = ui.suspendSpinner();
    opts.onWaitStart?.();
    try {
      ui.printInfo("  " + request.tool + " " + request.path, { force: true });
      for (const line of request.preview) ui.printInfo("    " + line, { force: true });
      const prompt =
        request.forced === true
          ? "  Apply? " + c.bold("y") + "es \u00b7 " + c.bold("n") + "o \u00b7 " + c.bold("q") + "uit \u00b7 " + c.bold("n <why>") + " \u203a "
          :        "  Apply? " + c.bold("y") + "es \u00b7 " + c.bold("n") + "o \u00b7 " + c.bold("a") + "ll changes this session \u00b7 " + c.bold("q") + "uit \u00b7 " + c.bold("n <why>") + " \u203a ";

      for (;;) {
        const outcome = await ask(reader, prompt, signal, { remember: false, kind: "write-approval" });
        if (outcome.kind === "aborted") {
          ui.printInfo("  Cancelled.");
          return false;
        }
        if (outcome.answer === null) return false;
        const choice = outcome.answer.trim().toLowerCase();
        if (choice === "y" || choice === "yes") return true;
        if (choice === "n" || choice === "no") return false;
        const reason = denialReason(outcome.answer);
        if (reason !== null) return reason;
        if (request.forced !== true && (choice === "a" || choice === "all" || choice === "always")) {
          grants.allWrites = true;
          opts.onGrant?.();
          ui.printInfo("  File changes will be applied without asking for the rest of this session.");
          return true;
        }
        if (choice === "q" || choice === "quit") {
          opts.onQuit();
          return false;
        }
        ui.printInfo(
          "  Please answer y (yes), n (no), " + (request.forced === true ? "or q (quit)." : "a (all changes this session), or q (quit)."),
        );
      }
    } finally {
      opts.onWaitEnd?.();
      resumeSpinner();
    }
  };

  let queue: Promise<unknown> = Promise.resolve();
  return (request: WriteRequest): Promise<ApprovalDecision> => {
    const signal = opts.getSignal();
    const result = queue.then(() => approveNow(request, signal));
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
}
