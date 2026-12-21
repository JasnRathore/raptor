import { spawn, type ChildProcess } from "node:child_process";
import { ToolError, type ToolNamespace, type ToolSpec } from "./types.js";
import { asObject, getOptionalPositiveInt, getString } from "./validate.js";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_STREAM_CHARS = 30_000;

/** Shell commands currently running, so a timed-out or cancelled exec can take them down. */
const activeChildren = new Set<ChildProcess>();

export function killActiveShellCommands(): void {
  for (const child of activeChildren) killTree(child);
}

export interface ShellRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  durationMs: number;
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    try {
      // cmd.exe spawns the real command as a child; taskkill /T takes the tree down.
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } catch {
      try {
        child.kill();
      } catch {
        /* already gone */
      }
    }
  } else {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

/** Credentials that shell children never need; keep them out of the model's reach. */
const STRIPPED_ENV_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_SESSION_KEY",
  "CLAUDE_COOKIE",
];

/** Environment for child processes: credentials the model never needs are removed. */
export function scrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_ENV_KEYS) delete env[key];
  return env;
}

function childEnv(): NodeJS.ProcessEnv {
  return scrubbedEnv();
}

export function runShellCommand(opts: {
  workspaceRoot: string;
  command: string;
  timeoutMs: number;
  /** Aborting kills the command tree and resolves with `aborted: true`. */
  signal?: AbortSignal;
  /** Called with each piece of stdout or stderr as it arrives. */
  onOutput?: (chunk: string) => void;
}): Promise<ShellRunResult> {
  if (opts.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      stdout: "",
      stderr: "",
      timedOut: false,
      aborted: true,
      truncated: false,
      durationMs: 0,
    });
  }
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(opts.command, {
      cwd: opts.workspaceRoot,
      shell: true,
      windowsHide: true,
      env: childEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChildren.add(child);

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      killTree(child);
      armFallback();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      activeChildren.delete(child);
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, stdout, stderr, timedOut, aborted, truncated, durationMs: Date.now() - startedAt });
    };

    const append = (chunk: Buffer, stream: "stdout" | "stderr") => {
      const text = chunk.toString("utf8");
      opts.onOutput?.(text);
      if (stream === "stdout") {
        if (stdout.length + text.length > MAX_STREAM_CHARS) truncated = true;
        stdout = (stdout + text).slice(0, MAX_STREAM_CHARS);
      } else {
        if (stderr.length + text.length > MAX_STREAM_CHARS) truncated = true;
        stderr = (stderr + text).slice(0, MAX_STREAM_CHARS);
      }
    };

    // If the tree refuses to die promptly, stop waiting for it.
    function armFallback(): void {
      const fallback = setTimeout(() => {
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          /* ignore */
        }
        finish(null);
      }, 3_000);
      fallback.unref();
    }

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
      armFallback();
    }, opts.timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => append(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => append(chunk, "stderr"));
    child.on("error", (err) => {
      stderr = `${stderr}${stderr ? "\n" : ""}${err.message}`;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

export function createShellNamespace(opts: {
  workspaceRoot: string;
  approve: (command: string) => Promise<boolean | string>;
  /** Output of a running command, as it arrives (for a live preview). */
  onOutput?: (chunk: string) => void;
  /** Signal for the current turn, so an interrupt stops a running command. */
  getSignal?: () => AbortSignal | undefined;
}): ToolNamespace {
  const tools: ToolSpec[] = [
    {
      name: "run",
      description:
        "Run a shell command in the workspace root (cmd.exe on Windows, /bin/sh elsewhere). Returns exitCode, stdout and stderr; a non-zero exit code is returned, not thrown. Default timeout 120000 ms (max 600000). Commands need the user's approval, so prefer one batched command over many small ones.",
      signature:
        "function run(args: { command: string; timeoutMs?: number }): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; truncated: boolean }>;",
      run: async (args: unknown) => {
        const tool = "shell.run";
        const o = asObject(args, tool);
        const command = getString(o, "command", tool);
        const timeoutMs = Math.min(
          getOptionalPositiveInt(o, "timeoutMs", tool) ?? DEFAULT_TIMEOUT_MS,
          MAX_TIMEOUT_MS,
        );

        const approved = await opts.approve(command);
        if (approved !== true) {
          const reason = typeof approved === "string" ? `\nThe user said: ${approved}` : "";
          throw new ToolError(
            `${tool}: the user did not approve this command, so it was not run: ${command}${reason}`,
          );
        }
        const signal = opts.getSignal?.();
        if (signal?.aborted) {
          throw new ToolError(`${tool}: interrupted before the command started: ${command}`);
        }

        const result = await runShellCommand({
          workspaceRoot: opts.workspaceRoot,
          command,
          timeoutMs,
          ...(signal ? { signal } : {}),
          ...(opts.onOutput ? { onOutput: opts.onOutput } : {}),
        });
        return {
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          timedOut: result.timedOut,
          aborted: result.aborted,
          truncated: result.truncated,
        };
      },
    },
  ];

  return { name: "shell", tools };
}
