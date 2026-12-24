#!/usr/bin/env node
import { envVar } from "./env.js";
import { createCompleter } from "./completion.js";
import { BUILTIN_COMMAND_NAMES } from "./commands.js";
import { runShellCommand } from "./tools/shell.js";
import { stripAnsi } from "./tui-core.js";
import { findBrowser, loginViaBrowser, openDefaultBrowser } from "./browser-login.js";
import { spawn } from "node:child_process";
import { promises as fsp, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import { Command, Option, InvalidArgumentError } from "commander";
import { runTurn, type CompletionRequest, type TurnSummary, type TurnUi } from "./agent.js";
import { createShellApprover, createWriteApprover, noGrants } from "./approval.js";
import { notifyOnPrompts, sendNotification } from "./notify.js";
import { createUserAsker } from "./ask.js";
import { ToolError } from "./tools/types.js";
import type { RunSubagent, SubagentRequest, SubagentResult } from "./tools/agent.js";
import { MODE_NAMES, applyPermissions, describeMode, modeNotice, modeRule, parseMode, type PermissionMode } from "./permissions.js";
import { EFFORT_LEVELS, effortSummary, effortNote, effortNotice, parseEffort, type EffortLevel } from "./effort.js";
import { loadSkills, skillCatalog, type Skill } from "./skills.js";
import { describeProject, loadProjectInstructions, projectNotice, type ProjectInstructions } from "./project-instructions.js";
import { evaluateShell, formatRules, loadRules, type RuleSet } from "./rules.js";
import { expandCustomCommand, formatCustomCommand, loadCustomCommands, type CustomCommand } from "./commands.js";
import { expandFileMentions } from "./mentions.js";
import {
  MAX_UPLOAD_BYTES,
  displayAttachmentPath,
  formatAttachmentLine,
  formatBytes,
  prepareAttachments,
  type PreparedAttachments,
} from "./attachments.js";
import { formatSnapshotChange, SnapshotStore } from "./snapshots.js";
import {
  ClaudeWebClient,
  ClaudeWebError,
  describeWebError,
  noCredentialsMessage,
  normalizeCookieInput,
  pickDefaultModel,
  sessionKeyOf,
  usageWarning,
  type CompletionResult,
  type WebAccount,
  type WebUsage,
} from "./claude-web.js";
import {
  clearConfig,
  DEFAULT_AUTO_SETTLE_DAYS,
  getConfigPaths,
  isValidAccountName,
  loadConfig,
  loadHistory,
  loadOrCreateInstallIdentity,
  loadSessionSettings,
  removeAccount,
  resolveCookie,
  saveAccount,
  saveAccountIfCurrent,
  saveActiveAccount,
  saveHistory,
  saveSessionSettings,
  uniqueAccountName,
  type ConfigPaths,
  type InstallIdentity,
  type ResolvedCredential,
} from "./config.js";
import { formatDuration } from "./format.js";
import {
  checkAccountStatus,
  clearAccountCooldown,
  clearAccountQuarantine,
  exportAccountsBundle,
  filterQuarantinedCandidates,
  formatPendingExecNotice,
  importAccountsBundle,
  isAccountQuarantined,
  loadAccountCooldowns,
  loadAccountQuarantine,
  partitionCooldownCandidates,
  quarantineAccount,
  recordAccountCooldown,
  type AccountCheckResult,
} from "./accounts.js";
import { fetchAccountUsage } from "./usage-cache.js";
import { MAX_LIMIT_WAIT_MS, limitResetAt } from "./limits.js";
import { LineReader, canSteer, stripLineContinuation, type PromptReader } from "./input.js";
import { ensureTuiRuntime } from "./tui-runtime.js";
import type { TuiApp } from "./tui.js";
import { openBridge, type Bridge, type BridgeHost } from "./bridge.js";
import { draftStore } from "./drafts.js";
import {
  DEFAULT_MODEL,
  buildAccountCatchUp,
  buildAccountHandoff,
  buildCarryOverSummary,
  buildChatInstructions,
  buildCompactionRequest,
  buildCompactionSummary,
  type ConversationExchange,
  type ExecOutcome,
} from "./prompt.js";
import { runExec as runExecSandbox, type ExecResult, type ExecTimeoutControl } from "./sandbox.js";
import { buildNamespaces, buildRuntimeTools, describeToolDeclarations, type RuntimeTools } from "./tools/index.js";
import { killActiveShellCommands } from "./tools/shell.js";
import { formatToolTrace } from "./trace.js";
import { Ui } from "./ui.js";
import { StreamRecorder } from "./record.js";
import {
  SessionStore,
  clipText,
  EXEC_CODE_CLIP,
  EXEC_OUTPUT_CLIP,
  formatSessionLine,
  sameWorkspace,
  sessionTitle,
  type ConversationEntry,
  type LoadedSession,
  type SessionEvent,
  type SessionSummary,
  type SessionWriter,
  type WebConversationRef,
} from "./sessions.js";
import { runDoctorCommand } from "./doctor.js";
import { runPathsCommand } from "./paths.js";
import { runUpdateCommand } from "./update.js";
import { cliRuntime, moduleFileUrl } from "./cli-runtime.js";

declare const __RAPTOR_VERSION__: string | undefined;
const pkg: { version: string } = (() => {
  if (typeof __RAPTOR_VERSION__ === "string" && __RAPTOR_VERSION__.length > 0) return { version: __RAPTOR_VERSION__ };
  try {
    const moduleUrl = moduleFileUrl();
    if (moduleUrl === null) return { version: "0.0.0" };
    return createRequire(moduleUrl)("../package.json") as { version: string };
  } catch {
    return { version: "0.0.0" };
  }
})();

const DEFAULT_MAX_TURNS = 40;
const DEFAULT_EXEC_TIMEOUT_MS = 180_000;
const MAX_LOGIN_ATTEMPTS = 3;
/** Total attempts for one model request when a transient error hits (1 try + 2 retries). */
const MAX_REQUEST_ATTEMPTS = 3;
/** Longest Retry-After we are willing to wait out inside a turn. */
const MAX_RETRY_WAIT_MS = 60_000;

interface CliOptions {
  /** Directory for sanitised raw SSE streams (--record). */
  record?: string;
  /** Continue the most recent session in this workspace (--continue). */
  continue?: boolean;
  /** Resume a saved session by id, prefix or number (--resume). */
  resume?: string;
  /** False with --no-session: do not write a transcript. */
  session?: boolean;
  /** Permission mode: plan, ask, edit or auto (--mode). */
  mode?: string;
  /** Extended thinking (--thinking). */
  thinking?: boolean;
  /** Effort hint: low, medium or high (--effort). */
  effort?: string;
  /** Auto-compact when the estimated context is this percent full; 0 turns it off. */
  compactAt?: number;
  model?: string;
  maxTurns: number;
  timeout: number;
  yes: boolean;
  verbose: boolean;
  quiet: boolean;
  color: boolean;
  interactive: boolean;
  /** Send a compact tool index and let the model call tools.describe(...). */
  lazyTools?: boolean;
  /** Delete claude.ai conversations this run creates once it is finished with them. */
  deleteConversations?: boolean;
  /** Stop reading each reply at its first closed exec block and run it right away. */
  stopAtExec?: boolean;
  /** Files attached natively to the next user message (--attach, repeatable). */
  attach?: string[];
  /** Use the full-screen OpenTUI interface for interactive sessions (--tui). */
  tui?: boolean;
  /** Speak JSON lines on stdin/stdout to a graphical client (--bridge). */
  bridge?: boolean;
  /** False with --no-daemon: keep the interactive TUI session in this process. */
  daemon?: boolean;
  /** Attach the TUI to a running background session by daemon session id. */
  daemonSession?: string;
}

function parsePercent(name: string): (value: string) => number {
  return (value: string): number => {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0 || n > 95) throw new Error(name + " must be a number from 0 to 95 (0 turns it off), got: " + value);
    return n;
  };
}

function parsePositiveInt(flag: string): (value: string) => number {
  return (value: string): number => {
    if (!/^\d+$/.test(value.trim())) {
      throw new InvalidArgumentError(`${flag} must be a positive integer`);
    }
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n < 1) {
      throw new InvalidArgumentError(`${flag} must be a positive integer`);
    }
    return n;
  };
}

