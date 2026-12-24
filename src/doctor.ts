import {
  ClaudeWebClient,
  describeWebError,
  pickDefaultModel,
  sessionKeyOf,
  type CompletionResult,
  type WebAccount,
} from "./claude-web.js";
import {
  getConfigPaths,
  loadConfig,
  loadOrCreateInstallIdentity,
  resolveCookie,
  saveAccountIfCurrent,
} from "./config.js";
import { DEFAULT_MODEL } from "./prompt.js";

const identity = (s: string): string => s;
const paint = { green: identity, yellow: identity, red: identity, dim: identity, bold: identity };

export type CheckStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
  ms?: number;
}

/** Event types the client understands. Anything else in a stream suggests claude.ai changed. */
export const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set([
  "message_start",
  "content_block_start",
  "content_block_delta",
  "content_block_stop",
  "message_delta",
  "message_limit",
  "message_stop",
  "ping",
  "error",
  "completion",
]);

const PING_PROMPT = "This is a connectivity check from raptor. Reply with exactly one word: pong";

export function eventType(eventName: string, data: string): string {
  try {
    const json: unknown = JSON.parse(data);
    if (json !== null && typeof json === "object") {
      const type = (json as Record<string, unknown>)["type"];
      if (typeof type === "string" && type.length > 0) return type;
    }
  } catch {
    /* not JSON */
  }
  return eventName.length > 0 ? eventName : "(unnamed)";
}

export interface DoctorOptions {
  /** Where the credential came from, or null when none was found. */
  credentialSource: string | null;
  client: ClaudeWebClient | null;
  /** Also send one short message and inspect the reply stream. */
  ping: boolean;
  nodeVersion?: string;
  signal?: AbortSignal;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function runDoctor(opts: DoctorOptions): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const add = (name: string, status: CheckStatus, detail: string, ms?: number): void => {
    checks.push(ms === undefined ? { name, status, detail } : { name, status, detail, ms });
  };

  const nodeVersion = opts.nodeVersion ?? process.versions.node;
  const major = Number(nodeVersion.split(".")[0]);
  if (Number.isFinite(major) && major >= 20) add("node", "ok", "Node " + nodeVersion);
  else add("node", "fail", "Node " + nodeVersion + " is too old; raptor needs Node 20 or newer");

  const client = opts.client;
  if (opts.credentialSource === null || client === null) {
    add("credentials", "fail", 'no sessionKey found. Set CLAUDE_SESSION_KEY, or run "raptor" once to sign in');
    for (const name of ["account", "models", "stream"]) add(name, "skip", "needs credentials");
    return checks;
  }
  add("credentials", "ok", "found (" + opts.credentialSource + ")");

  await client.warmUp();
  let account: WebAccount;
  const accountStart = Date.now();
  try {
    account = await client.getAccount(opts.signal);
  } catch (err) {
    add("account", "fail", describeWebError(err), Date.now() - accountStart);
    for (const name of ["models", "stream"]) add(name, "skip", "needs a working account");
    return checks;
  }
  const who = account.email.length > 0 ? account.email : "(no email reported)";
  const plan = account.plan.length > 0 ? account.plan : "unknown plan";
  add("account", "ok", who + " - " + plan + " - " + (account.orgName ?? account.orgId), Date.now() - accountStart);

  const picked = pickDefaultModel(account.models);
  const model = picked ?? DEFAULT_MODEL;
  if (picked === undefined) {
    add("models", "warn", "the account lists no usable Sonnet model; raptor will fall back to " + DEFAULT_MODEL);
  } else {
    add("models", "ok", "default model " + picked + " (" + account.models.length + " listed for this plan)");
  }

  if (!opts.ping) {
    add(
      "stream",
      "skip",
      'not tested. Run "raptor doctor --ping" to send one short message (it uses a little of your usage limit and the test chat is deleted afterwards)',
    );
    return checks;
  }

