# codemode

A small TypeScript CLI coding agent for Claude built on **Code Mode**: instead of handing the model a dozen tools, it gets exactly one — `exec(code)` — and writes short JavaScript programs that call typed host tools (`tools.fs.*`, `tools.shell.run`) in a sandbox. Only what a script passes to `text()` comes back into the model's context.

Inspired by [Why Agents Are Soon Only Going to Have 1 Tool](https://www.philschmid.de/code-mode) (Phil Schmid, Nov 2026).

codemode talks to **claude.ai's own web API** using your browser session (the `sessionKey` cookie), so it works with a **free claude.ai account** — no API key, no Console credit, no `@anthropic-ai/sdk`. It also gives the same CLI UX as an API-backed agent: an interactive chat REPL, one-shot prompts, piped stdin, streamed replies, shell approvals and a sandbox.

```
you › Fix the failing test in src/parse.test.ts

⏺ exec
  │ read src/parse.ts
  │ edit src/parse.ts +4 −2
  │ shell npm test · exit 0 · 1.6s
  └ ✓ 1.8s · tests pass: 12/12
Fixed the `--` handling in parseArgs; all 12 tests pass.
  claude-sonnet-5-5 · 3 req · 1 exec · 9.2s · usage limit 4%
```

(Answers stream to **stdout**; the banner, spinners, exec blocks, tool traces, previews and summaries go to **stderr**, so `codemode … > answer.txt` or piping the output keeps working. `-v` adds the script source and full `text()` output.)

> **Heads-up:** this drives claude.ai through its web endpoints, not an official API. That is not what those endpoints are meant for, and Anthropic's terms may not allow it — your claude.ai account could be rate-limited or banned. Use it with that in mind.

---

## Requirements

- Node.js 20 or newer (developed on Node 25)
- npm
- A free or paid [claude.ai](https://claude.ai) account

## Install and build

```powershell
cd D:\projects\claude-code
npm install
npm run build
npm link            # optional: puts `codemode` on your PATH
```

Without `npm link`, use `node dist/cli.js …` or `npm run dev -- …` (runs `src/cli.ts` through `tsx`).

## Signing in to claude.ai

codemode needs your claude.ai `sessionKey` cookie. Get it from your browser:

1. Open <https://claude.ai> and sign in.
2. Open DevTools (F12) → **Application** → **Storage** → **Cookies** → `https://claude.ai`.
3. Copy the value of the **`sessionKey`** cookie (it starts with `sk-ant-sid01-…`). It is `HttpOnly`, so `document.cookie` in the console will not show it — use the Application panel.

Then pick one:

- **Interactive prompt (easiest):** just run `codemode`. If no session is configured it prints these steps, asks you to paste the key, checks it against claude.ai, and offers to save it.
- **Environment variable:**
  ```powershell
  # PowerShell (current session)
  $env:CLAUDE_SESSION_KEY = "sk-ant-sid01-..."
  # bash / zsh
  export CLAUDE_SESSION_KEY=sk-ant-sid01-...
  ```
- **Saved config:** answer `y` at the login prompt, or write `{ "sessionKey": "sk-ant-sid01-..." }` to `~/.codemode/config.json` (`%USERPROFILE%\.codemode\config.json` on Windows). Set `CODEMODE_HOME` to keep it somewhere else. The file is written with mode `0600` where the OS supports it.
- **Cloudflare fallback:** if claude.ai challenges requests from your network, pass your browser's whole `Cookie` header (including `cf_clearance` and `__cf_bm`) via `CLAUDE_COOKIE`. When both `CLAUDE_COOKIE` and `CLAUDE_SESSION_KEY` are set, the cookies are merged and `CLAUDE_SESSION_KEY` wins for `sessionKey`.

Precedence: `CLAUDE_SESSION_KEY` / `CLAUDE_COOKIE` → saved config → interactive prompt.

claude.ai sometimes **rotates** the `sessionKey` on a response. codemode keeps the new cookie for the rest of the run and saves it to the config so the next run works. If the credential came from an environment variable, that variable still takes priority next time — update it (or unset it) when you see the rotation notice.

## Usage

```powershell
codemode                                  # interactive session in the current directory
codemode "Add input validation to src/parse.ts and run the tests"
git diff | codemode                       # piped stdin becomes the prompt
codemode -m claude-haiku-5-5 "Explain what src/agent.ts does"
codemode -y "Fix the lint errors"         # auto-approve shell commands
```

### Options

| Option | Default | Meaning |
| --- | --- | --- |
| `-m, --model <id>` | the first active Sonnet on your plan (e.g. `claude-sonnet-5-5`), or `$CODEMODE_MODEL` | claude.ai model id. Free plans can pick Sonnet/Haiku models; `claude.ai` rejects the rest |
| `--max-turns <n>` | `40` | Max model requests per user message (one request per `exec` round-trip) |
| `--timeout <ms>` | `180000` | Wall-clock limit for one `exec` script (including awaited tool calls). Time spent waiting at a shell approval prompt does not count |
| `-y, --yes` | off | Allow shell commands without asking. Non-interactive runs (prompt argument or piped stdin) **deny** shell commands unless this is set |
| `-i, --interactive` | off | Force the line-by-line session even when stdin is not a TTY (handy for scripts/tests) |
| `-v, --verbose` | off | Show the `exec` source code and the full output each exec sends back to the model |
| `-q, --quiet` | off | Hide the banner, exec blocks, tool traces, previews, logs and turn summaries; answers, warnings, errors and explicit command output stay |
| `--no-color` | auto | Disable ANSI colors (also respects `NO_COLOR` / `FORCE_COLOR`) |
| `--version`, `--help` | | Standard info flags (no credentials needed) |

Hidden/test/proxy settings: `CLAUDE_BASE_URL` points the client at another origin (the tests use it for a fake claude.ai); `CODEMODE_HOME` moves the config directory.

### Interactive session

- **Commands:** `/help` · `/new` (or `/clear`) starts a fresh claude.ai conversation, clears `store()` and carries over a short summary of the previous conversation so Claude keeps the thread · `/continue` hands back unsent `exec` results (or asks Claude to keep going) · `/model [id]` lists the models on your plan or switches to another one · `/diff` shows `git diff --stat` / `git status --short` and how to undo edits · `/usage` shows the claude.ai usage snapshot from the last reply · `/logout` deletes the saved session from this machine (the current session keeps working) · `/exit` (or Ctrl+D) quits. An unknown `/command` prints an error and the session continues.
- **Editing:** input history (Up/Down) is saved to `~/.codemode/history`; paste several lines and they are sent as one message; end a line with `\` to continue on the next line.
- **Interrupting:** `Esc` or `Ctrl+C` interrupts the current turn **and** a running `exec` script (shell commands started by it are killed). At the prompt, `Ctrl+C` first clears a typed line, then exits on the second press.
- **Shell approval:** commands pause with the command and `cwd` shown: `y`es (once) · `n`o · `a`lways allow `"<first word> …"` for the rest of the session (e.g. `npm …`) · `s`ession (every command) · `q`uit. Anything else re-prompts instead of denying by accident. One-letter answers are not added to history. While a prompt waits the status spinner is hidden (so it cannot overwrite the question) and the exec timeout is paused; if several commands ask at once the prompts are shown one at a time. When a script times out, is interrupted or ends while an approval is still pending, that prompt is cancelled and the session carries on.
- **Login retries:** a missing, malformed or rejected `sessionKey` re-prompts (up to 3 attempts) instead of ending the program; pasted keys are hidden on screen and kept out of history. If a session expires mid-conversation (HTTP 401), codemode asks you to sign in again and retries the message in the same thread.
- **Never lose `exec` output:** if a turn stops before the model accepts the results (`--max-turns`, `Esc`/`Ctrl+C`, a network error), the results are kept (interrupted scripts are reported as interrupted/not run) and delivered with your next message or `/continue`.
- **Live feedback:** status spinners show the current phase (`Connecting to claude.ai` → `Claude is thinking` → `Claude is writing` → `Running exec`) with an elapsed timer and a hint after a few seconds. Transient failures retry up to 3 times: HTTP 429 with a `Retry-After` header shows a countdown, and 5xx / network / stream errors back off automatically. Each tool call leaves a one-line trace (`read src/a.ts`, `edit src/a.ts +4 −2`, `write out.txt (new, 12 lines)`, `grep /todo/i in src`, `shell npm test · exit 0 · 1.6s`), and each exec ends with a one-line preview of what it returns to the model.
- The banner shows the model, the signed-in email, the plan (`free`, `pro`, …), the organization and the workspace. After every turn a one-line summary shows the model, requests, exec count, duration and — when claude.ai reported it — the usage-limit percentage.

## How it works (Code Mode over claude.ai chat)

claude.ai has no custom-tool API, so codemode uses the chat itself as the tool channel:

```
first user message of a new conversation:
  <codemode_instructions>  …system prompt + tool declarations + protocol…  </codemode_instructions>
  <user_message> your actual request </user_message>
        │
        ▼
   POST /api/organizations/{org}/chat_conversations/{conv}/completion   (SSE stream)
        │
        ├─ prose outside `exec` fences ──────────────▶ streamed to your terminal
        └─ ```exec … ``` blocks ──▶ node:vm sandbox ──▶ tools.fs.* / tools.shell.run
                                              │
   next message: <exec_result status="ok|error"> text() output </exec_result>
        │
        ▼
   repeat until a reply contains no `exec` block (final answer) or --max-turns
```

1. **Instruction injection.** The first message of every new conversation starts with a `<codemode_instructions>` block. It tells Claude it has one tool, `exec`, which is triggered by replying with a fenced code block whose info string is exactly `exec`; that the block is hidden from the user; that only `text()`/return values come back; and it embeds compact TypeScript declarations for every host tool (`declare namespace tools { … }`). Later messages in the same conversation are plain text or `<exec_result>` blocks. `/new` starts a new conversation, so the instructions are injected again. The completion request also sends a `personalized_styles` prompt (the Normal style) telling the model to treat the declarations as an external tool interface, and `tools: []` so claude.ai's own web search/artifacts stay off.
2. **Streaming parser.** `ExecStreamFilter` splits the streamed reply live: prose is printed as it arrives, `exec` blocks are hidden from you and collected. Ordinary code fences (` ```js `, ` ```ts `, bare ` ``` `) pass through as prose, and an `exec` fence inside another fence is not executed. A block that is never closed still counts as an `exec` block unless the reply was cut off by the model's output limit (then it is skipped with a warning).
3. **Execution.** Each block runs in order in the same `node:vm` sandbox with top-level `await` and `return`:
   - `await tools.<namespace>.<fn>(args)` calls a real host tool. Failures (missing file, ambiguous edit, denied shell command) throw in the script so it can catch and recover.
   - `text(...parts)` sends output to the model. Multiple calls are joined with newlines; non-strings are JSON-formatted. Only `text()` output (or a non-`null` return value) is returned — everything else stays in memory, which is the whole point: the model filters data in code instead of spending context tokens reading it.
   - `store(key, value)` / `load(key)` keep values across `exec` calls for the session (`/new` clears them).
   - `console.log(...)` is shown to *you* (indented `·`), not sent to the model, unless the script produces no output at all.
   - Standard JS built-ins (`JSON`, `Math`, `Date`, `URL`, `TextEncoder`, timers, `structuredClone`) are available. There is no `require`, `import`, `process`, `fetch`, or filesystem access in the sandbox, and `eval` / `new Function` / WebAssembly are disabled.
4. **Results back to the model.** All blocks of one reply are combined into one message with one `<exec_result status="ok|error">…</exec_result>` block per script, and sent as the next prompt. Each prompt is threaded onto the previous assistant message by its `parent_message_uuid` (taken from the reply's `message_start` event, or looked up from the conversation if the stream did not include it), so claude.ai keeps the whole thread and the model remembers earlier turns, the injected instructions and your requests without codemode resending them. The loop stops when a reply has no `exec` block, or at `--max-turns`, a refusal, or a truncated reply.

### Host tools

| Tool | What it does |
| --- | --- |
| `tools.fs.readFile({ path, offset?, limit? })` | Read UTF-8 text with 1-based line info (`limit` default 400, max 4000, 100k chars). Reading to the end of a file preserves its trailing newline. |
| `tools.fs.writeFile({ path, content })` | Create/overwrite a file; parent directories are created. |
| `tools.fs.editFile({ path, oldString, newString, replaceAll? })` | Exact-text replacement. Fails loudly when `oldString` is missing or matches more than once, so the model must read first. |
| `tools.fs.listDir({ path? })` | Directory listing, directories first (max 500 entries). |
| `tools.fs.glob({ pattern, ignore?, limit? })` | Glob search relative to the workspace; ignores `node_modules` and `.git` by default. |
| `tools.fs.grep({ pattern, include?, path?, maxResults?, ignoreCase? })` | JavaScript-regex content search returning file, line number and trimmed line. Skips binary files and files over 1 MB. |
| `tools.shell.run({ command, timeoutMs? })` | Run a shell command (`cmd.exe` on Windows, `/bin/sh` elsewhere) in the workspace root. Requires your approval unless `--yes`/`always`. Non-zero exits are returned as data, not errors. Default timeout 120 s, max 10 min. |

All file paths are resolved against the workspace root and rejected if they lexically escape it. Shell children run with `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_SESSION_KEY` and `CLAUDE_COOKIE` removed from their environment.

### Example `exec` block the model writes

````markdown
```exec
const { matches } = await tools.fs.grep({ pattern: "TODO", include: "src/**/*.ts" });
const byFile = new Map();
for (const m of matches) byFile.set(m.file, (byFile.get(m.file) ?? 0) + 1);
const summary = [...byFile].map(([file, n]) => `${n}\t${file}`).join("\n");
text(`${matches.length} TODOs in ${byFile.size} files:\n${summary}`);
```
````

### The claude.ai web API client

`src/claude-web.ts` mimics the claude.ai web app with plain `fetch`:

- **Cookie jar:** starts from `sessionKey=…` (plus any cookies in `CLAUDE_COOKIE`), merges every `Set-Cookie` claude.ai sends back (Cloudflare's `__cf_bm`/`cf_clearance`, rotated `sessionKey`), reports changes so they can be saved, and sends the jar on each request.
- **Headers:** browser `User-Agent`, `Origin`/`Referer` for `https://claude.ai/new` or `/chat/<id>`, `anthropic-client-platform: web_claude_ai`, `anthropic-client-version`, `anthropic-client-sha`, and a stable per-session `anthropic-anonymous-id` / `anthropic-device-id`. It first visits `GET /new` like a browser to pick up edge cookies.
- **Endpoints:** `GET /api/account` (email, organization, plan, available models; falls back to `GET /api/organizations`), `POST /api/organizations/{org}/chat_conversations` (new chat), `POST /api/organizations/{org}/chat_conversations/{conv}/completion` (SSE stream; `parent_message_uuid` is the previous assistant message's uuid, or the root uuid on the first message), `GET …/chat_conversations/{conv}` (used only to recover a missing assistant message uuid), `DELETE …/chat_conversations/{conv}` (exposed, unused by the CLI).
- **Stream events:** `message_start` (model and the assistant message `uuid`), `content_block_delta` → `text_delta` (prose; `thinking_delta` is ignored, and consecutive text blocks are separated by a blank line so server-side steps don't glue paragraphs together), `message_delta` (stop reason), `message_limit` (5-hour / 7-day usage windows and reset time), `message_stop`, and `error`.
- **Errors:** `auth` (401/403), `rate_limit` (429 or a stream error), `model_unavailable`, `cloudflare` (403 with `cf-mitigated: challenge` or an HTML page), `protocol`, `network`, `stream`, `aborted` — each mapped to a readable message with what to do next.

## Project layout

```
src/
  cli.ts          entrypoint: Commander flags, login/re-login flow, REPL loop, slash commands, retries, wiring, Ctrl+C handling
  claude-web.ts   claude.ai web API client: cookie jar, account, conversations, SSE completion, errors
  config.ts       credential resolution (env / ~/.codemode/config.json), rotated-key saving, REPL history file
  agent.ts        Code Mode turn loop: prompt → stream → exec blocks → <exec_result> → repeat, pending-result carry-over
  toolparse.ts    ExecStreamFilter: splits streamed replies into live prose and exec blocks
  prompt.ts       injected bridge instructions, first-message wrapper, <exec_result> formatting, pending results, /new carry-over
  sandbox.ts      node:vm sandbox: tools bridge, text/store/load, timers, timeout, abort, errors
  input.ts        LineReader: readline TTY backend (masking, history, paste bursts, Esc/Ctrl+C) + queueing backend for piped input
  approval.ts     shell approval gate (y/n/a/s/q, re-prompting, abort-aware, non-interactive deny)
  trace.ts        one-line tool-call traces (read / edit +A −R / write / list / glob / grep / shell)
  ui.ts           terminal rendering: banner, login help, spinner, streamed text, exec previews, traces, usage, summary
  format.ts       token/duration formatting
  tools/
    types.ts      ToolSpec/ToolNamespace/RuntimeTools + ToolError
    validate.ts   runtime argument checks (the model writes JS, TS types aren't enforced)
    fs.ts         fs namespace implementation
    shell.ts      shell namespace, process-tree kill on timeout/cancel, env scrubbing
    index.ts      registry → declaration rendering + runtime tools object
test/
  fs-tools / shell-tool / sandbox / toolparse / agent / claude-web / config / format-prompt / input /
  approval / trace / ui   unit tests
  fake-claude.ts      local stand-in for claude.ai's web API (account, conversations, SSE completion, rotation, revocation, errors)
  cli-e2e.test.ts     spawns the built CLI against the fake claude.ai server
```

## Tests

```powershell
npm test          # builds, then runs all tests (no credentials or network needed)
npm run test:unit # tests only, without rebuilding
```

197 tests cover the file tools (including path-escape attempts), shell tool (timeouts, aborting commands, approval, env scrubbing), sandbox (`text`/return/log fallbacks, `store`/`load`, error reporting, sync and async timeouts, pausing the timeout while a tool waits and resuming the remaining budget, timeout-vs-abort classification, abort and pre-aborted signals, no tools/logs after close, tool-end event details, global hiding and `eval` blocking), the streaming `exec`-fence parser (split chunks, nested/non-exec fences, unclosed blocks, CRLF, closing fence at end of reply), the turn loop (instruction injection, multi-block results, errors, max-turns, refusal/truncation, abort, pending-result delivery and reporting, signal plumbing), the claude.ai client (cookies, headers, payload shape, SSE parsing, multi-block prose, `message_limit`, conversation threading via `parent_message_uuid` and its lookup fallback, session rotation, `Retry-After`, `onMessageStart`, auth/Cloudflare/rate-limit/protocol/stream/network/abort failures), credential resolution, config saving and the history file, the terminal `LineReader` (masking, history, paste bursts, Esc/Ctrl+C, `remember:false`), shell approval prompts (re-prompting, prefix/session allowlists, abort cancellation, serialized concurrent prompts, timeout pause hooks, spinner suspension, TTY prompt cancellation), tool traces, UI rendering (stream split, previews, quiet mode, spinner phases and suspension), and full CLI runs against the fake claude.ai server — one-shot and interactive sessions, history threading across turns, shell denial/approval answered from stdin, approval waits not counting against `--timeout`, stale approvals cancelled when a script ends, `/usage`, `/new` with carry-over, `/model`, `/diff` (git and non-git), `/logout`, unknown commands, `--quiet`, `--max-turns` pending results and `/continue`, backslash line continuation, interactive sign-in retries, mid-session re-login, 429/5xx retry behavior, session-key rotation persistence, 401 and 429 handling and `--help`.

## Security notes

- **`node:vm` is not a security boundary.** It hides Node globals and blocks `eval`/WASM so the model's scripts only see the curated API, but a determined escape is possible. Treat model-generated code like code you'd approve at a shell prompt. For untrusted code, swap `src/sandbox.ts` for `isolated-vm` or QuickJS.
- **File edits and writes happen without a per-action prompt** (shell commands are the gated action). Run codemode in a git repository so changes are reviewable, and avoid `--yes` on directories you don't trust.
- **The prompt is not a hard boundary either.** A model reply can ask for a shell command; you still get the approval prompt (unless `--yes`).
- Path containment is lexical: symlinks inside the workspace that point outside it are not resolved. Avoid running in trees with untrusted symlinks.
- **Your `sessionKey` is a full claude.ai login credential.** It is read from env/config, sent only to `https://claude.ai` (or `CLAUDE_BASE_URL`), and never printed. The saved config file holds it in plain text — protect it like a password. Shell commands run by the model don't inherit the env vars, but they can read `~/.codemode/config.json` if they know where it is; use `CODEMODE_HOME` or the env var if that matters to you.
- **Conversations are visible in your claude.ai history.** Files read via `tools.fs` are not sent to claude.ai unless the model puts excerpts in `text()` or prose. Old conversations from `/new` stay in your claude.ai chat list (delete them there if you care).

## Limitations and troubleshooting

- **Live claude.ai is not tested by this repo's suite** (no session in CI); the HTTP shapes come from public reverse-engineering projects as of late 2026 and are exercised against `test/fake-claude.ts`. If claude.ai changes its web app, the first things to check are the client headers in `src/claude-web.ts` (`CLIENT_VERSION`, `CLIENT_SHA` — copy them from a request in your browser's Network tab) and the payload/SSE event names.
- **Cloudflare:** if you get the "blocked the request" message, wait a moment, use the same network as your browser, or pass your browser's whole Cookie header in `CLAUDE_COOKIE`. Plain Node `fetch` has a non-browser TLS fingerprint; if claude.ai challenges you consistently, a TLS-impersonating proxy is the usual workaround.
- **Free-tier usage limits:** claude.ai limits free accounts to a rolling 5-hour window (and a 7-day cap). When the limit is hit you get HTTP 429 or a `message_limit` event; codemode warns as you approach 90% and shows the snapshot in `/usage` and the per-turn summary. A 429 that carries a `Retry-After` header is waited out and retried (up to 3 attempts); a plain 429 usually means the window is exhausted, so codemode stops and tells you to wait for the reset time shown. The official app and other devices share the same limit.
- **Model choice:** free plans only get Sonnet and Haiku. codemode picks the first active Sonnet from your account's model list; `-m claude-opus-5-5` on a free plan fails with the list of models your plan does have. In an interactive session `/model` lists the available ids and `/model <id>` switches without leaving the conversation.
- **Conversation history lives on claude.ai.** There is no local transcript and no `--resume`; long conversations eventually hit the model's context window, so use `/new` for a fresh start (it carries over a short summary of the last exchanges) and re-state what matters.
- **The model may slip on the protocol:** it might wrap code in ` ```js ` instead of ` ```exec `, forget a closing fence, or emit prose inside a block. The first is treated as normal prose (nothing runs — ask it to use an `exec` block), the second is tolerated unless the reply was truncated.
- **Only text output:** the `image()`/`audio()` helpers from the article aren't implemented, and there is no context compaction.
- **Possible extensions:** more namespaces (web fetch, git helpers), optional cleanup of finished conversations via the DELETE endpoint, extended thinking toggle, session persistence, a hardened sandbox backend.