/** Commander value collector for repeatable options (--attach a --attach b). */
function collectValues(value: string, previous: string[]): string[] {
  return [...previous, value];
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function abortError(): Error {
  const err = new Error("Request cancelled");
  err.name = "AbortError";
  return err;
}

function isAuthError(err: unknown): boolean {
  return err instanceof ClaudeWebError && err.kind === "auth";
}

/**
 * How long to wait before retrying a failed model request, or null when the
 * error is not transient. Rate limits are only retried when claude.ai told us
 * how long to wait (Retry-After); a plain 429 usually means the plan's usage
 * window is exhausted and waiting a second will not help.
 */
function retryDelayMs(err: unknown, attempt: number, hasFallbackAccount = false): number | null {
  if (!(err instanceof ClaudeWebError)) return null;
  if (err.kind === "rate_limit") {
    if (hasFallbackAccount) return null;
    if (err.retryAfterMs !== undefined && err.retryAfterMs <= MAX_RETRY_WAIT_MS) return err.retryAfterMs;
    return null;
  }
  if (err.kind === "network" || err.kind === "stream") return 1000 * 2 ** attempt;
  if (err.kind === "http" && (err.status ?? 0) >= 500) return 1000 * 2 ** attempt;
  return null;
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Works with any browser on any OS: open the sign-in page in the system
 * default browser, then ask for the sessionKey cookie value. Used when no
 * Chromium browser is installed (Firefox, Safari, ...) or automatic sign-in
 * cannot start.
 */
async function manualBrowserSignIn(ui: Ui, reader: PromptReader, url: string): Promise<string | null> {
  const opened = await openDefaultBrowser(url);
  const host = new URL(url).host;
  ui.printInfo(
    (opened ? `Opened ${url} in your default browser.` : `Open ${url} in any browser and sign in.`) +
      ` To finish, open DevTools (F12, or Develop > Show Web Inspector in Safari), go to Application/Storage > Cookies > ${host}, copy the sessionKey value (starts with sk-ant-sid01-.), and paste it here.`,
    { force: true },
  );
  return reader.question("  Paste your claude.ai sessionKey > ", { mask: true, kind: "secret" });
}

/** Run the browser sign-in, letting Ctrl+C cancel it. Returns null (after saying why) when it fails. */
async function browserSignIn(ui: Ui, reader: PromptReader, baseUrl: string | undefined): Promise<string | null> {
  const url = baseUrl ? new URL("/login", baseUrl).href : "https://claude.ai/login";
  // A graphical front end with its own sign-in window (the desktop app's
  // embedded webview) handles the whole flow there. The terminal uses the
  // external Chromium window or the copy/paste fallback below.
  if (reader.signIn) return reader.signIn(url);
  // Without a Chromium browser there is no pipe to read the cookie from, so
  // use the browser the person already has plus the copy/paste path.
  if (findBrowser() === null) return manualBrowserSignIn(ui, reader, url);
  const abort = new AbortController();
  const cancel = (): void => abort.abort();
  const previousInterrupt = reader.onInterrupt;
  const previousEscape = reader.onEscape;
  reader.onInterrupt = cancel;
  reader.onEscape = cancel;
  process.on("SIGINT", cancel);
  ui.printInfo(
    "Opening a browser window. Sign in to claude.ai there; if you get an email link, paste it into that window. Ctrl+C cancels.",
    { force: true },
  );
  try {
    return await loginViaBrowser({
      signal: abort.signal,
      profileDir: path.join(getConfigPaths().home, "signin-profile"),
      ...(baseUrl ? { url: new URL("/login", baseUrl).href } : {}),
    });
  } catch (err) {
    if (abort.signal.aborted || /window was closed/i.test(errorText(err))) {
      ui.printError(errorText(err));
      return null;
    }
    ui.printWarning(`Automatic browser sign-in could not finish (${errorText(err)}). Switching to the manual method.`);
    return manualBrowserSignIn(ui, reader, url);
  } finally {
    reader.onInterrupt = previousInterrupt;
    reader.onEscape = previousEscape;
    process.off("SIGINT", cancel);
  }
}

/**
 * Interactive sign-in: ask for a sessionKey (input hidden), validate it
 * against claude.ai and offer to save it. Invalid or rejected keys re-prompt a
 * few times instead of ending the program. Returns the credential, or null
 * when sign-in failed (the error has already been printed).
 */
async function loginWithReader(opts: {
  reader: PromptReader;
  ui: Ui;
  paths: ConfigPaths;
  baseUrl: string | undefined;
  /** Save over this existing account instead of creating a newly named one. */
  accountName?: string;
}): Promise<{ credential: ResolvedCredential; saved: boolean; savedAccount?: string } | null> {
  const { reader, ui, paths, baseUrl } = opts;
  const installIdentity = await loadOrCreateInstallIdentity(paths);
  ui.printLoginIntro();
  for (let attempt = 1; attempt <= MAX_LOGIN_ATTEMPTS; attempt++) {
    let answer: string | null;
    if (reader.signIn) {
      answer = await browserSignIn(ui, reader, baseUrl);
    } else {
      answer = await reader.question(ui.promptForSessionKey(), { mask: true, kind: "secret" });
      // Enter on an empty line (in a real terminal) signs in through a browser window instead.
      if (answer !== null && answer.trim() === "" && (process.stdin.isTTY || reader.graphical === true)) {
        answer = await browserSignIn(ui, reader, baseUrl);
      }
    }
    if (answer === null) {
      ui.printError(`No sessionKey entered.\n\n${noCredentialsMessage(paths.file)}`);
      return null;
    }
    const trimmed = answer.trim();
    if (trimmed.length === 0) {
      ui.printWarning(`No sessionKey entered (attempt ${attempt} of ${MAX_LOGIN_ATTEMPTS}).`);
      continue;
    }
    const normalized = normalizeCookieInput(trimmed);
    const key = sessionKeyOf(normalized);
    if (key.length === 0) {
      ui.printError("That does not look like a claude.ai sessionKey (expected a value starting with sk-ant-sid01-…).");
      if (attempt < MAX_LOGIN_ATTEMPTS) ui.printInfo(`Try again (attempt ${attempt + 1} of ${MAX_LOGIN_ATTEMPTS}).`);
      continue;
    }

    // Validate before asking to save anything.
    const probe = new ClaudeWebClient({ cookie: normalized, ...(baseUrl ? { baseUrl } : {}), ...installIdentity });
    try {
      await probe.warmUp();
      await probe.getAccount();
    } catch (err) {
      ui.printError(describeWebError(err));
      if (isAuthError(err)) {
        // Rejected keys are worth retrying: the user may have pasted an old or partial value.
        if (attempt < MAX_LOGIN_ATTEMPTS) {
          ui.printInfo(`Try again with a fresh sessionKey (attempt ${attempt + 1} of ${MAX_LOGIN_ATTEMPTS}).`);
          continue;
        }
        break;
      }
      return null;
    }
    const liveKey = sessionKeyOf(probe.cookieHeader) || key;
    await clearAccountQuarantine(paths, key);
    if (liveKey !== key) await clearAccountQuarantine(paths, liveKey);
    ui.printInfo("Signed in to claude.ai.");

    let saved = false;
    let savedAccount: string | undefined;
    const saveAnswer = await reader.question(
      `  Save this session to ${paths.file}? ${ui.c.bold("y")}es · ${ui.c.bold("N")}o › `,
      { remember: false, kind: "confirm" },
    );
    if (saveAnswer !== null && /^y(es)?$/i.test(saveAnswer.trim())) {
      try {
        const cfg = await loadConfig(paths);
        const name =
          opts.accountName !== undefined && isValidAccountName(opts.accountName) && !Object.hasOwn(cfg?.accounts ?? {}, opts.accountName)
            ? opts.accountName
            : opts.accountName !== undefined && isValidAccountName(opts.accountName)
              ? opts.accountName
              : uniqueAccountName(cfg?.accounts ?? {});
        await saveAccount(paths, name, "sessionKey=" + liveKey);
        await saveActiveAccount(paths, name);
        saved = true;
        savedAccount = name;
        ui.printInfo(`Saved session to ${paths.file} as account "${name}"`);
      } catch (err) {
        ui.printWarning(`Could not save the session: ${errorText(err)}`);
      }
    }
    return {
      credential: { cookie: probe.cookieHeader || normalized, source: "login", sessionKey: liveKey },
      saved,
      ...(savedAccount !== undefined ? { savedAccount } : {}),
    };
  }
  ui.printError(`Sign-in failed after ${MAX_LOGIN_ATTEMPTS} attempts.`);
  return null;
}

interface GitResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

function runGit(workspaceRoot: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    const child = spawn("git", ["--no-pager", ...args], {
      cwd: workspaceRoot,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => resolve({ code: null, stdout, stderr, error: err.message }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

/** Changed files and the patch against HEAD, for the desktop app's changes panel. */
async function readWorkspaceChanges(workspaceRoot: string): Promise<{ repository: boolean; status: string; patch: string }> {
  const status = await runGit(workspaceRoot, ["status", "--porcelain", "--untracked-files=all"]);
  if (status.code !== 0) return { repository: false, status: "", patch: "" };
  const diffArgs = ["diff", "--no-ext-diff", "--no-textconv", "--no-color"];
  let patch = await runGit(workspaceRoot, [...diffArgs, "HEAD"]);
  // A repository with no commits yet has no HEAD to compare against.
  if (patch.code !== 0) patch = await runGit(workspaceRoot, diffArgs);
  return { repository: true, status: status.stdout.slice(0, 1_000_000), patch: patch.stdout.slice(0, 200_000) };
}

/** `/diff`: show what changed in the workspace and how to undo it. */
async function showWorkspaceDiff(ui: Ui, workspaceRoot: string): Promise<void> {
  const inside = await runGit(workspaceRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.error !== undefined) {
    ui.printWarning(`Could not run git: ${inside.error}`);
    return;
  }
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    ui.printInfo(
      "This workspace is not a git repository, so there is no history to diff against.\nRun `git init` and commit before letting raptor edit files to get /diff and easy undo.",
    );
    return;
  }
  const [status, stat] = await Promise.all([
    runGit(workspaceRoot, ["status", "--short"]),
    runGit(workspaceRoot, ["diff", "--stat"]),
  ]);
  const sections: string[] = [];
  const changed = stat.stdout.trim();
  const shortStatus = status.stdout.trim();
  if (changed.length > 0) sections.push(changed);
  if (shortStatus.length > 0) sections.push(`git status --short:\n${shortStatus}`);
  if (sections.length === 0) sections.push("No changes in the workspace.");
  sections.push("Full patch: git diff · undo one file: git checkout -- <file> (discards all changes to it)");
  ui.printSection("Workspace changes", sections.join("\n\n"));
}

async function runCli(promptParts: string[], opts: CliOptions): Promise<number> {
  const workspaceRoot = process.cwd();
  let ui: Ui = new Ui({
    verbose: opts.verbose,
    quiet: opts.quiet,
    color: opts.color === false ? false : undefined,
  });
  const parsedMode = opts.mode !== undefined ? parseMode(opts.mode) : opts.yes ? "auto" : "edit";
  if (parsedMode === null) {
    ui.printError('Unknown --mode "' + String(opts.mode) + '". Use one of: ' + MODE_NAMES.join(", ") + ".");
    return 1;
  }
  const initialMode: PermissionMode = parsedMode;
  const parsedEffort = opts.effort !== undefined ? parseEffort(opts.effort) : "medium";
  if (parsedEffort === null) {
    ui.printError('Unknown --effort "' + String(opts.effort) + '". Use one of: ' + EFFORT_LEVELS.join(", ") + ".");
    return 1;
  }
  const initialEffort: EffortLevel = parsedEffort;
  const stdinIsTty = Boolean((process.stdin as NodeJS.ReadStream & { isTTY?: boolean }).isTTY);
  const stdoutIsTty = Boolean((process.stdout as NodeJS.WriteStream & { isTTY?: boolean }).isTTY);
  const interactive = opts.bridge === true || (promptParts.length === 0 && (opts.interactive || stdinIsTty));

  let promptText = promptParts.join(" ").trim();
  if (!interactive && promptParts.length === 0) {
    promptText = (await readAllStdin()).trim();
    if (promptText.length === 0) {
      ui.printError(
        "No prompt given. Pass a prompt, pipe one on stdin, or run raptor in a terminal for an interactive session.",
      );
      return 1;
    }
  }

  // TUI sessions live in the background daemon by default so closing the
  // terminal only detaches; --no-daemon / RAPTOR_NO_DAEMON=1 keeps it here.
  if (
    interactive &&
    opts.tui === true &&
    opts.bridge !== true &&
    stdinIsTty &&
    stdoutIsTty &&
    opts.daemon !== false &&
    envVar(process.env, "NO_DAEMON") !== "1"
  ) {
    const { runDaemonTui } = await import("./daemon-tui.js");
    const outcome = await runDaemonTui({
      version: pkg.version,
      ...(opts.verbose ? { verbose: true } : {}),
      ...(opts.quiet ? { quiet: true } : {}),
      ...(opts.color === false ? { color: false } : {}),
      ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
      ...(opts.continue === true ? { continue: true } : {}),
      ...(opts.daemonSession !== undefined ? { daemonSession: opts.daemonSession } : {}),
      args: process.argv.slice(2),
    });
    if (outcome.kind === "done") return outcome.code;
    if (outcome.kind === "error") {
      ui.printError(outcome.message);
      return 1;
    }
    if (outcome.warning !== undefined) ui.printWarning(outcome.warning);
  }

  const paths = getConfigPaths();
  const installIdentity = await loadOrCreateInstallIdentity(paths);
  let reader: PromptReader | null = null;
  let tuiApp: TuiApp | null = null;
  let bridge: Bridge | null = null;
  if (opts.tui === true) {
    if (!interactive) {
      ui.printWarning("--tui needs an interactive session; ignoring it.");
    } else if (!stdinIsTty || !stdoutIsTty) {
      ui.printWarning("--tui needs an interactive terminal (stdin and stdout); using the line-based session instead.");
    }
  }
  if (interactive) {
    const history = await loadHistory(paths);
    if (opts.bridge === true) {
      bridge = openBridge({ history, verbose: opts.verbose, version: pkg.version });
      ui = bridge.ui;
      reader = bridge.reader;
    } else if (opts.tui === true && stdinIsTty && stdoutIsTty) {
      try {
        const { openTuiSession } = await import("./tui.js");
        tuiApp = await openTuiSession({
          history,
          verbose: opts.verbose,
          quiet: opts.quiet,
          color: opts.color === false ? false : undefined,
          title: "raptor",
          version: pkg.version,
        });
        ui = tuiApp.ui;
        reader = tuiApp.reader;
      } catch (err) {
        tuiApp = null;
        ui.printWarning("Could not start the TUI (" + errorText(err) + "); using the line-based session instead.");
      }
    }
    if (reader === null) reader = new LineReader({ output: process.stderr, history });
    // Only at a real terminal; RAPTOR_NOTIFY=off silences it.
    // A graphical client is only notified while its window is in the background.
    const graphical = bridge;
    if ((stdinIsTty || graphical !== null) && envVar(process.env, "NOTIFY") !== "off") {
      notifyOnPrompts(reader, (message) => {
        if (graphical === null || !graphical.focused) sendNotification(message);
      });
    }
  }
  // In the desktop bridge and TUI, the chrome/sidebar already shows the active account
  // and usage, so limit handoffs and account switches stay out of the chat timeline.
  const quietLimits = bridge !== null || tuiApp !== null;
  let temporaryReader = false;
  let saveChain: Promise<void> = Promise.resolve();

  try {
    // ---- credentials -------------------------------------------------------
    const stored = await loadConfig(paths);
    const baseUrl = process.env.CLAUDE_BASE_URL?.trim() || undefined;
    let cred: ResolvedCredential | null = resolveCookie(process.env, stored);
    // Environment credentials are a startup credential, not a saved account.
    let activeAccountName = cred !== null && cred.source !== "config" ? null : (stored?.activeAccount ?? null);
    const savedKey = activeAccountName === null ? undefined : stored?.accounts?.[activeAccountName];
    if (cred === null && savedKey) cred = { cookie: "sessionKey=" + savedKey, sessionKey: savedKey, source: "config" };

    if (cred === null) {
      if (reader === null && stdinIsTty) {
        reader = new LineReader({ output: process.stderr });
        temporaryReader = true;
      }
      if (reader === null) {
        ui.printError(noCredentialsMessage(paths.file));
        return 1;
      }
      const login = await loginWithReader({ reader, ui, paths, baseUrl });
      if (login === null) return 1;
      cred = login.credential;
      activeAccountName = login.savedAccount ?? null;
    }
    let activeCred: ResolvedCredential = cred;
    let loggedOut = false;
    const rememberAccount = async (): Promise<void> => {
      await saveChain;
      try {
        if (!loggedOut) await saveActiveAccount(paths, activeAccountName);
      } catch {
        ui.printWarning("Could not save the selected account for next time.");
      }
    };

    // ---- client + account --------------------------------------------------
    let lastSavedKey = activeCred.sessionKey;
    const persistRotation = (header: string): void => {
      const key = sessionKeyOf(header);
      if (key.length === 0) return;
      saveChain = saveChain
        .then(async () => {
          if (loggedOut || key === lastSavedKey) return;
          const expectedKey = lastSavedKey;
          const targetAccount = activeAccountName;
          if (targetAccount !== null) {
            // Keep a rotated key in the account's own slot; observe a newer key
            // another session already saved instead of overwriting it.
            try {
              const result = await saveAccountIfCurrent(paths, targetAccount, header, expectedKey);
              if (result.conflict) {
                lastSavedKey = result.currentKey;
                if (activeAccountName === targetAccount && result.currentKey.length > 0) {
                  activeCred = { ...activeCred, cookie: "sessionKey=" + result.currentKey, sessionKey: result.currentKey };
                }
                return;
              }
              lastSavedKey = result.currentKey || key;
              if (activeAccountName === targetAccount) activeCred = { ...activeCred, cookie: header, sessionKey: lastSavedKey };
              if (result.saved && opts.verbose) ui.printInfo("claude.ai rotated the session key for account " + targetAccount + "; saved the new one.");
            } catch {
              /* best effort */
            }
            return;
          }
          // Credentials from the environment or an unsaved login have no saved
          // slot; keep the rotated key for this session only.
          lastSavedKey = key;
          activeCred = { ...activeCred, cookie: header, sessionKey: key };
        })
        .catch(() => {});
    };

    let client = new ClaudeWebClient({
      cookie: activeCred.cookie,
      ...(baseUrl ? { baseUrl } : {}),
      ...installIdentity,
      onCookieChange: persistRotation,
    });

    await client.warmUp();
    let account: WebAccount;
    try {
      account = await client.getAccount();
      await clearAccountQuarantine(paths, activeCred.sessionKey);
      const liveKey = sessionKeyOf(client.cookieHeader);
      if (liveKey.length > 0 && liveKey !== activeCred.sessionKey) await clearAccountQuarantine(paths, liveKey);
    } catch (err) {
      if (!isAuthError(err)) {
        ui.printError(describeWebError(err));
        return 1;
      }
      await quarantineAccount(paths, activeCred.sessionKey);
      const quarantine = await loadAccountQuarantine(paths);
      const triedKeys = new Set<string>([activeCred.sessionKey]);
      const fallbacks: Array<{ name: string; cred: ResolvedCredential }> = [];
      for (const [name, key] of Object.entries(stored?.accounts ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
        if (name === activeAccountName || triedKeys.has(key)) continue;
        if (isAccountQuarantined(key, quarantine)) continue;
        fallbacks.push({ name, cred: { cookie: "sessionKey=" + key, sessionKey: key, source: "login" } });
      }
      let lastAuthError: unknown = err;
      let recovered: WebAccount | null = null;
      for (const candidate of fallbacks) {
        if (triedKeys.has(candidate.cred.sessionKey)) continue;
        triedKeys.add(candidate.cred.sessionKey);
        if (!quietLimits) {
          ui.printWarning(
            activeAccountName === null
              ? `Could not sign in with the current credentials. Trying saved account "${candidate.name}".`
              : `Saved account "${activeAccountName}" could not sign in. Trying "${candidate.name}".`,
          );
        }
        await saveChain;
        activeAccountName = candidate.name;
        activeCred = candidate.cred;
        lastSavedKey = activeCred.sessionKey;
        client = new ClaudeWebClient({
          cookie: activeCred.cookie,
          ...(baseUrl ? { baseUrl } : {}),
          ...installIdentity,
          onCookieChange: persistRotation,
        });
        try {
          await client.warmUp();
          recovered = await client.getAccount();
          await clearAccountQuarantine(paths, candidate.cred.sessionKey);
          const liveKey = sessionKeyOf(client.cookieHeader);
          if (liveKey.length > 0 && liveKey !== candidate.cred.sessionKey) await clearAccountQuarantine(paths, liveKey);
          await rememberAccount();
          break;
        } catch (fallbackError) {
          lastAuthError = fallbackError;
          if (!isAuthError(fallbackError)) break;
          await quarantineAccount(paths, candidate.cred.sessionKey);
        }
      }
      if (recovered === null) {
        ui.printError(describeWebError(lastAuthError));
        return 1;
      }
      account = recovered;
    }

    const requestedModel = opts.model?.trim() ?? "";
    let activeModel =
      requestedModel.length > 0 ? requestedModel : (pickDefaultModel(account.models) ?? DEFAULT_MODEL);
    /** Bumped when the user picks a model while a reply is in flight, so the old reply's model cannot undo it. */
    let modelRevision = 0;

    if (temporaryReader && reader !== null) {
      reader.close();
      reader = null;
      temporaryReader = false;
    }

    // ---- harness -----------------------------------------------------------
    const store = new Map<string, unknown>();
    const recorder = opts.record !== undefined && opts.record.length > 0 ? new StreamRecorder(opts.record) : null;
    if (recorder !== null) {
      ui.printInfo("Recording raw reply streams to " + recorder.dir + ". They contain Claude's replies (including any code or file excerpts); review them before sharing.");
    }
    let quitRequested = false;
    let controller: AbortController | null = null;
    let turnTouchedFiles = false;
    let diffHintShown = false;
    /**
     * Signal of the exec script currently running: aborted by a turn interrupt,
     * by the script timing out, or when the script ends. Tools wait on this so
     * an approval prompt can never outlive the script that asked for it.
     */
    let execSignal: AbortSignal | null = null;
    /** Pause/resume handle for the running script's wall-clock timeout. */
    let execTimeout: ExecTimeoutControl | null = null;
    const getSignal = (): AbortSignal | undefined => execSignal ?? controller?.signal;

    // ---- permission mode, thinking and effort (changed at runtime with /mode, /thinking, /effort) ----
    let mode: PermissionMode = initialMode;
    let thinking = opts.thinking === true;
    let effort: EffortLevel = initialEffort;
    /** What the current claude.ai conversation was last told. Differences are sent as a notice ahead of the next message. */
    let toldMode: PermissionMode = initialMode;
    let toldEffort: EffortLevel = initialEffort;
    /** AGENTS.md / CLAUDE.md as last read; goes into the instructions of each new conversation. */
    const initialSkills = await loadSkills(workspaceRoot, paths.home);
    let skills: Skill[] = initialSkills.skills;
    for (const w of initialSkills.warnings) ui.printWarning(w);
    const initialProject = await loadProjectInstructions(workspaceRoot, paths.home, skillCatalog(skills));
    let project: ProjectInstructions | null = initialProject.project;
    /** Hash of the project instructions the current conversation was last told about. */
    let toldProject = project?.hash ?? "";
    /** allow / ask / deny rules from ~/.raptor/permissions.json and the workspace (see /rules). */
    const initialRules = await loadRules(workspaceRoot, paths.home);
    let rules: RuleSet = initialRules.rules;
    let ruleFiles: string[] = initialRules.files;
    /** Markdown slash commands from ~/.raptor/commands and .raptor/commands (see /commands). */
    const initialCommands = await loadCustomCommands(workspaceRoot, paths.home);
    /** Skills are also slash commands, unless a command already has the name. */
    const withSkills = (commands: readonly CustomCommand[]): Map<string, CustomCommand> => {
      const map = new Map<string, CustomCommand>(commands.map((c) => [c.name, c]));
      for (const skill of skills) {
        if (map.has(skill.name) || BUILTIN_COMMAND_NAMES.includes(skill.name)) continue;
        map.set(skill.name, {
          name: skill.name,
          description: skill.description,
          argumentHint: "",
          template: skill.body,
          source: skill.dir.startsWith(workspaceRoot) ? "project" : "global",
          file: path.join(skill.dir, "SKILL.md"),
          truncated: false,
        });
      }
      return map;
    };
    let customCommands = withSkills(initialCommands.commands);
    /** Commands that come from command files, not skills (those are listed by /skills). */
    const fileCommands = (): CustomCommand[] =>
      [...customCommands.values()]
        .filter((c) => path.basename(c.file) !== "SKILL.md")
        .sort((a, b) => a.name.localeCompare(b.name));
    /** Workspace snapshots for /undo and /redo (interactive sessions only). */
    const snapshots: SnapshotStore | null = interactive ? await SnapshotStore.open({ workspaceRoot, home: paths.home }) : null;
    /** Files queued for the next user message (--attach, /attach); consumed by sendPreparedMessage. */
    let queuedAttachments: string[] = [...(opts.attach ?? [])];

    const grants = noGrants();
    const startMode = mode;
    const modeFromFlags = opts.mode !== undefined || opts.yes === true;
    let savePermissions = (): void => {};
    const approver = createShellApprover({
      grants,
      onGrant: () => savePermissions(),
      autoApprove: () => mode === "auto",
      shellVerdict: (command) => evaluateShell(rules, command),
      reader,
      ui,
      cwd: workspaceRoot,
      getSignal,
      // Time spent reading the approval prompt does not count against the
      // script's timeout.
      onWaitStart: () => execTimeout?.pause(),
      onWaitEnd: () => execTimeout?.resume(),
      onQuit: () => {
        quitRequested = true;
        controller?.abort();
      },
    });

    const writeApprover = createWriteApprover({
      grants,
      onGrant: () => savePermissions(),
      reader,
      ui,
      getSignal,
      onWaitStart: () => execTimeout?.pause(),
      onWaitEnd: () => execTimeout?.resume(),
      onQuit: () => {
        quitRequested = true;
        controller?.abort();
      },
    });

    const askUser = createUserAsker({
      reader,
      ui,
      getSignal,
      // Time the user spends reading and answering a question does not count
      // against the script's timeout.
      onWaitStart: () => execTimeout?.pause(),
      onWaitEnd: () => execTimeout?.resume(),
    });

    /**
     * `tools.agent.run` implementation: a fresh claude.ai conversation with its
     * own conversation id / message uuid thread and its own store, using the
     * same host tools (minus `agent`, so sub-agents cannot recurse), permission
     * wrapper and timeout, but silent prose (only its final reply comes back).
     * Runs are serialized so nested exec/timeout state and prompts never collide.
     */
    let subagentQueue: Promise<unknown> = Promise.resolve();
    const runSubagentOnce = async (request: SubagentRequest, signal?: AbortSignal): Promise<SubagentResult> => {
      if (signal?.aborted) throw new ToolError("agent.run: interrupted");

      const subagentNamespaces = namespaces.filter((ns) => ns.name !== "agent");
      const subagentTools: RuntimeTools = {};
      for (const [nsName, fns] of Object.entries(runtimeTools)) {
        if (nsName !== "agent") subagentTools[nsName] = fns;
      }
      const notes: string[] = [
        "You are a sub-agent spawned by another raptor agent for one self-contained task. You have the same tools except tools.agent. When the task is done, finish with a concise plain-text report and no exec block: it is returned to the parent agent, not shown directly to the user.",
      ];
      if (mode !== "edit") notes.push(describeMode(mode));
      if (effort !== "medium") notes.push(effortNote(effort));
      const instructions = buildChatInstructions({
        workspaceRoot,
        namespaces: subagentNamespaces,
        timeoutMs: opts.timeout,
        notes,
        ...(opts.lazyTools === true ? { lazyTools: true } : {}),
        ...(project !== null ? { projectInstructions: project.text } : {}),
      });

      let subConversationId: string | null = null;
      let subLastUuid: string | null = null;
      const complete = async (req: CompletionRequest): Promise<CompletionResult> => {
        const sig = req.signal;
        let sawDelta = false;
        const attemptOnce = async (): Promise<CompletionResult> => {
          if (subConversationId === null) {
            subConversationId = await client.createConversation(account.orgId, activeModel, sig);
            runConversationIds.add(subConversationId);
            trackWebConversation(account.orgId, subConversationId, "subagent");
            sessionLog({
              type: "conversation",
              conversationId: subConversationId,
              orgId: account.orgId,
              model: activeModel,
              ...(activeAccountName !== null ? { accountName: activeAccountName } : {}),
              kind: "subagent",
            });
          }
          const rec = recorder !== null ? recorder.begin() : null;
          return client
            .streamCompletion({
              orgId: account.orgId,
              conversationId: subConversationId,
              prompt: req.prompt,
              model: activeModel,
              parentMessageUuid: subLastUuid,
              ...(sig ? { signal: sig } : {}),
              ...(rec !== null ? { onRawEvent: rec.push } : {}),
              ...(thinking ? { thinking: true } : {}),
              ...(req.shouldStop ? { shouldStop: req.shouldStop } : {}),
              onTextDelta: (delta) => {
                sawDelta = true;
                req.onTextDelta?.(delta);
              },
            })
            .finally(() => rec?.end());
        };
        for (let attempt = 0; ; attempt++) {
          sawDelta = false;
          try {
            const result = await attemptOnce();
            if (result.messageUuid !== null && result.messageUuid.length > 0) {
              subLastUuid = result.messageUuid;
            } else if (subConversationId !== null) {
              try {
                const uuid = await client.latestAssistantMessageUuid(account.orgId, subConversationId, sig);
                if (uuid !== null) subLastUuid = uuid;
              } catch {
                /* best effort: the next request falls back to the previous parent */
              }
            }
            if (result.usage !== null) lastUsage = result.usage;
            return result;
          } catch (err) {
            const delay = !sawDelta && !sig?.aborted ? retryDelayMs(err, attempt) : null;
            if (delay === null || attempt >= MAX_REQUEST_ATTEMPTS - 1) throw err;
            await abortableSleep(delay, sig);
          }
        }
      };

      let currentReply = "";
      const subUi: TurnUi = {
        onRequestStart: () => {
          currentReply = "";
        },
        onTextDelta: (delta) => {
          currentReply += delta;
        },
        onWarning: (message) => ui.printWarning("sub-agent: " + message),
        onInfo: (message) => ui.printInfo("sub-agent: " + message),
      };

      // One store per sub-agent conversation: shared across its exec calls and
      // separate from the parent's store.
      const subStore = new Map<string, unknown>();
      const runSubExec = async (code: string, execAbort?: AbortSignal): Promise<ExecResult> => {
        const execController = new AbortController();
        const onOuterAbort = () => execController.abort();
        if (execAbort?.aborted) execController.abort();
        else execAbort?.addEventListener("abort", onOuterAbort, { once: true });
        const thisSignal = execController.signal;
        let timeoutControl: ExecTimeoutControl | null = null;
        const prevSignal = execSignal;
        const prevTimeout = execTimeout;
        execSignal = thisSignal;
        try {
          return await runExecSandbox(code, {
            tools: subagentTools,
            store: subStore,
            describeTool: (name) => describeToolDeclarations(subagentNamespaces, name),
            timeoutMs: opts.timeout,
            signal: thisSignal,
            onTimeoutControl: (control) => {
              timeoutControl = control;
              execTimeout = control;
            },
            onTimeout: () => {
              killActiveShellCommands();
              execController.abort();
            },
            onAbort: () => killActiveShellCommands(),
            onEvent: (event) => {
              if (event.type === "log") {
                ui.printLog(event.line);
              } else if (event.type === "tool-end") {
                if ((event.name === "fs.editFile" || event.name === "fs.writeFile") && event.ok) {
                  turnTouchedFiles = true;
                }
                const trace = formatToolTrace(event);
                sessionLog({ type: "tool", ok: trace.ok, text: clipText(trace.text, 300), ...(trace.diff ? { diff: trace.diff } : {}) });
                ui.printToolTrace(trace);
              }
            },
          });
        } finally {
          execAbort?.removeEventListener("abort", onOuterAbort);
          if (execSignal === thisSignal) execSignal = prevSignal;
          execTimeout = prevTimeout;
        }
      };

      // Model round-trips of the sub-agent should not eat the outer script's
      // wall-clock timeout while it waits on `agent.run`.
      const outerTimeout = execTimeout;
      outerTimeout?.pause();
      try {
        let summary: TurnSummary;
        try {
          summary = await runTurn({
            complete,
            prompt: request.prompt,
            instructions,
            firstMessage: true,
            maxTurns: request.maxTurns,
            runExec: runSubExec,
            ui: subUi,
            ...(signal ? { signal } : {}),
            onPendingResults: () => {},
            ...(opts.stopAtExec === true ? { stopAtFirstExec: true } : {}),
          });
        } catch (err) {
          if (
            signal?.aborted ||
            (err instanceof ClaudeWebError && err.kind === "aborted") ||
            (err instanceof Error && err.name === "AbortError")
          ) {
            throw new ToolError("agent.run: interrupted");
          }
          throw new ToolError("agent.run: sub-agent failed: " + describeWebError(err));
        }
        return {
          text: currentReply.trim(),
          stopReason: summary.stopReason,
          requests: summary.requests,
          execCalls: summary.execCalls,
        };
      } finally {
        outerTimeout?.resume();
        await deleteRunConversation(subConversationId, "sub-agent");
      }
    };
    const runSubagent: RunSubagent = (request, signal) => {
      const result = subagentQueue.then(() => runSubagentOnce(request, signal));
      subagentQueue = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    };

    const namespaces = buildNamespaces({
      workspaceRoot,
      skills: () => skills,
      approveShell: approver,
      onShellOutput: (chunk) => ui.showOutput(chunk),
      askUser,
      runSubagent,
      getSignal,
    });
    const runtimeTools = applyPermissions(buildRuntimeTools(namespaces), {
      getMode: () => mode,
      approveWrite: writeApprover,
      workspaceRoot,
      getRules: () => rules,
    });
    /** Rebuilt for every new conversation so it reflects the mode and effort in force at that moment. */
    const buildInstructions = (): string => {
      const notes: string[] = [];
      if (mode !== "edit") notes.push(describeMode(mode));
      if (effort !== "medium") notes.push(effortNote(effort));
      return buildChatInstructions({
        workspaceRoot,
        namespaces,
        timeoutMs: opts.timeout,
        notes,
        ...(opts.lazyTools === true ? { lazyTools: true } : {}),
        ...(project !== null ? { projectInstructions: project.text } : {}),
      });
    };

    const runExec = async (code: string, signal?: AbortSignal): Promise<ExecResult> => {
      // Each script gets its own abort signal, forwarded from the turn signal.
      // It is also aborted when the turn's script times out and when the script
      // finishes, so pending approval prompts and commands it started without
      // awaiting are cancelled instead of lingering on the shared reader.
      const execController = new AbortController();
      const onTurnAbort = () => execController.abort();
      if (signal?.aborted) execController.abort();
      else signal?.addEventListener("abort", onTurnAbort, { once: true });
      const thisSignal = execController.signal;
      let timeoutControl: ExecTimeoutControl | null = null;
      execSignal = thisSignal;
      try {
        return await runExecSandbox(code, {
          tools: runtimeTools,
          store,
          describeTool: (name) => describeToolDeclarations(namespaces, name),
          timeoutMs: opts.timeout,
          signal: thisSignal,
          onTimeoutControl: (control) => {
            timeoutControl = control;
            execTimeout = control;
          },
          onTimeout: () => {
            killActiveShellCommands();
            execController.abort();
          },
          onAbort: () => killActiveShellCommands(),
          onEvent: (event) => {
            if (event.type === "log") {
              ui.printLog(event.line);
            } else if (event.type === "tool-end") {
              if ((event.name === "fs.editFile" || event.name === "fs.writeFile") && event.ok) {
                turnTouchedFiles = true;
              }
              const trace = formatToolTrace(event);
              sessionLog({ type: "tool", ok: trace.ok, text: clipText(trace.text, 300), ...(trace.diff ? { diff: trace.diff } : {}) });
              ui.printToolTrace(trace);
            }
          },
        });
      } finally {
        signal?.removeEventListener("abort", onTurnAbort);
        if (execSignal === thisSignal) execSignal = null;
        if (timeoutControl !== null && execTimeout === timeoutControl) execTimeout = null;
        // The script is over: cancel anything it left waiting (an un-awaited
        // shell.run approval, for example).
        execController.abort();
      }
    };

    // ---- conversation state ------------------------------------------------
    /** Reusable conversation per saved account for the current thread generation. */
    const conversations = new Map<string, ConversationEntry>();
    /** Every conversation associated with this session, for deletion on the web. */
    const webConversations = new Map<string, WebConversationRef>();
    let conversationId: string | null = null;
    /** uuid of the latest assistant message; the next prompt in this conversation replies to it. */
    let lastMessageUuid: string | null = null;
    /** True from a /rewind until the next reply: the saved parent message wins over claude.ai's newest one. */
    let rewound = false;
    /** Characters sent and received in the current conversation; the basis of the context estimate. */
    let contextChars = 0;
    /** Local exchange sequence this active conversation has seen (native or catch-up). */
    let conversationSyncedSeq = 0;
    /** Monotonic sequence for local exchanges in this session. */
    let threadSeq = 0;
    let lastUsage: WebUsage | null = null;
    let lastUsageWarning: string | null = null;
    let createdThisTurn = false;
    let anyCompletedThisTurn = false;
    /** Exec results produced but not yet accepted by the model. */
    let pendingExec: ExecOutcome[] = [];
    /** The error that ended the last turn, if any (used to trigger re-login). */
    let lastTurnError: unknown = null;
    /** Exchanges of the current conversation (for the /new carry-over summary). */
    let exchanges: ConversationExchange[] = [];
    /** Summary/catch-up waiting to be prepended to the next user message. */
    let carryOver: string | null = null;
    /** Summary shared by every fresh chat in the current generation (after /compact or /new). */
    let generationSeed: string | null = null;
    let currentReply = "";
    let currentUserText = "";
    /** claude.ai conversations created by this run (never conversations resumed from an earlier session). */
    const runConversationIds = new Set<string>();

    const accountConversationKey = (accountName: string | null, orgId: string): string =>
      accountName !== null ? "account:" + accountName : "org:" + orgId;
    const webConversationKey = (orgId: string, id: string): string => orgId + "\u0000" + id;

    const trackWebConversation = (orgId: string, id: string, kind: "main" | "subagent" = "main"): void => {
      const key = webConversationKey(orgId, id);
      const existing = webConversations.get(key);
      if (existing === undefined) {
        webConversations.set(key, {
          orgId,
          conversationId: id,
          ...(activeAccountName !== null ? { accountName: activeAccountName } : {}),
          kind,
        });
      } else if (existing.accountName === undefined && activeAccountName !== null) {
        existing.accountName = activeAccountName;
      }
    };

    const untrackWebConversation = (orgId: string, id: string): void => {
      webConversations.delete(webConversationKey(orgId, id));
    };

    /** Save the active conversation's reusable state into the per-account map. */
    const captureActiveEntry = (): void => {
      if (conversationId === null) return;
      const entry: ConversationEntry = {
        orgId: account.orgId,
        ...(activeAccountName !== null ? { accountName: activeAccountName } : {}),
        conversationId,
        lastMessageUuid,
        syncedThroughSeq: conversationSyncedSeq,
        contextChars,
        ...(rewound ? { rewound: true } : {}),
      };
      conversations.set(accountConversationKey(activeAccountName, account.orgId), entry);
      trackWebConversation(account.orgId, conversationId, "main");
    };

    const snapshotConversations = (): ConversationEntry[] =>
      [...conversations.values()].map((entry) => ({ ...entry }));

    const restoreConversations = (entries: readonly ConversationEntry[]): void => {
      conversations.clear();
      for (const entry of entries) {
        conversations.set(accountConversationKey(entry.accountName ?? null, entry.orgId), { ...entry });
        trackWebConversation(entry.orgId, entry.conversationId, "main");
      }
    };

    const loadConversationEntry = (accountName: string | null, orgId: string): ConversationEntry | undefined =>
      conversations.get(accountConversationKey(accountName, orgId));

    /**
     * Delete a claude.ai conversation created by this run once it is finished
     * with, when --delete-conversations is on. Best-effort: a failure only warns
     * and a 404 means it is already gone. Conversations from earlier runs are
     * never touched.
     */
    const deleteRunConversation = async (id: string | null, what: string): Promise<void> => {
      if (opts.deleteConversations !== true || id === null || !runConversationIds.delete(id)) return;
      try {
        await client.deleteConversation(account.orgId, id);
        untrackWebConversation(account.orgId, id);
        ui.printInfo("Deleted the " + what + " claude.ai conversation.");
      } catch (err) {
        if (err instanceof ClaudeWebError && err.status === 404) {
          untrackWebConversation(account.orgId, id);
          return;
        }
        ui.printWarning("Could not delete the " + what + " claude.ai conversation: " + errorText(err));
      }
    };

    // ---- local session transcript (--continue, --resume, /sessions, /resume) ----
    const sessions = opts.session === false ? null : SessionStore.forHome(paths.home, workspaceRoot);
    let writer: SessionWriter | null = sessions !== null ? sessions.create(activeModel) : null;
    const SESSION_DAY_MS = 86_400_000;
    /** List saved sessions, first applying the configured auto-settle delay to inactive ones. */
    const listSessions = async (limit = 60, everyWorkspace = true, autoSettle = true): Promise<SessionSummary[]> => {
      if (sessions === null) return [];
      if (autoSettle) {
        const settings = await loadSessionSettings(paths).catch(() => ({ autoSettleDays: DEFAULT_AUTO_SETTLE_DAYS }));
        if (settings.autoSettleDays > 0) {
          await sessions.autoSettle(
            settings.autoSettleDays * SESSION_DAY_MS,
            Date.now(),
            writer !== null ? [writer.id] : [],
          );
        }
      }
      return sessions.list(limit, everyWorkspace);
    };
    /** Active local session title (explicit rename, else first user message); mirrors claude.ai chat names. */
    let localTitle = "";
    const sessionLog = (event: SessionEvent): void => {
      writer?.append(event);
    };
    /** True once the active session has a file, so changing a setting never creates an empty one. */
    let sessionOnDisk = false;
    const drafts = tuiApp !== null ? draftStore(paths.home) : null;
    const syncDraft = (): void => {
      if (drafts === null || tuiApp === null) return;
      tuiApp.reader.useDraft(drafts, {
        sessionId: writer?.id ?? null,
        saved: sessionOnDisk,
        workspace: workspaceRoot,
      });
    };
    savePermissions = (): void => {
      sessionLog({ type: "permissions", mode, ...grants, prefixes: [...grants.prefixes] });
    };
    const saveState = (): void => {
      captureActiveEntry();
      sessionOnDisk = true;
      syncDraft();
      if (mode !== startMode || grants.allShell || grants.allWrites || grants.prefixes.length > 0) savePermissions();
      sessionLog({
        type: "state",
        conversationId,
        lastMessageUuid,
        orgId: account.orgId,
        model: activeModel,
        pending: pendingExec,
        carryOver,
        ...(generationSeed !== null ? { generationSeed } : {}),
        mode: toldMode,
        effort: toldEffort,
        project: toldProject,
        contextChars,
        conversations: snapshotConversations(),
        webConversations: [...webConversations.values()].map((ref) => ({ ...ref })),
        threadSeq,
        ...(rewound ? { rewound: true } : {}),
      });
    };
    /** Make a saved session the active one: reattach to its claude.ai conversation when it still exists, otherwise carry its exchanges over as a summary. */
    const attachSession = async (loaded: LoadedSession, restoreModel: boolean): Promise<void> => {
      const leavingId = conversationId;
      checkpoints = [];
      const state = loaded.parsed.state;
      localTitle = loaded.parsed.title;
      shellNotes = [];
      const rawExchanges = loaded.parsed.exchanges.slice(-20);
      let maxSeq = 0;
      exchanges = rawExchanges.map((e, i) => {
        const seq = typeof e.seq === "number" && Number.isFinite(e.seq) && e.seq >= 0 ? e.seq : i + 1;
        if (seq > maxSeq) maxSeq = seq;
        return { user: e.user, assistant: e.assistant, seq };
      });
      threadSeq = Math.max(state?.threadSeq ?? 0, maxSeq);
      pendingExec = state !== null ? [...state.pending] : [];
      carryOver = state !== null ? state.carryOver : null;
      generationSeed = state?.generationSeed ?? null;
      conversationId = null;
      lastMessageUuid = null;
      conversationSyncedSeq = 0;
      rewound = false;
      contextChars = 0;
      const loadedEntries = state?.conversations ?? [];
      const sameAsLeaving = loadedEntries.some((entry) => entry.orgId === account.orgId && entry.conversationId === leavingId);
      if (leavingId !== null && !sameAsLeaving) await deleteRunConversation(leavingId, "previous");
      conversations.clear();
      webConversations.clear();
      restoreConversations(loadedEntries);
      for (const ref of state?.webConversations ?? []) {
        webConversations.set(webConversationKey(ref.orgId, ref.conversationId), { ...ref });
      }
      store.clear();
      const entry = loadConversationEntry(activeAccountName, account.orgId);
      let reattached = false;
      let hadSavedConversation = false;
      let why = "";
      if (entry !== undefined) {
        hadSavedConversation = true;
        try {
          const uuid = await client.latestAssistantMessageUuid(account.orgId, entry.conversationId);
          conversationId = entry.conversationId;
          rewound = entry.rewound === true;
          lastMessageUuid = rewound ? entry.lastMessageUuid : (uuid ?? entry.lastMessageUuid);
          conversationSyncedSeq = entry.syncedThroughSeq;
          contextChars = entry.contextChars;
          trackWebConversation(account.orgId, entry.conversationId, "main");
          reattached = true;
        } catch (err) {
          why = errorText(err);
          if (err instanceof ClaudeWebError && err.status === 404) {
            conversations.delete(accountConversationKey(activeAccountName, account.orgId));
            untrackWebConversation(account.orgId, entry.conversationId);
          }
        }
      } else if (state !== null && state.conversationId !== null && state.conversations === undefined) {
        hadSavedConversation = true;
        why = "it was saved in an older session format without tracked conversations";
      }
      if (!reattached && carryOver === null) carryOver = buildCarryOverSummary(exchanges);
      if (restoreModel && state !== null && state.model.length > 0 && account.models.some((m) => m.id === state.model)) {
        activeModel = state.model;
      }
      if (sessions !== null && loaded.parsed.settled) await sessions.settle(loaded.id, false);
      writer = sessions !== null ? sessions.open(loaded.id) : null;
      sessionOnDisk = true;
      syncDraft();
      // Each session has its own approvals, and they only apply in the workspace where they were given.
      const here = loaded.parsed.header !== null && sameWorkspace(loaded.parsed.header.workspace, workspaceRoot);
      const saved = here ? loaded.parsed.permissions : undefined;
      Object.assign(grants, noGrants(), saved ? { allShell: saved.allShell, allWrites: saved.allWrites, prefixes: [...saved.prefixes] } : {});
      // --mode and --yes win over the saved mode when resuming at startup.
      if (!(restoreModel && modeFromFlags)) {
        mode = parseMode(saved?.mode ?? "") ?? startMode;
        ui.updateChrome({ mode, autoApprove: mode === "auto" });
      }
      bridge?.ui.clear();
      if (interactive) ui.printHistory(loaded.parsed.history);
      const header = loaded.parsed.header;
      if (header !== null && !sameWorkspace(header.workspace, workspaceRoot)) {
        ui.printWarning("This session was recorded in " + header.workspace + ", not here. Tools act on " + workspaceRoot + ".");
      }
      if (reattached) {
        // The conversation knows the settings it was last told, not the ones in force now.
        toldMode = parseMode(state?.mode ?? "") ?? "edit";
        toldEffort = parseEffort(state?.effort ?? "") ?? "medium";
        toldProject = state?.project ?? "";
      }
      if (bridge === null) ui.printInfo("Session resumed.", { force: true });
      if (!reattached && hadSavedConversation && bridge === null) {
        ui.printWarning(
          "Could not reattach to the claude.ai conversation (" + why + "). Continuing in a new conversation with a summary of the earlier exchanges.",
        );
      }
      if (pendingExec.length > 0) {
        ui.printInfo(
          pendingExec.length + " unsent exec result" + (pendingExec.length === 1 ? "" : "s") + " kept; they go to Claude with your next message.",
          { force: true },
        );
      }
      ui.updateChrome({ model: activeModel, contextPercent: contextPercent() });
    };

    /** Prose of the reply being streamed, saved to the session when it ends. */
    let replySegment = "";

    const uiHandlers: TurnUi = {
      onRequestStart: () => ui.startSpinner("Connecting to claude.ai", { hint: "Esc to interrupt", hintDelaySeconds: 3 }),
      onRequestEnd: () => {
        ui.stopSpinner();
      },
      onAssistantStart: () => {
        ui.stopSpinner();
      },
      onTextDelta: (delta) => {
        currentReply += delta;
        replySegment += delta;
        ui.writeText(delta);
      },
      onAssistantEnd: () => {
        const text = replySegment.trim();
        replySegment = "";
        if (text.length > 0) sessionLog({ type: "assistant", text });
        ui.ensureNewline();
      },
      onExecStart: (code) => {
        sessionLog({ type: "exec", code: clipText(code, EXEC_CODE_CLIP) });
        ui.stopSpinner();
        ui.ensureNewline();
        ui.printExec(code);
        ui.startSpinner("Running exec", { hint: "Esc to interrupt", hintDelaySeconds: 0 });
      },
      onExecEnd: (result) => {
        sessionLog({ type: "exec_result", ok: !result.isError, ms: result.durationMs, output: clipText(result.isError ? (result.error ?? "") + "\n" + result.output : result.output, EXEC_OUTPUT_CLIP) });
        ui.stopSpinner();
        ui.printExecResult(result);
      },
      onWarning: (message) => ui.printWarning(message),
      onInfo: (message) => ui.printInfo(message),
      onTurnEnd: (summary) => {
        ui.printTurnSummary(summary, activeModel);
        ui.updateChrome({ model: activeModel, contextPercent: contextPercent(), thinking, effort, mode });
      },
    };

    const handleMessage = async (text: string, attachmentPaths: string[] = []): Promise<TurnSummary | null> => {
      const turnController = new AbortController();
      controller = turnController;
      createdThisTurn = false;
      anyCompletedThisTurn = false;
      lastTurnError = null;
      turnTouchedFiles = false;
      /** Messages the user typed during this turn that were handed to Claude mid-task. */
      const steered: string[] = [];
      const steer = (): string[] => {
        const lines = (reader?.takeQueued(canSteer) ?? []).map((l) => l.trim()).filter((l) => l.length > 0);
        for (const line of lines) {
          steered.push(line);
          sessionLog({ type: "user", text: line, steered: true });
          ui.printInfo("↳ Sent to Claude mid-task: " + clipText(line.replace(/\s+/g, " "), 80), { force: true });
        }
        return lines;
      };
      currentReply = "";
      currentUserText = text;
      // If another usable saved account is configured, fail over straight away on rate limits
      // instead of waiting out a short Retry-After on the exhausted account.
      const quarantine = await loadAccountQuarantine(paths);
      const allowFastFailover =
        filterQuarantinedCandidates(await accountEntries(), quarantine).some((e) => e.key !== activeCred.sessionKey);
      let preparedAttachments: PreparedAttachments = { attachments: [], files: [], included: [], warnings: [] };
      if (attachmentPaths.length > 0) {
        try {
          preparedAttachments = await prepareAttachments(attachmentPaths, {
            cwd: workspaceRoot,
            upload: (file) =>
              client.uploadFile(account.orgId, file.fileName, file.bytes, file.mimeType, turnController.signal),
            onUploadStart: (file) => {
              ui.printInfo("Uploading " + file.fileName + " (" + formatBytes(file.bytes) + ") to claude.ai...");
            },
          });
        } catch (err) {
          ui.printWarning("Could not prepare attachments: " + errorText(err));
        }
        for (const warning of preparedAttachments.warnings) ui.printWarning(warning);
        for (const item of preparedAttachments.included) ui.printInfo(formatAttachmentLine(item));
      }
      sessionLog({
        type: "user",
        text,
        ...(preparedAttachments.included.length > 0
          ? { attachments: preparedAttachments.included.map((item) => item.path) }
          : {}),
      });
      if (localTitle === "") localTitle = sessionTitle(text);
      if (writer !== null) {
        sessionOnDisk = true;
        syncDraft();
      }
      // A new session must show in the client's list now, not when the reply ends.
      if (bridge !== null) {
        await writer?.flush();
        bridge.publishCatalog();
      }
      const firstMessage = conversationId === null;
      const usedCarryOver = carryOver !== null;
      const notices: string[] = [];
      if (!firstMessage) {
        if (mode !== toldMode) notices.push(modeNotice(mode));
        if (effort !== toldEffort) notices.push(effortNotice(effort));
        if ((project?.hash ?? "") !== toldProject) notices.push(projectNotice(project));
      }
      const baseForTurn = usedCarryOver ? `${carryOver}\n\n${text}` : text;
      const sentShellNotes = shellNotes.length;
      const promptForTurn = [...notices, ...shellNotes, baseForTurn].join(notices.length + shellNotes.length > 0 ? "\n\n" : "");
      const modelRevisionAtStart = modelRevision;

      const complete = async (req: CompletionRequest): Promise<CompletionResult> => {
        const signal = req.signal;
        let sawDelta = false;

        const attemptOnce = async (): Promise<CompletionResult> => {
          if (conversationId === null) {
            const id = await client.createConversation(account.orgId, activeModel, signal, localTitle);
            conversationId = id;
            conversationSyncedSeq = threadSeq;
            runConversationIds.add(id);
            createdThisTurn = true;
            trackWebConversation(account.orgId, id, "main");
            sessionLog({
              type: "conversation",
              conversationId: id,
              orgId: account.orgId,
              model: activeModel,
              ...(activeAccountName !== null ? { accountName: activeAccountName } : {}),
              kind: "main",
            });
          }
          const rec = recorder !== null ? recorder.begin() : null;
          return client.streamCompletion({
            orgId: account.orgId,
            conversationId,
            prompt: req.prompt,
            model: activeModel,
            parentMessageUuid: lastMessageUuid,
            ...(req.attachments !== undefined && req.attachments.length > 0 ? { attachments: req.attachments } : {}),
            ...(req.files !== undefined && req.files.length > 0 ? { files: req.files } : {}),
            ...(signal ? { signal } : {}),
            ...(rec !== null ? { onRawEvent: rec.push } : {}),
            ...(thinking ? { thinking: true } : {}),
            ...(req.shouldStop ? { shouldStop: req.shouldStop } : {}),
            onMessageStart: () => {
              if (!sawDelta) {
                ui.startSpinner("Claude is thinking", { hint: "Esc to interrupt", hintDelaySeconds: 3 });
              }
            },
            onTextDelta: (delta) => {
              if (!sawDelta) {
                sawDelta = true;
                ui.startSpinner("Claude is writing", { hint: "Esc to interrupt", hintDelaySeconds: 3 });
              }
              req.onTextDelta?.(delta);
            },
          }).finally(() => rec?.end());
        };

        for (let attempt = 0; ; attempt++) {
          sawDelta = false;
          try {
            const result = await attemptOnce();
            anyCompletedThisTurn = true;
            rewound = false;
            contextChars += req.prompt.length + result.text.length;
            for (const attachment of req.attachments ?? []) contextChars += attachment.extracted_content.length;
            if (result.messageUuid !== null && result.messageUuid.length > 0) {
              lastMessageUuid = result.messageUuid;
            } else if (conversationId !== null) {
              // The stream did not say which message it produced; ask claude.ai so
              // the next prompt still continues this thread instead of starting over.
              try {
                const uuid = await client.latestAssistantMessageUuid(account.orgId, conversationId, signal);
                if (uuid !== null) lastMessageUuid = uuid;
              } catch {
                /* best effort: the next request falls back to the previous parent */
              }
            }
            if (result.model !== null && result.model.length > 0 && modelRevision === modelRevisionAtStart) activeModel = result.model;
            if (result.usage !== null) lastUsage = result.usage;
            void clearAccountCooldown(paths, activeCred.sessionKey);
            void clearAccountQuarantine(paths, activeCred.sessionKey);
            const liveKey = sessionKeyOf(client.cookieHeader);
            if (liveKey.length > 0 && liveKey !== activeCred.sessionKey) {
              void clearAccountCooldown(paths, liveKey);
              void clearAccountQuarantine(paths, liveKey);
            }
            return result;
          } catch (err) {
            const delay = !sawDelta && !signal?.aborted ? retryDelayMs(err, attempt, allowFastFailover) : null;
            if (delay === null || attempt >= MAX_REQUEST_ATTEMPTS - 1) throw err;
            const rateLimited = err instanceof ClaudeWebError && err.kind === "rate_limit";
            const label = rateLimited ? "Rate limited by claude.ai — retrying in" : "Connection problem — retrying in";
            const deadline = Date.now() + delay;
            ui.startSpinner(label, {
              detail: () => {
                const secs = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
                return `${secs}s (attempt ${attempt + 2}/${MAX_REQUEST_ATTEMPTS})`;
              },
              hint: "Esc to cancel",
              hintDelaySeconds: 0,
              showElapsed: false,
            });
            try {
              await abortableSleep(delay, signal);
            } finally {
              ui.stopSpinner();
            }
            // Back to the connecting phase for the next attempt.
            ui.startSpinner("Connecting to claude.ai", { hint: "Esc to interrupt", hintDelaySeconds: 3 });
          }
        }
      };

      try {
        const summary = await runTurn({
          complete,
          prompt: promptForTurn,
          instructions: buildInstructions(),
          firstMessage,
          maxTurns: opts.maxTurns,
          runExec,
          steer,
          pending: pendingExec,
          onPendingResults: (outcomes) => {
            pendingExec = outcomes;
          },
          ui: uiHandlers,
          signal: turnController.signal,
          ...(opts.stopAtExec === true ? { stopAtFirstExec: true } : {}),
          ...(preparedAttachments.attachments.length > 0 ? { attachments: preparedAttachments.attachments } : {}),
          ...(preparedAttachments.files.length > 0 ? { files: preparedAttachments.files } : {}),
        });
        shellNotes = shellNotes.slice(sentShellNotes);
        if (usedCarryOver) carryOver = null;
        toldMode = mode;
        toldEffort = effort;
        toldProject = project?.hash ?? "";
        const reply = currentReply.trim();
        if (reply.length > 0) {
          const asked = [text, ...steered].join("\n\n");
          threadSeq += 1;
          exchanges.push({ user: asked, assistant: reply, seq: threadSeq });
          conversationSyncedSeq = threadSeq;
          sessionLog({ type: "exchange", user: asked, assistant: reply, seq: threadSeq });
          if (exchanges.length > 20) exchanges = exchanges.slice(-20);
        }
        const warning = usageWarning(summary.usage);
        if (warning !== null && warning !== lastUsageWarning) {
          lastUsageWarning = warning;
          // The desktop and TUI show usage outside the timeline; an inline limit warning there is noise.
          if (!quietLimits) ui.printWarning(warning);
        }
        if (pendingExec.length > 0) {
          ui.printWarning(
            `Stopped with ${pendingExec.length} unsent exec result${pendingExec.length === 1 ? "" : "s"} — type /continue (or send any message) to hand ${pendingExec.length === 1 ? "it" : "them"} back to Claude.`,
          );
        } else if (turnTouchedFiles && interactive && ui.tty && !diffHintShown) {
          diffHintShown = true;
          ui.printInfo("Files changed · /diff shows what changed · undo with git checkout -- <file>");
        }
        return summary;
      } catch (err) {
        // The very first request of a new conversation failed: forget the empty
        // conversation so the next attempt injects the instructions again.
        if (createdThisTurn && !anyCompletedThisTurn) {
          const unused = conversationId;
          conversationId = null;
          lastMessageUuid = null;
          if (unused !== null) {
            const key = accountConversationKey(activeAccountName, account.orgId);
            if (conversations.get(key)?.conversationId === unused) conversations.delete(key);
          }
          await deleteRunConversation(unused, "unused");
        }
        if (usedCarryOver && anyCompletedThisTurn) carryOver = null;
        if (anyCompletedThisTurn) {
          toldMode = mode;
          toldEffort = effort;
          toldProject = project?.hash ?? "";
        }
        lastTurnError = err;
        if (turnController.signal.aborted) {
          if (!quitRequested) ui.printWarning("Interrupted.");
          if (pendingExec.length > 0 && !quitRequested) {
            ui.printInfo(formatPendingExecNotice(pendingExec.length));
          }
        } else {
          const rateLimited = err instanceof ClaudeWebError && err.kind === "rate_limit";
          // In the desktop bridge and TUI, usage limits are recovered silently (switch
          // account or wait and retry) so an automatic handoff never interrupts.
          if (!(rateLimited && quietLimits)) {
            ui.printError(`\n${describeWebError(err, { models: account.models })}`);
          }
          // Rate limits are retried across accounts in sendUserMessage; announce kept
          // exec results once there if recovery stops instead of once per failed account.
          if (pendingExec.length > 0 && !rateLimited) {
            ui.printInfo(formatPendingExecNotice(pendingExec.length));
          }
        }
        return null;
      } finally {
        controller = null;
        ui.stopSpinner();
        saveState();
      }
    };

    /**
     * Parallel sessions share one config.json, so another session may have
     * already saved a rotated sessionKey for this account.
     * Try that key before asking the person to sign in again.
     */
    const adoptSavedKey = async (): Promise<boolean> => {
      if (activeAccountName === null) return false;
      await saveChain;
      const cfg = await loadConfig(paths);
      const latest = (cfg?.accounts?.[activeAccountName] ?? "").trim();
      const currentClientKey = sessionKeyOf(client.cookieHeader) || activeCred.sessionKey;
      if (latest.length === 0 || latest === currentClientKey) return false;
      const next = new ClaudeWebClient({
        cookie: "sessionKey=" + latest,
        ...(baseUrl ? { baseUrl } : {}),
        ...installIdentity,
        onCookieChange: persistRotation,
      });
      try {
        await next.warmUp();
        const nextAccount = await next.getAccount();
        await saveChain;
        await clearAccountQuarantine(paths, latest);
        const nextLiveKey = sessionKeyOf(next.cookieHeader);
        if (nextLiveKey.length > 0 && nextLiveKey !== latest) await clearAccountQuarantine(paths, nextLiveKey);
        client = next;
        account = nextAccount;
        activeCred = {
          cookie: "sessionKey=" + latest,
          source: activeAccountName !== null ? "login" : "config",
          sessionKey: latest,
        };
        lastSavedKey = sessionKeyOf(next.cookieHeader) || latest;
        lastUsage = null;
        lastUsageWarning = null;
        if (!account.models.some((m) => m.id === activeModel)) activeModel = pickDefaultModel(account.models) ?? DEFAULT_MODEL;
        ui.updateChrome({
          model: activeModel,
          account: [account.email, account.plan].filter(Boolean).join(" · "),
        });
        if (!quietLimits) {
          ui.printInfo("Using the sessionKey saved by another session for " + activeAccountName + ".", { force: true });
        }
        return true;
      } catch (err) {
        if (err instanceof ClaudeWebError && err.kind === "auth") await quarantineAccount(paths, latest);
        return false;
      }
    };

    /** Re-authenticate mid-session (after a 401/expired sessionKey) and swap in the new client. */
    const relogin = async (): Promise<boolean> => {
      if (reader === null) return false;
      ui.printWarning("Your claude.ai session expired — sign in again to continue.");
      const login = await loginWithReader({
        reader,
        ui,
        paths,
        baseUrl,
        ...(activeAccountName !== null ? { accountName: activeAccountName } : {}),
      });
      if (login === null) return false;
      activeCred = login.credential;
      activeAccountName = login.savedAccount ?? null;
      loggedOut = false;
      lastSavedKey = activeCred.sessionKey;
      const next = new ClaudeWebClient({
        cookie: activeCred.cookie,
        ...(baseUrl ? { baseUrl } : {}),
        ...installIdentity,
        onCookieChange: persistRotation,
      });
      await next.warmUp();
      try {
        account = await next.getAccount();
      } catch (err) {
        ui.printError(describeWebError(err));
        return false;
      }
      await clearAccountQuarantine(paths, activeCred.sessionKey);
      const liveKey = sessionKeyOf(next.cookieHeader);
      if (liveKey.length > 0 && liveKey !== activeCred.sessionKey) await clearAccountQuarantine(paths, liveKey);
      client = next;
      await rememberAccount();
      checkpoints = [];
      return true;
    };

    // ---- multiple claude.ai accounts (/account) ---------------------------
    const accountEntries = async (): Promise<Array<{ name: string; key: string }>> => {
      const cfg = await loadConfig(paths);
      return Object.entries(cfg?.accounts ?? {})
        .map(([name, key]) => ({ name, key }))
        .sort((a, b) => a.name.localeCompare(b.name));
    };

    /** Rotate sorted entries so the first one after `current` comes first. */
    const afterAccount = <T extends { name: string }>(entries: T[], current: string | null): T[] => {
      if (current === null) return entries;
      const idx = entries.findIndex((e) => e.name.localeCompare(current) > 0);
      return idx <= 0 ? entries : [...entries.slice(idx), ...entries.slice(0, idx)];
    };

    /** The next saved account to try, in name order after the current one. */
    const nextAccountName = async (): Promise<string | null> => {
      const quarantine = await loadAccountQuarantine(paths);
      const names = filterQuarantinedCandidates(await accountEntries(), quarantine)
        .filter((e) => e.key !== activeCred.sessionKey)
        .map((e) => e.name);
      const idx = activeAccountName === null ? -1 : names.findIndex((n) => n.localeCompare(activeAccountName as string) > 0);
      const rotated = idx <= 0 ? names : [...names.slice(idx), ...names.slice(0, idx)];
      const candidates = rotated.filter((n) => n !== activeAccountName);
      return candidates[0] ?? null;
    };

    /**
     * Move the session to another claude.ai account. Each account keeps its own
     * tracked conversation, so switching back reuses that chat with a catch-up
     * transcript of exchanges that happened on other accounts; an account used
     * for the first time starts a fresh conversation seeded with a handoff.
     */
    const switchAccount = async (target: string, opts: { quiet?: boolean; quietSuccess?: boolean } = {}): Promise<boolean> => {
      const quiet = opts.quiet === true;
      const quietSuccess = quiet || opts.quietSuccess === true;
      const entry = (await accountEntries()).find((e) => e.name.toLowerCase() === target.toLowerCase());
      if (entry === undefined) {
        if (!quiet) ui.printError('No saved account named "' + target + '". /account lists them.');
        return false;
      }
      const cookie = "sessionKey=" + entry.key;
      const key = entry.key;
      const name = entry.name;
      const source: ResolvedCredential["source"] = "login";
      if (name === activeAccountName) {
        if (!quiet) ui.printInfo("Already using that account.", { force: true });
        return false;
      }

      let armed = false;
      const next = new ClaudeWebClient({
        cookie,
        ...(baseUrl ? { baseUrl } : {}),
        ...installIdentity,
        onCookieChange: (header) => {
          if (armed) persistRotation(header);
        },
      });
      let nextAccount: WebAccount;
      try {
        await next.warmUp();
        nextAccount = await next.getAccount();
      } catch (err) {
        if (err instanceof ClaudeWebError && err.kind === "auth") await quarantineAccount(paths, key);
        if (!quiet) ui.printError(describeWebError(err));
        return false;
      }
      await clearAccountQuarantine(paths, key);
      const nextLiveKey = sessionKeyOf(next.cookieHeader);
      if (nextLiveKey.length > 0 && nextLiveKey !== key) await clearAccountQuarantine(paths, nextLiveKey);

      await saveChain;
      captureActiveEntry();
      client = next;
      account = nextAccount;
      activeCred = { cookie, source, sessionKey: key };
      activeAccountName = name;
      lastSavedKey = key;
      armed = true;
      persistRotation(next.cookieHeader);
      await rememberAccount();
      if (!account.models.some((m) => m.id === activeModel)) activeModel = pickDefaultModel(account.models) ?? DEFAULT_MODEL;
      checkpoints = [];
      rewound = false;
      const reused = loadConversationEntry(activeAccountName, account.orgId);
      if (reused !== undefined) {
        conversationId = reused.conversationId;
        lastMessageUuid = reused.lastMessageUuid;
        contextChars = reused.contextChars;
        rewound = reused.rewound === true;
        conversationSyncedSeq = reused.syncedThroughSeq;
        const missed = exchanges.filter((e) => typeof e.seq === "number" && e.seq > conversationSyncedSeq);
        const catchUp = buildAccountCatchUp(missed);
        if (catchUp !== null) carryOver = catchUp;
        trackWebConversation(account.orgId, conversationId, "main");
      } else {
        const handoff = buildAccountHandoff(exchanges);
        if (handoff !== null && generationSeed !== null) {
          carryOver = `${generationSeed}\n\n${handoff}`;
        } else {
          carryOver = handoff ?? carryOver ?? generationSeed;
        }
        conversationId = null;
        lastMessageUuid = null;
        contextChars = 0;
        conversationSyncedSeq = threadSeq;
      }
      lastUsage = null;
      lastUsageWarning = null;
      // The account changed, but the local session stays one continuous thread.
      sessionLog({ type: "account" });
      saveState();
      ui.updateChrome({ model: activeModel, contextPercent: contextPercent(), account: [account.email, account.plan].filter(Boolean).join(" · ") });
      bridge?.publishCatalog();
      if (!quietSuccess) ui.printInfo("Switched to " + name + " (" + account.email + " · " + account.plan + ").", { force: true });
      return true;
    };

    const handleAccountCommand = async (arg: string): Promise<void> => {
      const [subRaw = "", nameArg = ""] = arg.split(/\s+/).filter((p) => p.length > 0);
      const sub = subRaw.toLowerCase();
      if (sub === "" && reader !== null && reader.canPick) {
        const entries = await accountEntries();
        const names = entries.map((e) => e.name);
        if (names.length > 0 && (names.length > 1 || names[0] !== activeAccountName)) {
          const current = activeAccountName === null ? -1 : names.indexOf(activeAccountName);
          const labels = names.map((n, i) => n + (i === current ? "  (current · " + account.email + ")" : ""));
          const choice = await reader.pick("Account", labels, Math.max(0, current));
          const chosen = choice === null || choice === current ? undefined : names[choice];
          if (chosen !== undefined) await switchAccount(chosen, { quietSuccess: quietLimits });
          return;
        }
      }
      if (sub === "" || sub === "list") {
        const entries = await accountEntries();
        const quarantine = await loadAccountQuarantine(paths);
        ui.printInfo("Current: " + (activeAccountName ?? "not saved") + " · " + account.email + " · " + account.plan, { force: true });
        if (entries.length === 0) ui.printInfo("No saved accounts. Add one with /account login <name>.", { force: true });
        for (const e of entries) {
          const flags = (e.name === activeAccountName ? "  (current)" : "") + (isAccountQuarantined(e.key, quarantine) ? "  (sign-in needed)" : "");
          ui.printInfo("  " + e.name + flags, { force: true });
        }
        ui.printInfo("/account use <name> · next · login <name> · add <name> · remove <name>", { force: true });
      } else if (sub === "use" || sub === "switch") {
        if (nameArg === "") ui.printError("Usage: /account use <name>");
        else await switchAccount(nameArg, { quietSuccess: quietLimits });
      } else if (sub === "next") {
        const target = await nextAccountName();
        if (target === null) ui.printInfo("There is no other account to switch to. Add one with /account login <name>.", { force: true });
        else await switchAccount(target, { quietSuccess: quietLimits });
      } else if (sub === "add" || sub === "login") {
        if (!isValidAccountName(nameArg)) {
          ui.printError('Usage: /account ' + sub + ' <name> (letters, digits, ".", "_" or "-", max 32 characters, starting with a letter or digit, not "default").');
          return;
        }
        if (reader === null) {
          ui.printError("/account " + sub + " needs an interactive session.");
          return;
        }
        const answer =
          sub === "login"
            ? await browserSignIn(ui, reader, baseUrl)
            : await reader.question(ui.promptForSessionKey(), { mask: true, kind: "secret" });
        if (answer === null || answer.trim().length === 0) {
          ui.printInfo(sub === "login" ? "Nothing saved. /account add <name> lets you paste a sessionKey instead." : "Cancelled.", { force: true });
          return;
        }
        const normalized = normalizeCookieInput(answer.trim());
        if (sessionKeyOf(normalized).length === 0) {
          ui.printError("That does not look like a claude.ai sessionKey (expected a value starting with sk-ant-sid01-…).");
          return;
        }
        try {
          const probe = new ClaudeWebClient({ cookie: normalized, ...(baseUrl ? { baseUrl } : {}), ...installIdentity });
          await probe.warmUp();
          const info = await probe.getAccount();
          const liveKey = sessionKeyOf(probe.cookieHeader) || sessionKeyOf(normalized);
          await saveAccount(paths, nameArg, "sessionKey=" + liveKey);
          await clearAccountQuarantine(paths, sessionKeyOf(normalized));
          if (liveKey !== sessionKeyOf(normalized)) await clearAccountQuarantine(paths, liveKey);
          bridge?.publishCatalog();
          ui.printInfo("Saved " + nameArg + " (" + info.email + " · " + info.plan + "). /account use " + nameArg + " switches to it.", { force: true });
        } catch (err) {
          ui.printError(describeWebError(err));
        }
      } else if (sub === "remove" || sub === "rm") {
        if (nameArg === "") {
          ui.printError("Usage: /account remove <name>");
          return;
        }
        try {
          const removed = await removeAccount(paths, nameArg);
          if (removed) bridge?.publishCatalog();
          ui.printInfo(
            removed ? "Removed " + nameArg + ". Switching is unaffected for this session." : 'No saved account named "' + nameArg + '".',
            { force: true },
          );
        } catch (err) {
          ui.printError("Could not update " + paths.file + ": " + errorText(err));
        }
      } else {
        ui.printError("Usage: /account [list] · use <name> · next · login <name> · add <name> · remove <name>");
      }
    };

    const contextWindowOf = (): number => account.models.find((m) => m.id === activeModel)?.contextWindow ?? 200_000;
    const estimatedTokens = (): number => Math.round(contextChars / 3.5);
    const contextPercent = (): number => Math.round((estimatedTokens() / contextWindowOf()) * 100);
    const compactAtPercent = opts.compactAt ?? 70;
    const kTokens = (n: number): string => (n >= 1000 ? String(Math.round(n / 100) / 10) + "k" : String(n));

    /**
     * Ask Claude for a handoff summary in the current conversation, then drop the
     * conversation: the next message starts a new one seeded with the summary.
     * If the summary cannot be had, fall back to the local exchange summary.
     */
    const compactConversation = async (auto: boolean): Promise<boolean> => {
      if (conversationId === null) {
        if (!auto) ui.printInfo("Nothing to compact yet: there is no conversation.", { force: true });
        return false;
      }
      const EXEC_FENCE = new RegExp("^" + "`".repeat(3) + "exec", "m");
      const compactController = new AbortController();
      controller = compactController;
      ui.startSpinner("Summarising the conversation", { hint: "Esc to interrupt", hintDelaySeconds: 3 });
      let written: string | null = null;
      let interrupted = false;
      try {
        const reply = await client.streamCompletion({
          orgId: account.orgId,
          conversationId,
          prompt: buildCompactionRequest(),
          model: activeModel,
          parentMessageUuid: lastMessageUuid,
          signal: compactController.signal,
        });
        const body = reply.text.trim();
        if (body.length > 0 && !EXEC_FENCE.test(body)) written = body;
        else ui.printWarning("Claude's summary was empty or tried to run code; using a shorter local summary instead.");
      } catch (err) {
        if (compactController.signal.aborted) interrupted = true;
        else ui.printWarning("Could not get a summary from Claude (" + errorText(err) + "); using a shorter local summary instead.");
      } finally {
        controller = null;
        ui.stopSpinner();
      }
      if (interrupted) {
        ui.printWarning("Interrupted. The conversation was not compacted.");
        return false;
      }
      checkpoints = [];
      const summary =
        written !== null ? buildCompactionSummary(written, [...store.keys()]) : buildCarryOverSummary(exchanges);
      if (summary === null) {
        ui.printInfo("Nothing to summarise yet.", { force: true });
        return false;
      }
      const before = contextPercent();
      const previousConversation = conversationId;
      carryOver = summary;
      generationSeed = summary;
      exchanges = [];
      conversationId = null;
      lastMessageUuid = null;
      rewound = false;
      contextChars = 0;
      conversationSyncedSeq = threadSeq;
      conversations.clear();
      sessionLog({ type: "compact", summaryChars: summary.length });
      saveState();
      ui.printInfo(
        "Compacted the conversation (it was about " + before + "% full). Your next message starts a new claude.ai conversation with the summary.",
        { force: true },
      );
      ui.updateChrome({ contextPercent: contextPercent() });
      await deleteRunConversation(previousConversation, "compacted");
      return true;
    };

    const autoCompactIfNeeded = async (): Promise<void> => {
      if (compactAtPercent <= 0 || conversationId === null || pendingExec.length > 0) return;
      const pct = contextPercent();
      if (pct < compactAtPercent) return;
      ui.printInfo("The conversation is about " + pct + "% full; compacting it before your message.", { force: true });
      await compactConversation(true);
    };

    /** Conversation and file state before each message of this run, for /rewind. */
    interface Checkpoint {
      text: string;
      conversationId: string | null;
      lastMessageUuid: string | null;
      conversationSyncedSeq: number;
      conversations: ConversationEntry[];
      exchanges: ConversationExchange[];
      pendingExec: ExecOutcome[];
      carryOver: string | null;
      contextChars: number;
      told: { mode: PermissionMode; effort: EffortLevel; project: string };
      snapshot: number | null;
    }
    /** Cleared whenever the session moves to another conversation. */
    let checkpoints: Checkpoint[] = [];

    const rewind = async (arg: string): Promise<void> => {
      if (reader === null || checkpoints.length === 0) {
        ui.printInfo("Nothing to rewind: there are no earlier messages in this conversation from this run.", { force: true });
        return;
      }
      const newestFirst = [...checkpoints].reverse();
      const labels = newestFirst.map((c) => clipText(c.text.replace(/\s+/g, " "), 100));
      let choice: number | null;
      if (/^\d+$/.test(arg)) choice = Number(arg) - 1;
      else if (reader.canPick) choice = await reader.pick("Rewind to just before which message?", labels);
      else {
        labels.forEach((label, i) => ui.printInfo(i + 1 + ". " + label, { force: true }));
        ui.printInfo("/rewind <number> goes back to just before that message.", { force: true });
        return;
      }
      if (choice === null) return;
      const target = newestFirst[choice];
      if (target === undefined) {
        ui.printError("There is no message " + (choice + 1) + ". /rewind lists them.");
        return;
      }
      let restoreFiles = false;
      if (snapshots !== null && target.snapshot !== null && target.snapshot !== snapshots.currentSeq) {
        const answer = await reader.question("  Also put the files back as they were then? y/N › ", { remember: false, kind: "confirm" });
        restoreFiles = answer !== null && /^y(es)?$/i.test(answer.trim());
      }
      const dropped = Math.max(0, exchanges.length - target.exchanges.length);
      const abandoned = target.conversationId === null ? conversationId : null;
      restoreConversations(target.conversations);
      conversationId = target.conversationId;
      lastMessageUuid = target.lastMessageUuid;
      conversationSyncedSeq = target.conversationSyncedSeq;
      exchanges = [...target.exchanges];
      pendingExec = [...target.pendingExec];
      carryOver = target.carryOver;
      contextChars = target.contextChars;
      ({ mode: toldMode, effort: toldEffort, project: toldProject } = target.told);
      shellNotes = [];
      checkpoints = checkpoints.slice(0, checkpoints.indexOf(target));
      rewound = true;
      if (conversationId !== null) {
        const entry = loadConversationEntry(activeAccountName, account.orgId);
        if (entry !== undefined && entry.conversationId === conversationId) {
          entry.lastMessageUuid = lastMessageUuid;
          entry.rewound = true;
          entry.contextChars = contextChars;
          entry.syncedThroughSeq = conversationSyncedSeq;
        } else {
          captureActiveEntry();
          const fresh = loadConversationEntry(activeAccountName, account.orgId);
          if (fresh !== undefined) fresh.rewound = true;
        }
      }
      sessionLog({ type: "rewind", dropped });
      saveState();
      ui.updateChrome({ contextPercent: contextPercent() });
      if (restoreFiles && snapshots !== null && target.snapshot !== null) {
        ui.printInfo(formatSnapshotChange("Restored the files", await snapshots.restore(target.snapshot)), { force: true });
      }
      await deleteRunConversation(abandoned, "rewound");
      ui.printInfo("Rewound to before: " + clipText(target.text.replace(/\s+/g, " "), 200), { force: true });
    };

    /** Count down to a usage-limit reset on this account. False when interrupted. */
    const waitForReset = async (resetAt: number): Promise<boolean> => {
      const abort = new AbortController();
      controller = abort;
      const delay = Math.max(0, resetAt - Date.now()) + 5_000;
      const deadline = Date.now() + delay;
      const clock = new Date(resetAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      if (!quietLimits) {
        ui.printInfo("Usage limit reached. Waiting until it resets at " + clock + ", then carrying on. Esc cancels.", { force: true });
      }
      ui.startSpinner(bridge !== null ? "Waiting for limit reset" : "Waiting for the limit to reset", {
        detail: () => formatDuration(Math.max(0, deadline - Date.now())),
        hint: "Esc to cancel",
        hintDelaySeconds: 0,
        showElapsed: false,
      });
      try {
        await abortableSleep(delay, abort.signal);
        return true;
      } catch {
        ui.printInfo("Stopped waiting. Send a message to try again.", { force: true });
        return false;
      } finally {
        controller = null;
        ui.stopSpinner();
      }
    };

    /** Run one user message; on an auth failure in interactive mode, sign in again and retry once. */
    const sendUserMessage = async (text: string, attachmentPaths: string[] = []): Promise<TurnSummary | null> => {
      lastTurnError = null;
      // Record the workspace before and after the turn so /undo can step back
      // whatever changed (file tools and shell commands alike).
      if (snapshots !== null) await snapshots.capture("before message");
      try {
        await autoCompactIfNeeded();
        if (interactive) {
          captureActiveEntry();
          checkpoints.push({
            text,
            conversationId,
            lastMessageUuid,
            conversationSyncedSeq,
            conversations: snapshotConversations(),
            exchanges: [...exchanges],
            pendingExec: [...pendingExec],
            carryOver,
            contextChars,
            told: { mode: toldMode, effort: toldEffort, project: toldProject },
            snapshot: snapshots?.currentSeq ?? null,
          });
        }
        const first = await handleMessage(text, attachmentPaths);
        if (first === null && isAuthError(lastTurnError) && !quitRequested) {
          if (await adoptSavedKey()) return await handleMessage(text, attachmentPaths);
          if (reader !== null && (await relogin())) return await handleMessage(text, attachmentPaths);
        }
        const limited = (err: unknown) => err instanceof ClaudeWebError && err.kind === "rate_limit";
        if (first !== null || !limited(lastTurnError) || quitRequested) return first;

        // Usage is reported with a completion. Try each credential at most once.
        await saveChain;
        const candidates = await accountEntries();
        const tried = new Set([activeCred.sessionKey, lastSavedKey]);
        const original = activeAccountName;
        let target = original;
        let resetAt = limitResetAt(lastTurnError, lastUsage);
        if (resetAt !== null) await recordAccountCooldown(paths, activeCred.sessionKey, resetAt);
        let continuing = anyCompletedThisTurn;
        const retry = () => continuing
          ? handleMessage("Continue from where you left off.")
          : handleMessage(text, attachmentPaths);

        const cooldowns = await loadAccountCooldowns(paths);
        const remaining = afterAccount(candidates, original).filter(
          (entry) => entry.name !== original && !tried.has(entry.key),
        );
        const { ready, cooling } = partitionCooldownCandidates(remaining, cooldowns);
        for (const entry of cooling) {
          if (resetAt === null || entry.resetsAtMs < resetAt) {
            target = entry.name;
            resetAt = entry.resetsAtMs;
          }
        }

        for (const entry of ready) {
          if (quitRequested) return null;
          if (tried.has(entry.key)) continue;
          tried.add(entry.key);
          if (!(await switchAccount(entry.name, { quiet: quietLimits }))) continue;
          tried.add(lastSavedKey);
          if (quitRequested) return null;
          const result = await retry();
          if (result !== null || !limited(lastTurnError)) return result;
          continuing ||= anyCompletedThisTurn;
          const reset = limitResetAt(lastTurnError, lastUsage);
          if (reset !== null) await recordAccountCooldown(paths, activeCred.sessionKey, reset);
          if (reset !== null && (resetAt === null || reset < resetAt)) {
            target = entry.name;
            resetAt = reset;
          }
        }
        if (quitRequested) return null;
        const refreshUsageAfterLimit = async (): Promise<void> => {
          if (bridge === null) return;
          const reqClient = client;
          const reqOrgId = account.orgId;
          const reqKey = sessionKeyOf(reqClient.cookieHeader) || activeCred.sessionKey;
          const result = await fetchAccountUsage(
            paths,
            reqKey,
            () => reqClient.getUsage(reqOrgId, AbortSignal.timeout(5_000)),
            { now: Date.now() },
          );
          if (client === reqClient) lastUsage = result.usage;
          bridge.publishCatalog();
        };
        const reportPendingExec = () => {
          if (pendingExec.length > 0) ui.printInfo(formatPendingExecNotice(pendingExec.length));
        };
        const reportLimit = () => {
          // In a terminal the failed attempt already printed the limit error.
          if (quietLimits) ui.printError(`\n${describeWebError(lastTurnError, { models: account.models })}`);
          reportPendingExec();
        };
        if (target !== null && target !== activeAccountName && !(await switchAccount(target, { quiet: quietLimits }))) {
          await refreshUsageAfterLimit();
          reportLimit();
          return null;
        }
        if (resetAt === null) {
          await refreshUsageAfterLimit();
          reportLimit();
          return null;
        }
        await refreshUsageAfterLimit();
        if (interactive && reader && resetAt - Date.now() <= MAX_LIMIT_WAIT_MS) {
          if (await waitForReset(resetAt)) {
            const result = await retry();
            if (result === null && limited(lastTurnError)) {
              await refreshUsageAfterLimit();
              reportLimit();
            }
            return result;
          }
          reportPendingExec();
        } else {
          ui.printInfo("The usage limit resets " + new Date(resetAt).toLocaleString() + ".", { force: true });
          reportPendingExec();
        }
        return null;
      } finally {
        if (snapshots !== null) await snapshots.capture("after message");
      }
    };

    const handleSnapshotsCommand = async (which: "undo" | "redo"): Promise<void> => {
      if (snapshots === null) {
        ui.printInfo("/" + which + " is only available in interactive sessions.", { force: true });
        return;
      }
      const result = which === "undo" ? await snapshots.undo() : await snapshots.redo();
      ui.printInfo(formatSnapshotChange(which === "undo" ? "Undid the last change" : "Redid the last undone change", result), {
        force: true,
      });
    };

    const handleRulesCommand = async (arg: string): Promise<void> => {
      const wanted = arg.trim().toLowerCase();
      if (wanted === "reload") {
        const loaded = await loadRules(workspaceRoot, paths.home);
        for (const w of loaded.warnings) ui.printWarning(w);
        rules = loaded.rules;
        ruleFiles = loaded.files;
        const own = rules.rules.filter((r) => r.source !== "built-in").length;
        ui.printInfo("Reloaded permission rules: " + own + " rule" + (own === 1 ? "" : "s") + " from " + (ruleFiles.length === 0 ? "no files" : ruleFiles.length + " file" + (ruleFiles.length === 1 ? "" : "s")) + ".", { force: true });
        return;
      }
      if (wanted.length > 0) {
        ui.printWarning("Usage: /rules [reload]");
        return;
      }
      for (const line of formatRules(rules, ruleFiles)) ui.printInfo(line, { force: true });
    };

    /** Expand `@file` mentions, attach files queued for this message, and send it. */
    const sendPreparedMessage = async (raw: string): Promise<TurnSummary | null> => {
      const expanded = await expandFileMentions(raw, { workspaceRoot });
      for (const w of expanded.warnings) ui.printWarning(w);
      for (const m of expanded.included) {
        ui.printInfo(
          "Attached " + m.path + " (" + (m.lines === 1 ? "1 line" : m.lines + " lines") + (m.truncated ? ", truncated" : "") + ")",
        );
      }
      const attached = queuedAttachments;
      queuedAttachments = [];
      return sendUserMessage(expanded.text, attached);
    };

    /** Split command arguments into paths, honouring single or double quotes (for /attach "my notes.md"). */
    const parsePathArgs = (arg: string): string[] => {
      const out: string[] = [];
      let current = "";
      let quote: string | null = null;
      for (let i = 0; i < arg.length; i++) {
        const ch = arg[i]!;
        if (quote !== null) {
          if (ch === quote) quote = null;
          else if (ch === "\\" && i + 1 < arg.length && (arg[i + 1] === quote || arg[i + 1] === "\\")) current += arg[++i]!;
          else current += ch;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (/\s/.test(ch)) {
          if (current.length > 0) {
            out.push(current);
            current = "";
          }
        } else {
          current += ch;
        }
      }
      if (current.length > 0) out.push(current);
      return out;
    };

    const queueAttachment = async (raw: string): Promise<void> => {
      const abs = path.resolve(workspaceRoot, raw);
      const display = displayAttachmentPath(workspaceRoot, abs);
      let stat: import("node:fs").Stats;
      try {
        stat = await fsp.stat(abs);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        ui.printWarning("Cannot attach " + display + ": " + (code === "ENOENT" || code === "ENOTDIR" ? "no such file." : errorText(err)));
        return;
      }
      if (!stat.isFile()) {
        ui.printWarning("Cannot attach " + display + ": it is not a regular file.");
        return;
      }
      if (stat.size > MAX_UPLOAD_BYTES) {
        ui.printWarning(
          "Cannot attach " + display + ": it is " + formatBytes(stat.size) + " (the attachment limit is " + formatBytes(MAX_UPLOAD_BYTES) + ").",
        );
        return;
      }
      const key = (p: string): string => {
        const resolved = path.resolve(workspaceRoot, p);
        return process.platform === "win32" ? resolved.toLowerCase() : resolved;
      };
      if (queuedAttachments.some((p) => key(p) === key(raw))) {
        ui.printInfo(display + " is already queued for your next message.", { force: true });
        return;
      }
      queuedAttachments.push(raw);
      ui.printInfo(
        "Queued " + display + " for your next message (" + queuedAttachments.length + " queued; /attachments lists or clears them).",
        { force: true },
      );
    };

    const handleAttachmentsCommand = (arg: string): void => {
      const wanted = arg.trim().toLowerCase();
      if (wanted === "clear") {
        if (queuedAttachments.length === 0) {
          ui.printInfo("No attachments queued.", { force: true });
          return;
        }
        const n = queuedAttachments.length;
        queuedAttachments = [];
        ui.printInfo("Cleared " + n + " queued attachment" + (n === 1 ? "" : "s") + ".", { force: true });
        return;
      }
      if (wanted.length > 0) {
        ui.printWarning("Usage: /attachments [clear]");
        return;
      }
      if (queuedAttachments.length === 0) {
        ui.printInfo("No attachments queued. Use /attach <path> to add one for your next message.", { force: true });
        return;
      }
      ui.printInfo("Attachments queued for your next message (sent as native claude.ai attachments):", { force: true });
      for (const p of queuedAttachments) {
        ui.printInfo("  " + displayAttachmentPath(workspaceRoot, path.resolve(workspaceRoot, p)), { force: true });
      }
    };

    const handleCommandsCommand = (arg: string): void => {
      if (arg.trim().length > 0) {
        ui.printWarning("Usage: /commands");
        return;
      }
      if (fileCommands().length === 0) {
        ui.printInfo(
          "No custom commands. Add markdown files to .raptor/commands/ (project) or " + paths.home + "/commands/ (global), then /reload or restart.",
          { force: true },
        );
        return;
      }
      ui.printInfo(
        "Custom commands (" + fileCommands().length + "). Type /name args; $ARGUMENTS and $1..$9 in the template are replaced, and @file mentions are attached:",
        { force: true },
      );
      for (const cmd of fileCommands()) {
        ui.printInfo(formatCustomCommand(cmd), { force: true });
      }
    };

    const handleReloadCommand = async (): Promise<void> => {
      const reloadedSkills = await loadSkills(workspaceRoot, paths.home);
      for (const w of reloadedSkills.warnings) ui.printWarning(w);
      skills = reloadedSkills.skills;
      const loaded = await loadProjectInstructions(workspaceRoot, paths.home, skillCatalog(skills));
      for (const w of loaded.warnings) ui.printWarning(w);
      const before = project?.hash ?? "";
      project = loaded.project;
      const loadedCommands = await loadCustomCommands(workspaceRoot, paths.home);
      for (const w of loadedCommands.warnings) ui.printWarning(w);
      customCommands = withSkills(loadedCommands.commands);
      if ((project?.hash ?? "") === before) {
        ui.printInfo(
          project === null
            ? "No project instructions found (AGENTS.md or CLAUDE.md in the workspace, or " + paths.home + "/AGENTS.md)."
            : "Project instructions are unchanged (" + describeProject(project) + ").",
          { force: true },
        );
      } else {
        ui.printInfo(
          project === null
            ? "Project instructions removed. Claude is told with your next message."
            : "Reloaded project instructions: " + describeProject(project) + ". Claude gets them with your next message.",
          { force: true },
        );
      }
      ui.printInfo(
        "Custom commands: " + loadedCommands.commands.length + " loaded from " + (loadedCommands.files.length === 0 ? "no files" : loadedCommands.files.length + " file" + (loadedCommands.files.length === 1 ? "" : "s")) + ".",
        { force: true },
      );
    };

    const handleModelsCommand = (arg: string): void => {
      const available = account.models;
      const wanted = arg.trim();
      if (wanted.length === 0) {
        if (available.length === 0) {
          ui.printInfo("Current model: " + activeModel + ". claude.ai did not list models for this account; /models <id> sets one.", { force: true });
          return;
        }
        ui.printInfo("Models on your plan (current: " + activeModel + "). /models <number or id> switches:", { force: true });
        available.forEach((m, i) => {
          const ctx = m.contextWindow !== undefined ? "  " + Math.round(m.contextWindow / 1000) + "k context" : "";
          const cur = m.id === activeModel ? "  (current)" : "";
          ui.printInfo(String(i + 1).padStart(2) + ". " + m.id + "  " + m.name + ctx + cur, { force: true });
        });
        return;
      }
      const lower = wanted.toLowerCase();
      let match: (typeof available)[number] | undefined;
      if (/^\d{1,2}$/.test(wanted)) {
        match = available[Number(wanted) - 1];
      } else {
        match =
          available.find((m) => m.id === wanted) ??
          available.find((m) => m.id.toLowerCase() === lower) ??
          available.find((m) => m.name.toLowerCase() === lower);
        if (match === undefined) {
          const partial = available.filter((m) => m.id.toLowerCase().includes(lower) || m.name.toLowerCase().includes(lower));
          if (partial.length === 1) match = partial[0];
        }
      }
      if (match === undefined) {
        if (available.length === 0 && !/^\d{1,2}$/.test(wanted)) {
          activeModel = wanted;
          modelRevision += 1;
          ui.updateChrome({ model: activeModel, contextPercent: contextPercent() });
          bridge?.publishCatalog();
          ui.printInfo("Model set to " + activeModel + ".", { force: true });
          return;
        }
        ui.printWarning('No model matches "' + wanted + '". /models lists the ones on your plan.');
        return;
      }
      activeModel = match.id;
      modelRevision += 1;
      ui.updateChrome({ model: activeModel, contextPercent: contextPercent() });
      bridge?.publishCatalog();
      ui.printInfo(
        "Model set to " + activeModel + ". It applies from your next message. If claude.ai keeps the conversation's original model, /new starts a fresh conversation on the new one.",
        { force: true },
      );
    };

    const handleModeCommand = (arg: string, announce = true): void => {
      const wanted = arg.trim();
      if (wanted.length === 0) {
        ui.printInfo("Permission mode: " + mode + ". " + modeRule(mode), { force: true });
        ui.printInfo("Modes: " + MODE_NAMES.join(", ") + ". /mode <name> switches.", { force: true });
        return;
      }
      const next = parseMode(wanted);
      if (next === null) {
        ui.printWarning('Unknown mode "' + wanted + '". Use one of: ' + MODE_NAMES.join(", ") + ".");
        return;
      }
      if (next === mode) {
        ui.printInfo("Already in " + mode + " mode.", { force: true });
        return;
      }
      mode = next;
      if (sessionOnDisk) savePermissions();
      ui.updateChrome({ mode: next, autoApprove: next === "auto" });
      bridge?.publishCatalog();
      if (announce) ui.printInfo("Permission mode: " + next + ". " + modeRule(next), { force: true });
    };

    const handleThinkingCommand = (arg: string): void => {
      const wanted = arg.trim().toLowerCase();
      if (wanted.length === 0) {
        ui.printInfo("Extended thinking is " + (thinking ? "on" : "off") + ". /thinking on or /thinking off changes it.", { force: true });
        return;
      }
      if (wanted === "on" || wanted === "off") {
        thinking = wanted === "on";
        ui.updateChrome({ thinking });
        bridge?.publishCatalog();
        ui.printInfo(
          thinking
            ? 'Extended thinking is on for new messages. It is sent to claude.ai as paprika_mode "extended", a field name from reverse-engineering that is unverified; if replies start failing, use /thinking off. Replies take longer and use more of your usage limit.'
            : "Extended thinking is off.",
          { force: true },
        );
        return;
      }
      ui.printWarning("Usage: /thinking [on|off]");
    };

    const handleEffortCommand = (arg: string): void => {
      const wanted = arg.trim();
      if (wanted.length === 0) {
        ui.printInfo("Effort: " + effort + ". " + effortSummary(effort), { force: true });
        ui.printInfo("Levels: " + EFFORT_LEVELS.join(", ") + ". /effort <level> changes it.", { force: true });
        return;
      }
      const next = parseEffort(wanted);
      if (next === null) {
        ui.printWarning('Unknown effort "' + wanted + '". Use one of: ' + EFFORT_LEVELS.join(", ") + ".");
        return;
      }
      if (next === effort) {
        ui.printInfo("Effort is already " + effort + ".", { force: true });
        return;
      }
      const previous = effort;
      effort = next;
      ui.updateChrome({ effort: next });
      bridge?.publishCatalog();
      ui.printInfo("effort: " + previous + " -> " + next, { force: true });
    };

    const handleModelCommand = (arg: string): void => {
      const wanted = arg.trim();
      const available = account.models;
      if (wanted.length === 0) {
        ui.printInfo(`Current model: ${activeModel}`, { force: true });
        if (available.length === 0) {
          ui.printInfo("claude.ai did not list models for this account; use /model <id> to set one.", { force: true });
        } else {
          const listed = available.map((m) => `${m.id}${m.id === activeModel ? " (current)" : ""}`).join(", ");
          ui.printInfo(`Models on your plan: ${listed}`, { force: true });
        }
        return;
      }
      const match =
        available.find((m) => m.id === wanted) ??
        available.find((m) => m.id.toLowerCase() === wanted.toLowerCase());
      if (available.length > 0 && match === undefined) {
        ui.printWarning(`Unknown model "${wanted}". Available on your plan: ${available.map((m) => m.id).join(", ")}`);
        return;
      }
      activeModel = match !== undefined ? match.id : wanted;
      modelRevision += 1;
      ui.updateChrome({ model: activeModel, contextPercent: contextPercent() });
      bridge?.publishCatalog();
      ui.printInfo(`Model set to ${activeModel}.`, { force: true });
    };

    /** Arrow-key list for /model and /models. False when there is nothing to show one with. */
    const pickModel = async (): Promise<boolean> => {
      const models = account.models;
      if (reader === null || !reader.canPick || models.length === 0) return false;
      const current = models.findIndex((m) => m.id === activeModel);
      const choice = await reader.pick("Model", models.map((m, i) => m.id + "  " + m.name + (i === current ? "  (current)" : "")), current);
      const chosen = choice === null ? undefined : models[choice];
      if (chosen !== undefined && chosen.id !== activeModel) handleModelCommand(chosen.id);
      return true;
    };

    /** `!command` output waiting to go to Claude with the next message. */
    let shellNotes: string[] = [];

    /** Shift+Tab. "auto" stays out of the cycle unless the run started there. */
    const cycleMode = (): void => {
      const cycle: PermissionMode[] = ["edit", "plan", "ask", ...(initialMode === "auto" ? (["auto"] as const) : [])];
      handleModeCommand(cycle[(cycle.indexOf(mode) + 1) % cycle.length] as string, tuiApp === null && bridge === null);
    };

    /** `!cmd` runs a command you typed yourself; `!!cmd` also keeps its output from Claude. */
    const runUserCommand = async (input: string): Promise<void> => {
      const share = !input.startsWith("!!");
      const command = input.slice(share ? 1 : 2).trim();
      if (command.length === 0) {
        ui.printInfo("Usage: !<command> runs it (output goes to Claude with your next message); !!<command> keeps the output private.", { force: true });
        return;
      }
      const abort = new AbortController();
      controller = abort;
      ui.startSpinner("Running command", { hint: "Esc to interrupt", hintDelaySeconds: 0 });
      try {
        const result = await runShellCommand({
          workspaceRoot,
          command,
          timeoutMs: 600_000,
          signal: abort.signal,
          onOutput: (chunk) => ui.showOutput(chunk),
        });
        ui.stopSpinner();
        const output = [result.stdout, result.stderr].filter((s) => s.length > 0).join("\n").trimEnd();
        const status = result.aborted ? "interrupted" : result.timedOut ? "timed out" : "exit " + result.exitCode;
        ui.printSection("$ " + command + "  (" + status + ")", stripAnsi(output) || "(no output)");
        sessionLog({ type: "tool", ok: result.exitCode === 0, text: "! " + clipText(command, 200) + " · " + status });
        if (share) {
          const body = clipText(stripAnsi(output), 4_000).replace(/<\/(user_shell_command|user_message)/gi, "<\\/$1");
          shellNotes.push(
            "<user_shell_command>\nThe user ran this in the workspace themselves (" + status + "):\n$ " + command + "\n" + body + "\n</user_shell_command>",
          );
          ui.printInfo("The output goes to Claude with your next message.");
        }
      } finally {
        ui.stopSpinner();
        controller = null;
      }
    };

    /** Best-effort sync of a claude.ai chat's name with an explicit local session rename. */
    const syncConversationTitle = async (orgId: string, id: string, title: string): Promise<void> => {
      if (title.length === 0) return;
      const reqClient = client;
      try {
        await reqClient.renameConversation(orgId, id, title, AbortSignal.timeout(10_000));
      } catch (err) {
        // A conversation deleted on the web is already out of sync; don't fail the local rename.
        if (err instanceof ClaudeWebError && err.status === 404) return;
        ui.printWarning("Could not rename the claude.ai conversation: " + errorText(err));
      }
    };

    /**
     * Delete every tracked claude.ai conversation for a deleted session, using
     * the live client for the active account and each other saved account's key
     * for its own chats. Best effort: one failure never stops the rest.
     */
    const deleteTrackedConversations = async (
      refs: readonly WebConversationRef[],
    ): Promise<{ deleted: number; failed: number; errors: string[] }> => {
      let deleted = 0;
      const errors: string[] = [];
      const cfg = await loadConfig(paths).catch(() => null);
      const tempClients = new Map<string, ClaudeWebClient>();
      const tempClientFor = async (name: string, key: string): Promise<ClaudeWebClient> => {
        const existing = tempClients.get(name);
        if (existing !== undefined) return existing;
        let liveKey = key;
        const temp = new ClaudeWebClient({
          cookie: "sessionKey=" + key,
          ...(baseUrl ? { baseUrl } : {}),
          ...installIdentity,
          onCookieChange: (header) => {
            const nextKey = sessionKeyOf(header);
            if (nextKey.length === 0 || nextKey === liveKey) return;
            const expected = liveKey;
            liveKey = nextKey;
            saveChain = saveChain
              .then(async () => {
                try {
                  await saveAccountIfCurrent(paths, name, header, expected);
                } catch {
                  /* best effort */
                }
              })
              .catch(() => {});
          },
        });
        try {
          await temp.warmUp();
        } catch {
          /* best effort */
        }
        tempClients.set(name, temp);
        return temp;
      };

      for (const ref of refs) {
        const savedName = ref.accountName;
        const isActive =
          ref.orgId === account.orgId && (savedName === undefined || savedName === activeAccountName);
        let reqClient: ClaudeWebClient | null = null;
        if (isActive) {
          reqClient = client;
        } else if (savedName !== undefined) {
          const savedKey = cfg?.accounts?.[savedName];
          if (typeof savedKey === "string" && savedKey.trim().length > 0) {
            reqClient = await tempClientFor(savedName, savedKey.trim());
          }
        }
        if (reqClient === null) {
          errors.push(
            "could not find the saved account for " +
              (savedName !== undefined ? '"' + savedName + '"' : "an unsaved credential"),
          );
          continue;
        }
        try {
          await reqClient.deleteConversation(ref.orgId, ref.conversationId, AbortSignal.timeout(10_000));
          deleted++;
        } catch (err) {
          if (err instanceof ClaudeWebError && err.status === 404) {
            deleted++;
            continue;
          }
          errors.push(errorText(err));
        }
      }
      return { deleted, failed: errors.length, errors };
    };

    /** What the desktop app lists and queries; `changes` and `setMode` also work while a task runs. */
    const bridgeHost: BridgeHost = {
      catalog: async () => ({
        model: activeModel,
        mode,
        effort,
        thinking,
        sessionId: writer?.id ?? null,
        saved: sessionOnDisk,
        account: activeAccountName ?? "",
        usagePercent: lastUsage?.percent ?? null,
        usage: lastUsage,
        models: account.models.map((m) => ({ id: m.id, name: m.name })),
        // Names only: the saved keys never leave this process.
        accounts: (await accountEntries()).map((entry) => entry.name),
        workspace: workspaceRoot,
        sessions: await listSessions(60, true),
        commands: [
          ...BUILTIN_COMMAND_NAMES.map((name) => ({ name, description: "" })),
          ...[...customCommands.values()].map((c) => ({ name: c.name, description: c.description })),
        ],
      }),
      setMode: (params) => handleModeCommand(String(params.mode ?? ""), false),
      // An image pasted into the client. Written synchronously, so it is queued before the message that follows it is read.
      pasteImage: (params) => {
        const extension = /^image\/(png|jpeg|gif|webp)$/.exec(String(params.type))?.[1];
        if (extension === undefined) throw new Error("Only PNG, JPEG, GIF and WebP images can be pasted.");
        const file = path.join(mkdtempSync(path.join(os.tmpdir(), "raptor-paste-")), "pasted." + extension);
        writeFileSync(file, Buffer.from(String(params.data ?? ""), "base64"));
        queuedAttachments.push(file);
      },
      // Files picked or dropped in the desktop composer; any absolute path is allowed,
      // including files outside the workspace. Runs synchronously so the submit message
      // right after it sees the queue already filled.
      attachFiles: (params) => {
        const raw = Array.isArray(params.paths) ? params.paths : [];
        const seen = new Set(
          queuedAttachments.map((entry) => {
            const abs = path.resolve(workspaceRoot, entry);
            return process.platform === "win32" ? abs.toLowerCase() : abs;
          }),
        );
        for (const value of raw) {
          if (typeof value !== "string" || value.trim().length === 0) continue;
          const abs = path.resolve(workspaceRoot, value);
          const key = process.platform === "win32" ? abs.toLowerCase() : abs;
          if (seen.has(key)) continue;
          seen.add(key);
          queuedAttachments.push(abs);
        }
        return { queued: queuedAttachments.length };
      },
      changes: () => readWorkspaceChanges(workspaceRoot),
      renameSession: async (params) => {
        const id = String(params.id);
        const title = String(params.title ?? "").trim();
        if (sessions === null || title === "") throw new Error("A session name cannot be empty.");
        await writer?.flush();
        if (!(await sessions.rename(id, title))) throw new Error("That session no longer exists.");
        const displayTitle = sessionTitle(title);
        const current = id === writer?.id;
        let remote: { orgId: string; conversationId: string } | null = null;
        if (current) {
          localTitle = displayTitle;
          if (conversationId !== null) remote = { orgId: account.orgId, conversationId };
        } else {
          // A saved session opened earlier: its claude.ai chat is reachable when it belongs to this account.
          const loaded = await sessions.load(id);
          const state = loaded?.parsed.state;
          if (state !== null && state !== undefined && state.conversationId !== null && state.orgId === account.orgId) {
            remote = { orgId: state.orgId, conversationId: state.conversationId };
          }
        }
        if (remote !== null) await syncConversationTitle(remote.orgId, remote.conversationId, displayTitle);
        return { sessions: await listSessions(60, true, false), sessionId: writer?.id ?? null };
      },
      settleSession: async (params) => {
        const id = String(params.id ?? "").trim();
        const settled = params.settled !== false;
        if (sessions === null) throw new Error("Sessions are turned off.");
        if (id.length === 0) throw new Error("Missing session id.");
        await writer?.flush();
        if (!(await sessions.settle(id, settled))) throw new Error("That session no longer exists.");
        return {
          sessions: await listSessions(60, true, false),
          sessionId: writer?.id ?? null,
          id,
          settled,
        };
      },
      getSessionSettings: async () => loadSessionSettings(paths),
      saveSessionSettings: async (params) => {
        const raw = params.autoSettleDays;
        const days = typeof raw === "number" ? raw : Number(raw);
        const settings = await saveSessionSettings(paths, { autoSettleDays: days });
        bridge?.publishCatalog();
        return { settings, sessions: await listSessions(60, true, false) };
      },
      exportSessions: async () => {
        if (sessions === null) throw new Error("Sessions are turned off.");
        await writer?.flush();
        return {
          version: 1,
          exportedAt: new Date().toISOString(),
          settings: await loadSessionSettings(paths),
          sessions: await sessions.exportAll(),
        };
      },
      deleteSession: async (params) => {
        const id = String(params.id);
        if (sessions === null) throw new Error("Sessions are turned off.");
        const current = id === writer?.id;
        if (current && controller !== null) throw new Error("Stop the running task before deleting its session.");
        await writer?.flush();
        const loaded = await sessions.load(id);
        if (loaded === null) throw new Error("That session no longer exists.");
        const refs = new Map<string, WebConversationRef>();
        const addRef = (ref: WebConversationRef): void => {
          const key = webConversationKey(ref.orgId, ref.conversationId);
          if (!refs.has(key)) refs.set(key, { ...ref });
        };
        for (const ref of loaded.parsed.state?.webConversations ?? []) addRef(ref);
        if (current) {
          // State is saved after each turn; merge in-memory refs in case the session is still fresh.
          for (const ref of webConversations.values()) addRef(ref);
          if (conversationId !== null) {
            addRef({
              orgId: account.orgId,
              conversationId,
              ...(activeAccountName !== null ? { accountName: activeAccountName } : {}),
              kind: "main",
            });
          }
        }
        if (!(await sessions.remove(id))) throw new Error("That session no longer exists.");
        if (current) {
          // Start clean, so nothing from the deleted session is written back or carried over.
          writer = sessions.create(activeModel);
          localTitle = "";
          sessionOnDisk = false;
          syncDraft();
          checkpoints = [];
          shellNotes = [];
          exchanges = [];
          pendingExec = [];
          carryOver = null;
          generationSeed = null;
          conversationId = null;
          lastMessageUuid = null;
          conversationSyncedSeq = 0;
          rewound = false;
          contextChars = 0;
          threadSeq = 0;
          conversations.clear();
          webConversations.clear();
          store.clear();
          bridge?.ui.clear();
        }
        for (const ref of refs.values()) runConversationIds.delete(ref.conversationId);
        const remote = await deleteTrackedConversations([...refs.values()]);
        if (remote.failed > 0) {
          ui.printWarning(
            "Deleted the local session, but could not delete " +
              remote.failed +
              " claude.ai conversation" +
              (remote.failed === 1 ? "" : "s") +
              ": " +
              (remote.errors[0] ?? "unknown error"),
          );
        }
        return {
          sessions: await listSessions(60, true, false),
          sessionId: writer?.id ?? null,
          deletedConversations: remote.deleted,
          failedConversations: remote.failed,
        };
      },
      // Tagged with the account, so a late answer is never shown under another one.
      usage: async () => {
        const name = activeAccountName ?? "";
        const reqClient = client;
        const reqOrgId = account.orgId;
        const reqKey = sessionKeyOf(reqClient.cookieHeader) || activeCred.sessionKey;
        const result = await fetchAccountUsage(
          paths,
          reqKey,
          () => reqClient.getUsage(reqOrgId, AbortSignal.timeout(15000)),
          { now: Date.now() },
        );
        if (client === reqClient && result.usage !== null) lastUsage = result.usage;
        return { account: name, usage: result.usage };
      },
      removeAccount: async (params) => {
        const name = String(params.name ?? "").trim();
        if (!isValidAccountName(name)) {
          throw new Error('Account names use letters, digits, ".", "_" or "-" (max 32 characters, and not "default").');
        }
        await saveChain;
        const removed = await removeAccount(paths, name);
        bridge?.publishCatalog();
        return { removed, accounts: (await accountEntries()).map((entry) => entry.name) };
      },
      exportAccounts: async () => {
        await saveChain;
        return exportAccountsBundle(paths);
      },
      importAccounts: async (params) => {
        await saveChain;
        const result = await importAccountsBundle(paths, params.data, {
          overwrite: params.overwrite !== false,
        });
        bridge?.publishCatalog();
        return result;
      },
      checkAccounts: async (params) => {
        await saveChain;
        const requested = typeof params.name === "string" ? params.name.trim() : "";
        const cfg = await loadConfig(paths);
        const targets = Object.entries(cfg?.accounts ?? {})
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, key]) => ({ name, cookie: "sessionKey=" + key }))
          .filter((entry) => requested.length === 0 || entry.name === requested);
        const results: AccountCheckResult[] = [];
        for (const entry of targets) {
          if (results.length > 0) await new Promise((resolve) => setTimeout(resolve, 120));
          results.push(
            await checkAccountStatus(paths, entry.name, entry.cookie, {
              baseUrl,
              skipQuarantined: requested.length === 0,
            }),
          );
        }
        return { results };
      },
      saveAccountKey: async (params) => {
        const name = String(params.name ?? "").trim();
        if (!isValidAccountName(name)) {
          throw new Error('Account names use letters, digits, ".", "_" or "-" (max 32 characters, and not "default").');
        }
        const normalized = normalizeCookieInput(String(params.key ?? "").trim());
        const key = sessionKeyOf(normalized);
        if (key.length === 0) {
          throw new Error("That does not look like a claude.ai sessionKey.");
        }
        await saveChain;
        let liveKey = key;
        const checked = await checkAccountStatus(paths, name, normalized, {
          baseUrl,
          onSessionKey: (nextKey) => {
            liveKey = nextKey;
          },
        });
        if (checked.status !== "valid") {
          throw new Error(checked.error ?? "Could not verify that sessionKey.");
        }
        await saveAccount(paths, name, "sessionKey=" + liveKey);
        bridge?.publishCatalog();
        return {
          result: checked,
          accounts: (await accountEntries()).map((entry) => entry.name),
        };
      },
      // Read a saved session's transcript without attaching to it (for viewing only).
      transcript: async (params) => {
        if (sessions === null) throw new Error("Sessions are turned off.");
        const id = String(params.id ?? "").trim();
        if (id.length === 0) throw new Error("Missing session id.");
        const found = await sessions.find(id);
        if ("error" in found || found.id !== id) throw new Error("That session no longer exists.");
        const loaded = await sessions.load(found.id);
        if (loaded === null) throw new Error("Could not read session " + found.id + ".");
        // Only text/transcript fields: never account keys or conversation ids.
        return {
          id: loaded.id,
          title: loaded.parsed.title,
          workspace: loaded.parsed.header?.workspace ?? null,
          updatedAt: loaded.parsed.updatedAt,
          mode: loaded.parsed.permissions?.mode ?? null,
          model: loaded.parsed.state?.model ?? loaded.parsed.header?.model ?? null,
          effort: loaded.parsed.state?.effort ?? null,
          history: loaded.parsed.history,
        };
      },
    };

    /** Commands that can run immediately while a turn is still in progress. */
    const busyCommandAllowed = (name: string, arg: string): boolean => {
      switch (name) {
        case "help":
        case "usage":
        case "context":
        case "model":
        case "models":
        case "mode":
        case "thinking":
        case "effort":
        case "rules":
        case "reload":
        case "commands":
        case "skills":
        case "attach":
        case "attachments":
        case "diff":
          return true;
        case "account": {
          const sub = (arg.split(/\s+/).filter((p) => p.length > 0)[0] ?? "").toLowerCase();
          return sub !== "use" && sub !== "switch" && sub !== "next";
        }
        default:
          return false;
      }
    };

    const runBusyCommand = async (name: string, arg: string): Promise<void> => {
      switch (name) {
        case "help":
          ui.printHelp();
          break;
        case "usage":
          ui.printUsage(lastUsage);
          break;
        case "context":
          ui.printInfo(
            "Context: about " + kTokens(estimatedTokens()) + " of " + kTokens(contextWindowOf()) + " tokens (" + contextPercent() + "%), estimated from message sizes; claude.ai does not report token counts. " +
              (compactAtPercent > 0 ? "Auto-compacts at " + compactAtPercent + "%." : "Auto-compaction is off.") +
              " /compact summarises now.",
            { force: true },
          );
          break;
        case "model":
          handleModelCommand(arg);
          break;
        case "models":
          handleModelsCommand(arg);
          break;
        case "mode":
          handleModeCommand(arg);
          break;
        case "thinking":
          handleThinkingCommand(arg);
          break;
        case "effort":
          handleEffortCommand(arg);
          break;
        case "rules":
          await handleRulesCommand(arg);
          break;
        case "reload":
          await handleReloadCommand();
          break;
        case "commands":
          handleCommandsCommand(arg);
          break;
        case "skills":
          if (skills.length === 0) {
            ui.printInfo("No skills. Add <name>/SKILL.md under .raptor/skills, .claude/skills, .agents/skills or " + paths.home + "/skills, then /reload.", { force: true });
          } else {
            ui.printSkillList(
              skills.map((s) => ({
                name: s.name,
                description: s.description,
                project: !path.relative(workspaceRoot, s.dir).startsWith("..") && !path.isAbsolute(path.relative(workspaceRoot, s.dir)),
              })),
            );
          }
          break;
        case "attach": {
          if (arg.length === 0) {
            ui.printWarning('Usage: /attach <path> (quote paths with spaces: /attach "my notes.md")');
            break;
          }
          const attachPaths = parsePathArgs(arg);
          if (attachPaths.length === 0) {
            ui.printWarning("Usage: /attach <path>");
            break;
          }
          for (const p of attachPaths) await queueAttachment(p);
          break;
        }
        case "attachments":
          handleAttachmentsCommand(arg);
          break;
        case "diff":
          await showWorkspaceDiff(ui, workspaceRoot);
          break;
        case "account":
          await handleAccountCommand(arg.length > 0 ? arg : "list");
          break;
        default:
          break;
      }
    };

    if (reader) {
      reader.completer = createCompleter({
        workspaceRoot,
        commands: () => [...BUILTIN_COMMAND_NAMES, ...(tuiApp ? ["sidebar"] : []), ...customCommands.keys()],
      });
      reader.onCycleMode = cycleMode;
      reader.onImmediateCommand = (name, arg) => {
        if (!busyCommandAllowed(name, arg)) return false;
        void runBusyCommand(name, arg).catch((err) => ui.printError(errorText(err)));
        return true;
      };
      if (reader instanceof LineReader) {
        const lineReader = reader;
        ui.typedAhead = () => lineReader.typedAhead;
      }
      reader.onInterrupt = () => {
        if (controller) controller.abort();
        else reader?.close();
      };
      reader.onEscape = () => {
        if (controller) controller.abort();
      };
    }

    bridge?.serve(bridgeHost);

    // Raw-mode terminals deliver Ctrl+C through readline (above); this covers
    // one-shot runs and other environments where the OS sends SIGINT.
    const onSigint = () => {
      if (controller) controller.abort();
      else if (reader) reader.close();
      else process.exit(130);
    };
    process.on("SIGINT", onSigint);

    try {
      ui.printBanner({
        model: activeModel,
        workspaceRoot,
        autoApprove: initialMode === "auto",
        ...(account.email ? { email: account.email } : {}),
        ...(account.plan ? { plan: account.plan } : {}),
        ...(account.orgName ? { orgName: account.orgName } : {}),
        ...(baseUrl ? { customEndpoint: true } : {}),
      });
      ui.updateChrome({
        mode,
        thinking,
        effort,
        contextPercent: contextPercent(),
        autoApprove: mode === "auto",
      });

      if (initialMode !== "edit") ui.printInfo("Permission mode: " + initialMode + ". " + modeRule(initialMode));
      if (thinking) ui.printInfo("Extended thinking is on (experimental).");
      if (opts.deleteConversations === true) {
        ui.printInfo("Conversations created by this run will be deleted from claude.ai when finished (local session transcripts are kept).");
      }
      if (opts.stopAtExec === true) {
        ui.printInfo("Each reply stops streaming at its first complete exec block and the block runs immediately.");
      }
      if (queuedAttachments.length > 0) {
        ui.printInfo(
          "Attachments queued for your next message: " +
            queuedAttachments.map((p) => displayAttachmentPath(workspaceRoot, path.resolve(workspaceRoot, p))).join(", ") +
            ".",
        );
      }
      {
        const own = rules.rules.filter((r) => r.source !== "built-in");
        if (own.length > 0) {
          const n = (a: string): number => own.filter((r) => r.action === a).length;
          ui.printInfo("Permission rules: " + n("deny") + " deny, " + n("ask") + " ask, " + n("allow") + " allow (/rules lists them).");
        }
        for (const w of initialRules.warnings) ui.printWarning(w);
      }
      for (const w of initialProject.warnings) ui.printWarning(w);
      for (const w of initialCommands.warnings) ui.printWarning(w);
      ui.printLoaded({
        project: project !== null && project.sources.some((s) => s !== "your skills") ? describeProject(project) : null,
        skills: skills.length,
        commands: fileCommands().map((c) => c.name),
      });
      if (initialEffort !== "medium") ui.printInfo("Effort: " + initialEffort + ".");

      {
        const resumeRef = opts.resume !== undefined ? opts.resume : opts.continue === true ? "" : undefined;
        if (resumeRef !== undefined) {
          if (sessions === null) {
            ui.printError("--resume and --continue need session recording; remove --no-session.");
            return 1;
          }
          const found = await sessions.find(resumeRef);
          if ("error" in found) {
            if (resumeRef === "") ui.printWarning(found.error + " Starting a new session.");
            else {
              ui.printError(found.error);
              return 1;
            }
          } else {
            const loaded = await sessions.load(found.id);
            if (loaded === null) {
              ui.printError("Could not read session " + found.id + ".");
              return 1;
            }
            await attachSession(loaded, requestedModel.length === 0);
          }
        }
      }

      if (interactive && reader) {
        syncDraft();
        /** Read one message; a trailing backslash continues on the next line. */
        const readMultiline = async (): Promise<string | null> => {
          const first = await reader!.question(ui.prompt(), { kind: "main" });
          if (first === null) return null;
          const stripped = stripLineContinuation(first);
          if (!stripped.continues) return first;
          const parts = [stripped.text];
          let continues = true;
          while (continues) {
            const next = await reader!.question(ui.continuationPrompt(), { kind: "continuation" });
            if (next === null) break;
            const step = stripLineContinuation(next);
            parts.push(step.text);
            continues = step.continues;
          }
          return parts.join("\n");
        };

        while (!quitRequested) {
          // A prompt left pending by an earlier phase (e.g. an approval for a
          // script that has since ended) must never wedge the session.
          reader.cancelPending();
          const answer = await readMultiline();
          if (answer === null) break;
          const input = answer.trim();
          if (input.length === 0) continue;

          if (input.startsWith("!")) {
            await runUserCommand(input);
            continue;
          }

          const commandMatch = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(input);
          if (commandMatch !== null) {
            const name = (commandMatch[1] ?? "").toLowerCase();
            const arg = (commandMatch[2] ?? "").trim();
            switch (name) {
              case "exit":
              case "quit":
                quitRequested = true;
                break;
              case "help":
                ui.printHelp();
                break;
              case "usage":
                ui.printUsage(lastUsage);
                break;
              case "new":
              case "clear": {
                const previousConversation = conversationId;
                checkpoints = [];
                shellNotes = [];
                const summary = buildCarryOverSummary(exchanges);
                carryOver = summary;
                generationSeed = summary;
                exchanges = [];
                pendingExec = [];
                conversationId = null;
                lastMessageUuid = null;
                rewound = false;
                conversationSyncedSeq = threadSeq;
                conversations.clear();
                store.clear();
                contextChars = 0;
                sessionLog({ type: "new" });
                saveState();
                ui.updateChrome({ contextPercent: contextPercent() });
                ui.printInfo(
                  summary !== null
                    ? "Started a new conversation (carrying over a short summary of the previous one)."
                    : "Started a new conversation.",
                  { force: true },
                );
                tuiApp?.showHome();
                bridge?.ui.clear();
                await deleteRunConversation(previousConversation, "replaced");
                break;
              }
              case "continue": {
                if (pendingExec.length === 0) ui.printInfo("Asking Claude to continue.", { force: true });
                await sendUserMessage("Continue from where you left off.");
                break;
              }
              case "rewind":
                await rewind(arg);
                break;
              case "model":
                if (arg.length === 0 && (await pickModel())) break;
                handleModelCommand(arg);
                break;
              case "diff":
                await showWorkspaceDiff(ui, workspaceRoot);
                break;
              case "account":
                await handleAccountCommand(arg);
                break;
              case "logout": {
                try {
                  const removed = await clearConfig(paths);
                  loggedOut = true;
                  ui.printInfo(
                    removed
                      ? `Logged out: deleted the saved session from ${paths.file}. This session keeps working until you exit.`
                      : `No saved session to remove (${paths.file} does not exist).`,
                    { force: true },
                  );
                  const envSet =
                    (process.env.CLAUDE_SESSION_KEY ?? "").trim().length > 0 ||
                    (process.env.CLAUDE_COOKIE ?? "").trim().length > 0;
                  if (envSet) {
                    ui.printWarning("CLAUDE_SESSION_KEY / CLAUDE_COOKIE is set in your environment and is not affected by /logout.");
                  }
                } catch (err) {
                  ui.printError(`Could not remove ${paths.file}: ${errorText(err)}`);
                }
                break;
              }
              case "rules":
                await handleRulesCommand(arg);
                break;
              case "undo":
              case "redo":
                if (arg.length > 0) {
                  ui.printWarning("Usage: /" + name);
                  break;
                }
                await handleSnapshotsCommand(name);
                break;
              case "compact":
                await compactConversation(false);
                break;
              case "context": {
                ui.printInfo(
                  "Context: about " + kTokens(estimatedTokens()) + " of " + kTokens(contextWindowOf()) + " tokens (" + contextPercent() + "%), estimated from message sizes; claude.ai does not report token counts. " +
                    (compactAtPercent > 0 ? "Auto-compacts at " + compactAtPercent + "%." : "Auto-compaction is off.") +
                    " /compact summarises now.",
                  { force: true },
                );
                break;
              }
              case "reload":
                await handleReloadCommand();
                break;
              case "commands":
                handleCommandsCommand(arg);
                break;
              case "skills":
                if (skills.length === 0) {
                  ui.printInfo("No skills. Add <name>/SKILL.md under .raptor/skills, .claude/skills, .agents/skills or " + paths.home + "/skills, then /reload.", { force: true });
                } else {
                  ui.printSkillList(
                    skills.map((s) => ({
                      name: s.name,
                      description: s.description,
                      project: !path.relative(workspaceRoot, s.dir).startsWith("..") && !path.isAbsolute(path.relative(workspaceRoot, s.dir)),
                    })),
                  );
                }
                break;
              case "attach": {
                if (arg.length === 0) {
                  ui.printWarning('Usage: /attach <path> (quote paths with spaces: /attach "my notes.md")');
                  break;
                }
                const paths = parsePathArgs(arg);
                if (paths.length === 0) {
                  ui.printWarning("Usage: /attach <path>");
                  break;
                }
                for (const p of paths) await queueAttachment(p);
                break;
              }
              case "attachments":
                handleAttachmentsCommand(arg);
                break;
              case "models":
                if (arg.length === 0 && (await pickModel())) break;
                handleModelsCommand(arg);
                break;
              case "mode":
                handleModeCommand(arg);
                break;
              case "thinking":
                handleThinkingCommand(arg);
                break;
              case "effort":
                handleEffortCommand(arg);
                break;
              case "sessions": {
                if (sessions === null) {
                  ui.printInfo("Session recording is off (--no-session).", { force: true });
                  break;
                }
                const list = await listSessions(15, false);
                if (list.length === 0) {
                  ui.printInfo("No earlier sessions for this workspace.", { force: true });
                } else {
                  ui.printInfo("Sessions in this workspace, newest first. /resume <number or id> continues one:", { force: true });
                  const now = Date.now();
                  list.forEach((s, i) => ui.printInfo(formatSessionLine(s, i + 1, now, writer?.id), { force: true }));
                }
                break;
              }
              case "resume": {
                if (sessions === null) {
                  ui.printInfo("Session recording is off (--no-session).", { force: true });
                  break;
                }
                let ref = arg;
                if (ref.length === 0 && reader.canPick) {
                  const list = await listSessions(15, false);
                  const now = Date.now();
                  const choice = await reader.pick("Resume which session?", list.map((s, i) => formatSessionLine(s, i + 1, now, writer?.id).trim()));
                  const picked = choice === null ? undefined : list[choice];
                  if (picked === undefined) {
                    if (list.length === 0) ui.printInfo("No earlier sessions for this workspace.", { force: true });
                    break;
                  }
                  ref = picked.id;
                }
                if (ref.length === 0) {
                  ui.printError("Usage: /resume <number or id>. /sessions lists them.");
                  break;
                }
                const found = await sessions.find(ref);
                if ("error" in found) {
                  ui.printError(found.error);
                  break;
                }
                const loaded = await sessions.load(found.id);
                if (loaded === null) {
                  ui.printError("Could not read session " + found.id + ".");
                  break;
                }
                await attachSession(loaded, false);
                break;
              }
              default: {
                const custom = customCommands.get(name);
                if (custom !== undefined) {
                  await sendPreparedMessage(expandCustomCommand(custom, arg));
                  break;
                }
                ui.printError(`Unknown command: /${name}. Type /help to see the available commands.`);
                break;
              }
            }
            continue;
          }

          await sendPreparedMessage(input);
        }
        return 0;
      }

      let outgoing = promptText;
      {
        const oneShotCommand = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(promptText.trim());
        if (oneShotCommand !== null) {
          const custom = customCommands.get((oneShotCommand[1] ?? "").toLowerCase());
          if (custom !== undefined) outgoing = expandCustomCommand(custom, (oneShotCommand[2] ?? "").trim());
        }
      }
      const summary = await sendPreparedMessage(outgoing);
      return summary === null ? 1 : 0;
    } finally {
      process.off("SIGINT", onSigint);
      await deleteRunConversation(conversationId, "current");
      if (writer !== null) {
        await writer.flush();
        if (writer.wrote) ui.printInfo("Session " + writer.id + " saved. Resume it with: raptor --resume " + writer.id);
        if (writer.failed) ui.printWarning("Could not write the session transcript (is " + paths.home + " writable?).");
      }
    }
  } finally {
    await saveChain.catch(() => {});
    if (reader) {
      const history = reader.getHistory();
      reader.close();
      if (tuiApp !== null) {
        try {
          await tuiApp.closed;
        } catch {
          /* the renderer failed to shut down cleanly */
        }
      }
      if (history.length > 0) {
        try {
          await saveHistory(paths, history);
        } catch {
          /* history persistence is best-effort */
        }
      }
    }
  }
}

async function main(argv: string[]): Promise<void> {
  const program = new Command()
    .name("raptor")
    .description(
      "Code Mode coding agent for Claude via your own claude.ai account (free tier works): one `exec` tool, typed TypeScript tools, your local workspace.",
    )
    .version(pkg.version)
    .argument("[prompt...]", "task to run; omit it (with a TTY) to start an interactive session")
    .option(
      "-m, --model <model>",
      "claude.ai model id (default: the first Sonnet your plan offers)",
      envVar(process.env, "MODEL"),
    )
    .option(
      "--max-turns <n>",
      "max model requests per user message",
      parsePositiveInt("--max-turns"),
      DEFAULT_MAX_TURNS,
    )
    .option(
      "--timeout <ms>",
      "time limit for one exec script in milliseconds",
      parsePositiveInt("--timeout"),
      DEFAULT_EXEC_TIMEOUT_MS,
    )
    .option("-y, --yes", "allow shell commands without asking (non-interactive runs deny unless set)", false)
    .option(
      "-i, --interactive",
      "force the line-by-line session instead of a one-shot run (works with piped stdin, e.g. for scripts and tests)",
      false,
    )
    .option("-v, --verbose", "show exec source code and the full output each exec sends back to the model", false)
    .option(
      "-q, --quiet",
      "hide the banner, exec previews, tool traces, logs and turn summaries (answers, prompts and errors only)",
      false,
    )
    .option("--no-color", "disable colored output")
    .option(
      "--record <dir>",
      "save each reply's raw event stream (ids and keys redacted) to this directory, for tests and debugging",
    )
    .option("-c, --continue", "continue the most recent session in this workspace (see /sessions)", false)
    .option("-r, --resume <id>", "resume a saved session by id, id prefix or number from /sessions")
    .option("--no-session", "do not save a local transcript of this run")
    .option(
      "--mode <mode>",
      "permission mode: plan (read-only), ask (approve every edit and command), edit (default: edits applied, commands asked), auto (no prompts; what -y sets)",
    )
    .option("--thinking", "turn on extended thinking (experimental; see /thinking)", false)
    .option("--effort <level>", "effort hint for Claude: low, medium or high (default medium)")
    .option(
      "--compact-at <percent>",
      "summarise and restart the conversation when the estimated context is this percent full (0 turns it off)",
      parsePercent("--compact-at"),
      70,
    )
    .option(
      "--lazy-tools",
      "send a compact tool index instead of full declarations; Claude fetches declarations on demand with tools.describe(...)",
      false,
    )
    .option(
      "--delete-conversations",
      "delete each claude.ai conversation this run creates once it is finished with it (replaced or compacted chats, sub-agents, and the active chat on exit)",
      false,
    )
    .option(
      "--attach <path>",
      "attach a file natively to your message (repeatable; text files are sent inline, images, PDFs and other binary files are uploaded to claude.ai first)",
      collectValues,
      [] as string[],
    )
    .option(
      "--stop-at-exec",
      "stop reading each reply as soon as its first exec block closes and run it right away (later prose or blocks in that reply are skipped)",
      false,
    )
    .option("--tui", "use the full-screen OpenTUI interface for interactive sessions (needs Bun >= 1.3.14 or Node >= 26.4.0)", false)
    .option("--no-daemon", "keep the interactive TUI session in this process instead of a background daemon (also RAPTOR_NO_DAEMON=1)")
    .addOption(new Option("--daemon-session <id>", "attach the TUI to a running background session by id").hideHelp())
    .addOption(new Option("--bridge", "serve a graphical client over JSON lines (used by the desktop app)").hideHelp())
    .showHelpAfterError()
    .action(async (promptParts: string[], options: CliOptions) => {
      if (
        options.tui === true &&
        promptParts.length === 0 &&
        Boolean((process.stdin as NodeJS.ReadStream & { isTTY?: boolean }).isTTY) &&
        Boolean((process.stdout as NodeJS.WriteStream & { isTTY?: boolean }).isTTY)
      ) {
        const outcome = ensureTuiRuntime({
          env: process.env,
          argv: process.argv.slice(2),
          entry: process.argv[1] ?? "",
          execPath: process.execPath,
        });
        if (outcome.kind === "relaunched") {
          process.exitCode = outcome.status;
          return;
        }
        if (outcome.kind === "fallback") {
          process.stderr.write("raptor: --tui unavailable: " + outcome.reason + ". " + outcome.hint + "\n");
          options.tui = false;
        }
      }
      const code = await runCli(promptParts, options);
      if (code !== 0) process.exitCode = code;
    });

  program
    .command("doctor")
    .description("check credentials, claude.ai connectivity and the reply stream, and say what looks wrong")
    .option(
      "--ping",
      "also send one short test message (uses a little of your usage limit; the test chat is deleted afterwards)",
      false,
    )
    .action(async (options: { ping: boolean }) => {
      const code = await runDoctorCommand(options.ping);
      if (code !== 0) process.exitCode = code;
    });

  program
    .command("update")
    .description("check for and install raptor updates from the configured update manifest")
    .option("--check", "only check for an update, do not install it", false)
    .option("--json", "print the result as JSON", false)
    .option("--set-source <url>", "save (or clear, with an empty value) the update manifest URL")
    .addOption(new Option("--desktop-exe <path>", "also replace this desktop executable").hideHelp())
    .addOption(new Option("--desktop-pid <pid>", "wait for this desktop process to exit before replacing it").hideHelp())
    .addOption(new Option("--restart", "restart the desktop app after installing its update").hideHelp())
    .action(
      async (options: {
        check?: boolean;
        json?: boolean;
        setSource?: string;
        desktopExe?: string;
        desktopPid?: string;
        restart?: boolean;
      }) => {
        const pid = options.desktopPid !== undefined ? Number(options.desktopPid) : undefined;
        const code = await runUpdateCommand(
          {
            ...(options.check === true ? { check: true } : {}),
            ...(options.json === true ? { json: true } : {}),
            ...(options.setSource !== undefined ? { setSource: options.setSource } : {}),
            ...(options.desktopExe !== undefined ? { desktopExe: options.desktopExe } : {}),
            ...(pid !== undefined && Number.isFinite(pid) ? { desktopPid: pid } : {}),
            ...(options.restart === true ? { restart: true } : {}),
          },
          { version: pkg.version, paths: getConfigPaths() },
        );
        if (code !== 0) process.exitCode = code;
      },
    );

  program
    .command("paths")
    .description("show or customize the data folder and desktop CLI/Node executable paths")
    .option("--json", "print the result as JSON", false)
    .option("--set-data <path>", "save a custom data folder (copies existing data when the new folder is empty)")
    .option("--reset-data", "move the data folder back to the default location", false)
    .option("--set-cli <path>", "save the CLI script or executable used by the desktop app")
    .option("--reset-cli", "clear the saved desktop CLI path", false)
    .option("--set-node <path>", "save the Node executable used by the desktop app to run a JavaScript CLI")
    .option("--reset-node", "clear the saved desktop Node path", false)
    .action(async (options: {
      json?: boolean;
      setData?: string;
      resetData?: boolean;
      setCli?: string;
      resetCli?: boolean;
      setNode?: string;
      resetNode?: boolean;
    }) => {
      const code = await runPathsCommand(
        {
          ...(options.json === true ? { json: true } : {}),
          ...(options.setData !== undefined ? { setData: options.setData } : {}),
          ...(options.resetData === true ? { resetData: true } : {}),
          ...(options.setCli !== undefined ? { setCli: options.setCli } : {}),
          ...(options.resetCli === true ? { resetCli: true } : {}),
          ...(options.setNode !== undefined ? { setNode: options.setNode } : {}),
          ...(options.resetNode === true ? { resetNode: true } : {}),
        },
        { env: process.env, userHome: os.homedir() },
      );
      if (code !== 0) process.exitCode = code;
    });

  await program.parseAsync(argv);
}

async function runEntry(argv: string[]): Promise<void> {
  const raw = argv.slice(2);
  const first = raw[0];
  if (first === "--daemon") {
    const { runDaemon } = await import("./daemon.js");
    await runDaemon({ cliEntry: argv[1] ?? "" });
    return;
  }
  if (first === "--daemon-list") {
    const { daemonListSessions, liveDaemon } = await import("./daemon.js");
    const info = await liveDaemon();
    const sessions = info === null ? [] : await daemonListSessions(info).catch(() => []);
    process.stdout.write(JSON.stringify({ daemon: info !== null, sessions }) + "\n");
    return;
  }
  if (first === "--daemon-stop-all") {
    const { daemonListSessions, daemonStopSession, liveDaemon } = await import("./daemon.js");
    const info = await liveDaemon();
    if (info === null) {
      process.stdout.write(JSON.stringify({ daemon: false, stopped: 0 }) + "\n");
      return;
    }
    const sessions = await daemonListSessions(info).catch(() => []);
    let stopped = 0;
    for (const s of sessions) {
      try {
        await daemonStopSession(info, s.id);
        stopped += 1;
      } catch {
        /* session may have already ended */
      }
    }
    process.stdout.write(JSON.stringify({ daemon: true, stopped }) + "\n");
    return;
  }
  if (first === "--client") {
    const { parseClientArgs, runClientProxy } = await import("./client-proxy.js");
    const outcome = await runClientProxy(raw.slice(1));
    if (outcome === "done") return;
    const parsed = parseClientArgs(raw.slice(1));
    const runtime = cliRuntime();
    const bridgeArgv = [
      runtime.command,
      runtime.entry,
      "--bridge",
      ...parsed.args,
      ...(parsed.resume !== undefined ? ["--resume", parsed.resume] : []),
      ...(parsed.continue ? ["--continue"] : []),
    ];
    await main(bridgeArgv);
    return;
  }
  await main(argv);
}

runEntry(process.argv).catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