  const chat = { id: null as string | null };
  try {
    chat.id = await client.createConversation(account.orgId, model, opts.signal);
    const types = new Set<string>();
    const unknown = new Set<string>();
    let events = 0;
    const started = Date.now();
    const result: CompletionResult = await client.streamCompletion({
      orgId: account.orgId,
      conversationId: chat.id,
      prompt: PING_PROMPT,
      model,
      ...(opts.signal ? { signal: opts.signal } : {}),
      onRawEvent: (eventName, data) => {
        events++;
        const type = eventType(eventName, data);
        types.add(type);
        if (!KNOWN_EVENT_TYPES.has(type)) unknown.add(type);
      },
    });
    const ms = Date.now() - started;
    const reply = result.text.trim();

    if (reply.length === 0) {
      add("stream", "fail", "the stream finished without any text (" + events + " events: " + [...types].join(", ") + ")", ms);
    } else {
      add("stream", "ok", events + " events (" + [...types].join(", ") + ")", ms);
      if (/pong/i.test(reply)) add("reply", "ok", "got " + JSON.stringify(reply.slice(0, 40)));
      else add("reply", "warn", 'expected "pong" but got ' + JSON.stringify(reply.slice(0, 60)));
    }
    if (result.messageUuid !== null && result.messageUuid.length > 0) {
      add("threading", "ok", "the stream reports the assistant message id");
    } else {
      add("threading", "warn", "no message id in the stream; raptor will have to look it up after every reply");
    }
    if (result.stopReason === "end_turn") add("stop reason", "ok", "end_turn");
    else add("stop reason", "warn", "got " + JSON.stringify(result.stopReason) + " instead of end_turn");
    if (result.usage !== null) {
      const pct = typeof result.usage.percent === "number" ? result.usage.percent + "% of the session limit used" : "reported";
      add("usage", "ok", pct);
    } else {
      add("usage", "warn", "no usage event in the stream; the usage display will be blank");
    }
    if (unknown.size > 0) {
      add(
        "event types",
        "warn",
        "unrecognised events: " + [...unknown].join(", ") + '. claude.ai may have changed; run with --record and compare the stream',
      );
    } else if (reply.length > 0) {
      add("event types", "ok", "all events are ones raptor understands");
    }
  } catch (err) {
    add("stream", "fail", describeWebError(err));
  } finally {
    if (chat.id !== null) {
      try {
        await client.deleteConversation(account.orgId, chat.id, opts.signal);
        add("cleanup", "ok", "deleted the test chat");
      } catch (err) {
        add("cleanup", "warn", "could not delete the test chat (" + messageOf(err) + "); remove it from your claude.ai chat list");
      }
    }
  }
  return checks;
}

export function doctorExitCode(checks: DoctorCheck[]): number {
  return checks.some((c) => c.status === "fail") ? 1 : 0;
}

export function formatDoctor(checks: DoctorCheck[]): string {
  const icon: Record<CheckStatus, string> = {
    ok: paint.green("\u2713"),
    warn: paint.yellow("!"),
    fail: paint.red("\u2717"),
    skip: paint.dim("-"),
  };
  const width = Math.max(...checks.map((c) => c.name.length));
  const lines = checks.map(
    (c) => "  " + icon[c.status] + " " + c.name.padEnd(width) + "  " + c.detail + (c.ms !== undefined ? paint.dim(" (" + c.ms + " ms)") : ""),
  );
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  const summary =
    fails > 0
      ? paint.red(fails + " problem" + (fails === 1 ? "" : "s") + " found.")
      : warns > 0
        ? paint.yellow("Works, with " + warns + " warning" + (warns === 1 ? "" : "s") + ".")
        : paint.green("All checks passed.");
  return [paint.bold("raptor doctor"), "", ...lines, "", summary].join("\n") + "\n";
}

/** Entry point for the "raptor doctor" subcommand. Returns the process exit code. */
export async function runDoctorCommand(ping: boolean, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const paths = getConfigPaths(env);
  const stored = await loadConfig(paths);
  const cred = resolveCookie(env, stored);
  const baseUrl = env.CLAUDE_BASE_URL?.trim() || undefined;
  const installIdentity = await loadOrCreateInstallIdentity(paths);

  const rotation = { header: null as string | null, lastKey: cred?.sessionKey ?? "" };
  const client =
    cred === null
      ? null
      : new ClaudeWebClient({
          cookie: cred.cookie,
          ...(baseUrl ? { baseUrl } : {}),
          ...installIdentity,
          env,
          onCookieChange: (header) => {
            const key = sessionKeyOf(header);
            if (key.length > 0 && key !== rotation.lastKey) {
              rotation.lastKey = key;
              rotation.header = header;
            }
          },
        });

  let checks: DoctorCheck[];
  try {
    checks = await runDoctor({
      credentialSource: cred?.source ?? null,
      client,
      ping,
      signal: AbortSignal.timeout(60_000),
    });
  } catch (err) {
    checks = [{ name: "doctor", status: "fail", detail: describeWebError(err) }];
  }

  if (rotation.header !== null && cred !== null) {
    if (cred.source === "config" && stored?.activeAccount !== undefined) {
      try {
        const result = await saveAccountIfCurrent(paths, stored.activeAccount, rotation.header, cred.sessionKey);
        if (result.conflict) {
          checks.push({
            name: "session key",
            status: "warn",
            detail: "claude.ai rotated it, but another session saved a newer sessionKey; kept the newer one",
          });
        } else {
          checks.push({
            name: "session key",
            status: "ok",
            detail: result.saved
              ? "claude.ai rotated it; saved the new one to " + paths.file
              : "claude.ai rotated it; the new one is already saved",
          });
        }
      } catch (err) {
        checks.push({ name: "session key", status: "warn", detail: "claude.ai rotated it but saving failed (" + messageOf(err) + ")" });
      }
    } else {
      checks.push({
        name: "session key",
        status: "warn",
        detail: "claude.ai rotated it. " + cred.source + " takes priority next run, so update it or unset it to use a fresh key",
      });
    }
  }

  process.stdout.write(formatDoctor(checks));
  return doctorExitCode(checks);
}
