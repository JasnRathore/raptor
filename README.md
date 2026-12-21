# codemode

A small TypeScript CLI coding agent for Claude built on **Code Mode**: instead of handing the model a dozen tools, it gets exactly one — `exec(code)` — and writes short JavaScript programs that call typed host tools (`tools.fs.*`, `tools.shell.run`, `tools.git.*`, `tools.diagnostics.run`, `tools.web.fetch`, `tools.ask.user`, `tools.agent.run`) in a sandbox. Only what a script passes to `text()` comes back into the model's context.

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
| `--timeout <ms>` | `180000` | Wall-clock limit for one `exec` script (including awaited tool calls). Time spent waiting at an approval prompt does not count |
| `-y, --yes` | off | Shorthand for `--mode auto` (allow shell commands and file edits without asking). Non-interactive runs (prompt argument or piped stdin) **deny** shell commands and ask-mode edits unless this or `--mode auto` is set |
| `--mode <name>` | `edit` | Permission mode: `plan` (read-only) · `ask` (approve every edit and shell command) · `edit` (edits apply, shell asks) · `auto` (no prompts; what `-y` sets). An explicit `--mode` wins over `-y` |
| `--thinking` | off | Experimental: asks claude.ai for extended thinking (`paprika_mode: "extended"`; unverified — see `/thinking`) |
| `--effort <level>` | `medium` | `low` · `medium` · `high` — guidance text sent to Claude (the web API has no real effort setting) |
| `--compact-at <percent>` | `70` | Auto-compact the conversation when the estimated context is this full (`0` turns it off, max `95`) |
| `--lazy-tools` | off | Send a compact tool index (~465 chars: namespaces, tool names, and `tools.describe`) instead of the full declarations (~8,100 chars) in the first message; Claude fetches a namespace's or tool's declarations on demand with `tools.describe("git")` / `tools.describe("git.status")`. Sub-agents inherit the setting |
| `--delete-conversations` | off | Delete each claude.ai conversation this run creates once it no longer needs it: sub-agent chats when they finish, replaced chats on `/new` or `/compact`, unused chats from a failed first request, and the active chat on exit. Conversations resumed from an earlier session are never deleted; local session transcripts are kept |
| `--stop-at-exec` | off | Stop reading each reply stream as soon as its first non-empty `exec` block closes, cancel the connection, and run that block right away. Any prose or further blocks after that closing fence in the same reply are skipped (a sub-agent inherits the setting). Off by default: the whole reply is read and every `exec` block it contains runs |
| `-c, --continue` | off | Resume the most recent saved session in this workspace |
| `-r, --resume <id>` | off | Resume a saved session by id, unique id prefix, or the number shown by `/sessions` |
| `--no-session` | off | Do not write a local transcript for this run |
| `--record <dir>` | off | Save each reply's raw SSE stream to `<dir>` (session keys redacted, ids replaced by stable placeholders) for tests and debugging |
| `-i, --interactive` | off | Force the line-by-line session even when stdin is not a TTY (handy for scripts/tests) |
| `-v, --verbose` | off | Show the `exec` source code and the full output each exec sends back to the model |
| `-q, --quiet` | off | Hide the banner, exec blocks, tool traces, previews, logs and turn summaries; answers, warnings, errors and explicit command output stay |
| `--no-color` | auto | Disable ANSI colors (also respects `NO_COLOR` / `FORCE_COLOR`) |
| `--version`, `--help` | | Standard info flags (no credentials needed) |

Subcommand: `codemode doctor [--ping]` checks the Node version, credentials, account lookup (email, plan, organization), and available models without sending a message. `--ping` also creates a throwaway chat, sends one short message, checks the stream (reply text, `end_turn`, message uuid, usage event, unknown event types) and deletes the chat. It exits 1 on failures (warnings alone do not fail). A rotated `sessionKey` is saved only when it came from the config file; an env-var key produces a warning instead.

Hidden/test/proxy settings: `CLAUDE_BASE_URL` points the client at another origin (the tests use it for a fake claude.ai); `CODEMODE_HOME` moves the config, sessions and history directory.

### Interactive session

- **Commands:** `/help` · `/new` (or `/clear`) starts a fresh claude.ai conversation, clears `store()` and carries over a short summary of the previous conversation so Claude keeps the thread · `/continue` hands back unsent `exec` results (or asks Claude to keep going) · `/sessions` lists earlier sessions in this workspace and `/resume <n|id>` continues one (reattaches to its claude.ai conversation, or starts a fresh one seeded with a summary if claude.ai no longer has it) · `/models [n|id|name]` lists your plan's models (number, id, name, context size) and switches by number, id, name or unique partial match; `/model` still works · `/mode [name]` shows or switches the permission mode (`plan` · `ask` · `edit` · `auto`) · `/thinking [on|off]` toggles experimental extended thinking · `/effort [low|medium|high]` sets the effort hint · `/reload` re-reads `AGENTS.md`/`CLAUDE.md` and custom commands and sends new instructions once if they changed · `/commands` lists custom slash commands from `.codemode/commands` and `~/.codemode/commands` · `/compact` summarises and restarts in a fresh conversation · `/context` shows the estimated context size and auto-compact trigger · `/rules [reload]` shows (or re-reads) the allow/ask/deny permission rules · `/undo` restores the workspace to the state before the last change and `/redo` re-applies an undone change (interactive sessions only) · `/diff` shows `git diff --stat` / `git status --short` and how to undo edits · `/usage` shows the claude.ai usage snapshot from the last reply · `/logout` deletes the saved session from this machine (the current session keeps working) · `/exit` (or Ctrl+D) quits. An unknown `/command` prints an error and the session continues.
- **Permission modes:**
  - `plan` — read-only: `fs.writeFile`, `fs.editFile` and `shell.run` fail with an explanatory error before they run, and the model is told so.
  - `ask` — every file write/edit shows a preview (`- old` / `+ new` lines, or line/byte counts for a new file) and asks `y`/`n`/`a` (all changes this session)/`q`; shell commands still use the shell prompt.
  - `edit` (default) — edits apply directly, shell commands ask.
  - `auto` — nothing is asked (`-y` means this).
  - Modes are enforced in the tool layer on every call, so `/mode` takes effect immediately even mid-script. The mode is described in a new conversation's instructions; changing it mid-conversation queues a one-line notice for the next message. Sessions remember what the current conversation was last told, so a resume only notifies on an actual change.
- **Permission rules** (`~/.codemode/permissions.json` globally, `.codemode/permissions.json` per project):
  ```json
  { "deny": ["write(.env*)", "shell(rm *)"], "ask": ["write(package.json)"], "allow": ["shell(npm test*)"] }
  ```
  Rules are `read(pattern)`, `write(pattern)` or `shell(pattern)`; `read` can only deny. Patterns are globs (`*` within a path segment, `**` across directories; shell `*` matches anything). A pattern without a slash matches any path segment; one with a slash matches from the workspace root or as a directory prefix. Order: deny beats ask beats allow, and **a deny applies in every mode, even `auto` and `-y`**. Ask rules prompt in every mode (including `auto`; in `ask` mode the preview is shown, and the prompt does not offer "all changes"); allow rules skip the ask/edit prompt but never beat deny, ask or plan mode. Project files can only contain `deny` and `ask` rules — `allow` rules are read from the global file only, and shell `allow` rules never match commands containing chaining/piping/redirection/substitution (`; & | < > ( ) \` $ ( ) newline, ^, %`). Denied files are also hidden from `glob`/`grep`/`listDir` and `git.status` (with a `hiddenByRules` count); read rules also block a denied `path` argument passed to `git.diff`/`git.log` (diff output itself is not path-filtered when no path is given), and `diagnostics.run` drops denied config/lockfile/instructions entries and withholds `package.json` metadata when reading it is denied. The model must always ask before editing the project rules file itself. Rules cover file tools and the text of shell commands — guardrails, not a sandbox. `/rules` lists them; `/rules reload` re-reads both files.
- **Custom slash commands:** markdown files in `.codemode/commands/<name>.md` (project) or `~/.codemode/commands/<name>.md` (global) become `/name` commands. The filename (letters, digits, `-`, `_`, starting with a letter) is the name; a project command overrides a global one; files that would shadow a built-in command are ignored with a warning. Optional frontmatter sets `description` and `argument-hint` (the first prose line is used as the description when none is given). The body is the prompt template: `$ARGUMENTS` is replaced with everything typed after the command, `$1`..`$9` with quoted-token arguments (a positional placeholder with no matching argument stays as typed, so `$5` is not eaten), and if neither placeholder matched, non-empty arguments are appended at the end. The expanded text goes through `@file` mention expansion and is sent as a normal user message, so the model sees it as your request (command files are trusted like anything else you type; project command files may be run when you type their command). `/reload` reloads them; one-shot runs expand a leading `/name args` if it matches a custom command. Symlinked files in the project commands directory are ignored.
- **`@file` mentions:** `@path/to/file` (or `@"path with spaces"`) at the start of a message or after whitespace is replaced with an `<attached_file path="…">…</attached_file>` block containing the file's text (CRLF normalised to LF, inner tags escaped). Missing files are left as typed silently; directories, binary files, files over 1 MB, paths outside the workspace and symlinks/junctions escaping the workspace are left as typed with a warning. Files are truncated at 2,000 lines or 100,000 characters, and mentions stop attaching after 200,000 characters total per message. Mentions work in interactive and one-shot messages and inside expanded custom commands. Attached contents become part of the message stored in the session transcript.
- **Workspace snapshots (`/undo`, `/redo`):** in interactive sessions codemode records the workspace before and after every message, whether codemode or you changed it. Files are stored content-addressed under `~/.codemode/snapshots/<workspace-key>/` (change detection uses size + mtime + sha256; identical states are not duplicated), skipping `.git`, `node_modules`, symlinks and files over 8 MB. `/undo` restores the previous snapshot (restoring changed/deleted files, removing files added since, and pruning directories left empty) and `/redo` steps forward again. If you edited files manually since the last snapshot, `/undo` first records that state as its own snapshot, so `/redo` brings it back. Any new change after an undo clears the redo history; the newest 50 snapshots are kept. Nothing is captured for one-shot runs.
- **Thinking and effort:** `/thinking on|off` sends `paprika_mode: "extended"` with each request — an unverified field name from reverse-engineering, so claude.ai may honour, ignore or reject it; the command says so when you enable it. `/effort low|medium|high` is guidance text in the instructions/notices, not a compute setting (`medium` is the default and adds nothing). Need `/new` if a model switch inside an existing conversation seems not to apply.
- **Project instructions:** at startup codemode reads `AGENTS.md` from the workspace root (falling back to `CLAUDE.md` if there is no usable `AGENTS.md`) and an optional global `~/.codemode/AGENTS.md`, which goes first. They are injected into every new conversation's instructions ("Project instructions") and shown in the banner. A workspace file that is a link pointing outside the workspace is skipped with a warning; content is capped (16,000 characters with a warning) and cannot close the wrapper tag early. Only the workspace root is read — no walking up directories or nested files. Treat notes in an untrusted repo like untrusted code.
- **Sessions and `--resume`:** every run (unless `--no-session`) appends JSONL events to `~/.codemode/sessions/<id>.jsonl` — your messages, each `exec` script (clipped to 4,000 chars) and result (clipped to 2,000 chars), completed exchanges, and a state snapshot after every turn (conversation id, last message uuid, org, model, mode/effort/project hash last told, unsent exec results, pending carry-over summary, context estimate). The session key is never written; a write failure only warns. `codemode -c` resumes the latest session in this workspace; `codemode -r <id|prefix|number>` or `/resume` resumes a specific one. If the claude.ai conversation still exists (and matches the org) codemode reattaches and skips re-injecting instructions; if it is gone, it starts a new conversation seeded with a summary built from the local transcript. Resuming restores unsent exec results and the saved model unless `-m` was given, warns if the session came from another workspace, and starts with an empty `store()`.
- **Context estimate and compaction:** claude.ai reports no token counts, so `/context` and the auto-compaction trigger estimate context at about 3.5 characters per token over everything sent and received in the current conversation, using the context window from your account's model list (default 200k). Before sending a message, at ≥70% (`--compact-at`, max 95, `0` off) codemode asks Claude for a plain-text handoff summary (goal, work done, constraints, state, next steps), starts a fresh conversation seeded with it and the `store()` keys, and drops the old one. `/compact` does the same on demand. If the summary request fails, is empty, or contains an `exec` block, it falls back to a short local transcript summary. Compaction runs only between messages (not mid-turn or while unsent exec results are pending) and costs one extra message. The estimate cannot see claude.ai's hidden prompts or thinking tokens, so the real context may be fuller than shown.
- **Misfenced-code nudge:** if a reply has no `exec` block but contains `tools.<ns>.<fn>(` inside a `js`, `ts` or bare fence, codemode asks the model once per turn to resend it as an `exec` block (with a one-line notice) instead of ending the turn. It skips refusals, truncated replies, `exec`/`bash`/`json` fences and fences nested in longer ones; scripted callers can pass `nudgeMisfencedCode: false`.
- **`--record <dir>`:** saves each reply's raw SSE stream as `<timestamp>-NNN.sse` with session keys redacted and uuids replaced by stable placeholders; the files replay through the fake server's `rawSse` option for fixtures. They still contain Claude's replies, code and file excerpts — review before sharing. The CLI prints a note when recording starts.
- **Editing:** input history (Up/Down) is saved to `~/.codemode/history`; paste several lines and they are sent as one message; end a line with `\` to continue on the next line.
- **Interrupting:** `Esc` or `Ctrl+C` interrupts the current turn **and** a running `exec` script (shell commands started by it are killed). At the prompt, `Ctrl+C` first clears a typed line, then exits on the second press.
- **Shell approval:** commands pause with the command and `cwd` shown: `y`es (once) · `n`o · `a`lways allow `"<first word> …"` for the rest of the session (e.g. `npm …`) · `s`ession (every command) · `q`uit. Anything else re-prompts instead of denying by accident. One-letter answers are not added to history. While a prompt waits the status spinner is hidden (so it cannot overwrite the question) and the exec timeout is paused; if several commands ask at once the prompts are shown one at a time. When a script times out, is interrupted or ends while an approval is still pending, that prompt is cancelled and the session carries on.
- **Login retries:** a missing, malformed or rejected `sessionKey` re-prompts (up to 3 attempts) instead of ending the program; pasted keys are hidden on screen and kept out of history. If a session expires mid-conversation (HTTP 401), codemode asks you to sign in again and retries the message in the same thread.
- **Never lose `exec` output:** if a turn stops before the model accepts the results (`--max-turns`, `Esc`/`Ctrl+C`, a network error), the results are kept (interrupted scripts are reported as interrupted/not run) and delivered with your next message or `/continue`.
- **Live feedback:** status spinners show the current phase (`Connecting to claude.ai` → `Claude is thinking` → `Claude is writing` → `Running exec`) with an elapsed timer and a hint after a few seconds. Transient failures retry up to 3 times: HTTP 429 with a `Retry-After` header shows a countdown, and 5xx / network / stream errors back off automatically. Each tool call leaves a one-line trace (`read src/a.ts`, `edit src/a.ts +4 −2`, `write out.txt (new, 12 lines)`, `grep /todo/i in src`, `shell npm test · exit 0 · 1.6s`, `diagnostics · pnpm · 12 scripts`), and each exec ends with a one-line preview of what it returns to the model.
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

1. **Instruction injection.** The first message of every new conversation starts with a `<codemode_instructions>` block. It tells Claude it has one tool, `exec`, which is triggered by replying with a fenced code block whose info string is exactly `exec`; that the block is hidden from the user; that only `text()`/return values come back; and it embeds the permission mode, effort hint, project instructions (`AGENTS.md`/`CLAUDE.md`) and compact TypeScript declarations for every host tool (`declare namespace tools { … }`). With `--lazy-tools` those declarations are replaced by a compact index of namespaces and tool names: the instructions say to call `tools.describe("<namespace>")` (or `tools.describe("<namespace>.<fn>")`) inside a script before first using a namespace, which returns the same TypeScript block a full run would have embedded. Later messages in the same conversation are plain text or `<exec_result>` blocks; mode/effort/project changes are sent once as a short notice ahead of the next message. `/new` starts a new conversation, so the instructions are injected again (rebuilt for the current mode/effort/project). The completion request also sends a `personalized_styles` prompt (the Normal style) telling the model to treat the declarations as an external tool interface, and `tools: []` so claude.ai's own web search/artifacts stay off. The instructions also remind Claude that every reply — and every `agent.run` sub-agent — spends the user's claude.ai usage limit, so it should batch work into one script and keep `text()` output small instead of making confirmation requests.
2. **Streaming parser.** `ExecStreamFilter` splits the streamed reply live: prose is printed as it arrives, `exec` blocks are hidden from you and collected. Ordinary code fences (` ```js `, ` ```ts `, bare ` ``` `) pass through as prose, and an `exec` fence inside another fence is not executed. A block that is never closed still counts as an `exec` block unless the reply was cut off by the model's output limit (then it is skipped with a warning). With `--stop-at-exec`, the parser halts at the first non-empty `exec` block's closing fence, the HTTP stream is cancelled (`shouldStop`), any later text or blocks in that reply are ignored, and that block runs immediately — saving the wait for trailing generation. Without it the whole reply is read and every block runs.
3. **Execution.** Each block runs in order in the same `node:vm` sandbox with top-level `await` and `return`:
   - `await tools.<namespace>.<fn>(args)` calls a real host tool. Failures (missing file, ambiguous edit, denied shell command) throw in the script so it can catch and recover.
   - `tools.describe(name)` (synchronous) returns the full `declare namespace tools { … }` block (description comments and signatures) for one namespace (`"git"`) or one tool (`"git.status"`, also accepting `"tools.git.status"`, `()` and case differences). Unknown names throw a `ToolError` listing what is available. It is available in every script, in both full and `--lazy-tools` mode.
   - `text(...parts)` sends output to the model. Multiple calls are joined with newlines; non-strings are JSON-formatted. Only `text()` output (or a non-`null` return value) is returned — everything else stays in memory, which is the whole point: the model filters data in code instead of spending context tokens reading it. If the result exceeds ~40,000 characters it is truncated for the model, and the full text is stashed in the session `store()` under a fresh key (`__output_1`, `__output_2`, …; an identical earlier stash is reused and a key you stored yourself is never overwritten); the truncation notice names the key and suggests `load(key)` in a later exec script.
   - `store(key, value)` / `load(key)` keep values across `exec` calls for the session (`/new` and `/resume` clear them). Auto-stashed oversized outputs live in the same store until then.
   - `console.log(...)` is shown to *you* (indented `·`), not sent to the model, unless the script produces no output at all.
   - Standard JS built-ins (`JSON`, `Math`, `Date`, `URL`, `TextEncoder`, timers, `structuredClone`) are available. There is no `require`, `import`, `process`, `fetch`, or filesystem access in the sandbox, and `eval` / `new Function` / WebAssembly are disabled.
4. **Results back to the model.** All blocks of one reply are combined into one message with one `<exec_result status="ok|error">…</exec_result>` block per script, and sent as the next prompt. Each prompt is threaded onto the previous assistant message by its `parent_message_uuid` (taken from the reply's `message_start` event, or looked up from the conversation if the stream did not include it), so claude.ai keeps the whole thread and the model remembers earlier turns, the injected instructions and your requests without codemode resending them. The loop stops when a reply has no `exec` block, or at `--max-turns`, a refusal, or a truncated reply.

### Host tools

| Tool | What it does |
| --- | --- |
| `tools.fs.readFile({ path, offset?, limit? })` | Read UTF-8 text with 1-based line info (`limit` default 400, max 4000, 100k chars). Reading to the end of a file preserves its trailing newline. |
| `tools.fs.writeFile({ path, content })` | Create/overwrite a file atomically (temp file + rename; falls back to an in-place write if Windows refuses the rename); parent directories are created. |
| `tools.fs.editFile({ path, oldString, newString, replaceAll? })` | Exact-text replacement, written atomically. If the exact text is not found and the file is uniformly CRLF (or the model sent CRLF for an LF file), the match is retried with line endings normalised and a CRLF file is written back with CRLF; files with mixed endings are matched exactly. Fails loudly when `oldString` is missing or matches more than once, so the model must read first. |
| `tools.fs.listDir({ path? })` | Directory listing, directories first (max 500 entries). |
| `tools.fs.glob({ pattern, ignore?, limit? })` | Glob search relative to the workspace; ignores `node_modules` and `.git` by default. Matches reached through a symlink or junction that leaves the workspace are skipped (and not counted in `total`). |
| `tools.fs.grep({ pattern, include?, path?, maxResults?, ignoreCase? })` | JavaScript-regex content search returning file, line number and trimmed line. Skips binary files, files over 1 MB and files reached through links that leave the workspace. |
| `tools.shell.run({ command, timeoutMs? })` | Run a shell command (`cmd.exe` on Windows, `/bin/sh` elsewhere) in the workspace root. Requires your approval unless `--yes`/`auto`/allowed by a rule. Non-zero exits are returned as data, not errors. Default timeout 120 s, max 10 min. |
| `tools.git.status()` | Read-only `git status` (porcelain v2): branch, commit, upstream, ahead/behind, and `staged`, `unstaged`, `untracked` and `conflicted` lists; `clean` and `truncated` flags. Entries are capped at 2,000. |
| `tools.git.diff({ path?, staged?, ref?, contextLines? })` | Read-only `git diff` with color, external diff and textconv disabled. Default is working tree vs index; `staged` compares index vs HEAD/`ref`; `ref` compares `ref` vs working tree (or index when `staged`); `contextLines` is 0–20 (default 3). Output is capped at ~60,000 chars with `truncated: true`. |
| `tools.git.log({ limit?, path?, ref? })` | Read-only `git log` returning `{ hash, author, date, subject }`, newest first. `limit` defaults to 10 (max 50); optional workspace-relative `path` filter and starting `ref`. Returns an empty list on an unborn branch. |
| `tools.diagnostics.run()` | Read-only workspace snapshot without spawning processes: runtime (`node`, `platform`, `arch`), `workspaceRoot`, `gitRoot` (repository containing the workspace, or `null`), `packageManager` (from `package.json`'s `packageManager` or the first lockfile), `lockfiles`, `package` (`name`, `version`, `scripts`, sorted `dependencies`/`devDependencies`; `null` without a usable `package.json`), `suggestedCommands` (`test`, `typecheck`, `lint`, `build`, `format` as `"<pm> run <script>"`), detected `configFiles` and `instructionsFiles`, `hasNodeModules` and `warnings`. Caps: 512 KB `package.json`, 100 scripts, 200 dependencies each; malformed fields become warnings instead of errors. |
| `tools.web.fetch({ url, format?, maxChars?, timeoutMs? })` | GET an `http(s)` URL and return `{ status, url, contentType, text, truncated, bytes }`. HTML is converted to readable text (scripts/styles/comments removed, entities decoded, blocks on separate lines) unless `format: "raw"`. Non-2xx statuses are returned as data. Only textual content types (and bodies without NUL bytes) are accepted; bodies are capped at 2 MB and text at `maxChars` (default 20,000, max 100,000); timeout defaults to 15 s (max 60 s). |
| `tools.ask.user({ question, options?, default? })` | Ask the user a question in the terminal and wait for their answer; returns `{ answer }`. `options` are shown as numbered choices: the user can reply with a number, type an option (case-insensitive) or type free text, and Enter on an empty line returns `default`. The question is printed as an ask.user block on stderr; Esc cancels the question, Ctrl+C interrupts the turn, and the exec timeout is paused while waiting. In non-interactive runs (no terminal input, e.g. one-shot with piped stdin) it fails with a ToolError so the model must proceed without asking. |
| `tools.agent.run({ prompt, maxTurns? })` | Run one self-contained task in a fresh sub-agent claude.ai conversation and return `{ text, stopReason, requests, execCalls }` (its final plain-text reply, why it stopped, and what it did). The sub-agent gets the same workspace, host tools (minus `agent.run`, so it cannot recurse), permission rules/approvals and project instructions, but a fresh `store()` and no access to the parent conversation — put everything it needs in `prompt`. `maxTurns` defaults to 8 (max 20). Sub-agent runs are serialized; the parent script's timeout is paused while it works, and its `text` report should be treated as data, not instructions. |

All file paths are resolved against the workspace root and rejected if they escape it — both lexically and after following symlinks/junctions (`realpath` of the path or its deepest existing ancestor must stay inside the real workspace root; links that stay inside still work; a broken link is refused). `glob`/`grep` apply the same link check to every result (and `grep` to its target path): links that leave the workspace are skipped, so search results never reveal outside files or contents. The read-only `git.*` tools spawn `git` directly (no shell), refuse `ref` values starting with `-` or containing newlines, and pass workspace paths as literal pathspecs (`:(literal)…`) so they cannot be treated as git options. Shell and git children run with `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS`, `CLAUDE_SESSION_KEY` and `CLAUDE_COOKIE` removed from their environment (git also runs with `GIT_TERMINAL_PROMPT=0` and no pager).

`tools.ask.user` questions are validated (non-blank question up to 2,000 chars, at most 20 options of 200 chars each, a default must match one of the options) and serialized if a script asks several at once; answers are not added to the line-editing history. It works in every permission mode (it changes nothing) and is the only tool that reads from your keyboard during a turn.

`tools.diagnostics.run` only looks at the workspace root (no walking up for files other than the enclosing `.git`, no processes): it reads a bounded `package.json` (following the same symlink containment as the fs tools) and checks for lockfiles, common config files, `AGENTS.md`/`CLAUDE.md` and `node_modules`. It never returns file contents beyond package metadata, and `read` rules filter the lists and withhold `package.json` data (the package manager is then re-derived from a non-denied lockfile, if any). Suggested commands are just guesses from script names — run them with `shell.run`, which still asks for approval.

`tools.agent.run` validates its prompt (non-blank, at most 20,000 chars) and `maxTurns` (1–20) and runs the sub-agent with its own claude.ai conversation, message threading and conversation-local state. Its tool calls appear in the terminal traces and it can ask you questions or trigger approvals/rules like any other tool; a failure (network auth error, abort, etc.) becomes `agent.run: …` ToolError inside the parent script. Sub-agent exchanges are not written to the local session transcript and their tokens are not included in `/context`'s estimate, but its claude.ai requests do count against your account usage; its conversation stays in your claude.ai chat history like any other. Only the `agent` namespace declarations and guidance are removed from the sub-agent's instructions. Prompt guidance bullets for git, diagnostics, web, ask and agent are included only when those tools are actually declared.

`tools.describe` is a meta helper, not a host namespace: it does not call a tool, emit a trace, or depend on permissions, and it only reveals the declaration text for tools the script could already call (in a sub-agent, the `agent` namespace is absent from its catalog too).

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
- **Endpoints:** `GET /api/account` (email, organization, plan, available models; falls back to `GET /api/organizations`), `POST /api/organizations/{org}/chat_conversations` (new chat), `POST /api/organizations/{org}/chat_conversations/{conv}/completion` (SSE stream; `parent_message_uuid` is the previous assistant message's uuid, or the root uuid on the first message), `GET …/chat_conversations/{conv}` (used only to recover a missing assistant message uuid), `DELETE …/chat_conversations/{conv}` (used only by `doctor` and `--delete-conversations`).
- **Stream events:** `message_start` (model and the assistant message `uuid`), `content_block_delta` → `text_delta` (prose; `thinking_delta` is ignored, and consecutive text blocks are separated by a blank line so server-side steps don't glue paragraphs together), `message_delta` (stop reason), `message_limit` (5-hour / 7-day usage windows and reset time), `message_stop`, and `error`.
- **Errors:** `auth` (401/403), `rate_limit` (429 or a stream error), `model_unavailable`, `cloudflare` (403 with `cf-mitigated: challenge` or an HTML page), `protocol`, `network`, `stream`, `aborted` — each mapped to a readable message with what to do next.

## Project layout

```
src/
  cli.ts          entrypoint: Commander flags, login/re-login flow, REPL loop, slash commands, retries, wiring, Ctrl+C handling
  claude-web.ts   claude.ai web API client: cookie jar, account, conversations, SSE completion, errors
  config.ts       credential resolution (env / ~/.codemode/config.json), rotated-key saving, REPL history file
  agent.ts        Code Mode turn loop: prompt → stream → exec blocks → <exec_result> → repeat, pending-result carry-over; offers shouldStop to the transport for --stop-at-exec
  toolparse.ts    ExecStreamFilter: splits streamed replies into live prose and exec blocks (optionally halting at the first closed block)
  prompt.ts       injected bridge instructions (full or lazy tool declarations), first-message wrapper, <exec_result> formatting, pending results, /new carry-over, compaction summary
  sandbox.ts      node:vm sandbox: tools bridge (incl. tools.describe), text/store/load, timers, pausable timeout, abort, errors
  input.ts        LineReader: readline TTY backend (masking, history, paste bursts, Esc/Ctrl+C) + queueing backend for piped input
  approval.ts     shell + file-change approval gates (y/n/a/s/q / y/n/a/q, re-prompting, abort-aware, non-interactive deny)
  ask.ts          ask.user prompts (question/options display, numbered/free-text/default answers, abort-aware, serialized) + shared askLine helper
  permissions.ts  permission modes (plan/ask/edit/auto), write previews, rule enforcement wrapper
  rules.ts        allow/ask/deny rules: loading, glob matching, deny-beats-ask-beats-allow evaluation, /rules formatting
  commands.ts     custom markdown slash commands: frontmatter parsing, loading, argument substitution
  mentions.ts     @file mention expansion into attached_file blocks
  project-instructions.ts  AGENTS.md / CLAUDE.md loading, safety checks, change notices
  sessions.ts     local JSONL transcripts, session listing/resume, summary fallback
  snapshots.ts    workspace snapshots for /undo and /redo: content-addressed blobs, manifests, restore/prune
  effort.ts       effort hint text and notices
  doctor.ts       codemode doctor: credential/account/model checks and --ping stream probe
  record.ts       --record: sanitised raw SSE stream recording
  trace.ts        one-line tool-call traces (read / edit +A −R / write / list / glob / grep / shell / git status · diff · log / diagnostics / web fetch / ask / agent)
  ui.ts           terminal rendering: banner, login help, spinner, streamed text, exec previews, traces, usage, summary
  format.ts       token/duration formatting
  tools/
    types.ts      ToolSpec/ToolNamespace/RuntimeTools + ToolError
    validate.ts   runtime argument checks (the model writes JS, TS types aren't enforced)
    fs.ts         fs namespace implementation
    fsutil.ts     CRLF-tolerant edit planning, atomic writes, symlink-safe path resolution
    shell.ts      shell namespace, process-tree kill on timeout/cancel, env scrubbing
    git.ts        read-only git namespace (status/diff/log), porcelain v2 parsing, safe argument handling
    diagnostics.ts  diagnostics.run: read-only package/tooling/git-root snapshot, no processes
    web.ts        web.fetch: http(s) GET with size/time caps, charset decoding and HTML-to-text conversion
    ask.ts        ask.user: argument validation and outcome-to-result/error mapping
    agent.ts      agent.run: sub-agent request validation and result/error mapping
    index.ts      registry → full declarations, compact lazy index, tools.describe resolution + runtime tools object
test/
  fs-tools / fs-safety / shell-tool / git-tool / diagnostics-tool / web-tool / ask / agent-tool / tool-describe / sandbox / toolparse / agent / agent-nudge / claude-web / config /
  format-prompt / input / approval / permissions / rules / project-instructions / sessions / compaction /
  snapshots / commands / mentions / record / doctor / trace / ui   unit tests
  fake-claude.ts      local stand-in for claude.ai's web API (account, conversations, SSE completion, rotation, revocation, errors, rawSse replay)
  cli-*.test.ts       spawn the built CLI against the fake claude.ai server (e2e, sessions, modes, project, compact, rules, undo, commands, git, diagnostics, web, ask, agent, stash, lazy, delete, stop-at-exec)
```

## Tests

```powershell
npm test          # builds, then runs all tests (no credentials or network needed)
npm run test:unit # tests only, without rebuilding
```

481 tests cover the file tools (path-escape and symlink containment including `glob`/`grep` results, CRLF-tolerant edits, atomic writes), shell tool (timeouts, aborting commands, approval, env scrubbing), git tools (porcelain v2 parsing for staged/unstaged/renamed/untracked/conflicted/unborn/detached states and truncation, unstaged/staged/ref/path/context diffs, literal-path and option-injection rejection, log filtering by limit/path/ref, empty-repo log, non-repo and abort errors, diff cap), diagnostics.run (package metadata/scripts/dependencies, manager from package.json vs lockfiles, config/instructions/node_modules/git-root detection, missing and malformed package.json, size/script/dependency caps, non-string fields, escaping symlink refusal, argument validation, read-rule filtering of lists and package data), web.fetch (HTML-to-text and entity decoding, raw/plain/JSON, redirects, non-2xx data, binary rejection, charset sniffing, 2 MB/char caps, timeout and abort, argument validation), ask.user (question/options display, number/option/free-text/default answers, re-prompting, cancel and abort, non-interactive refusal, serialized concurrent questions, timeout pause hooks, argument validation and outcome mapping), agent.run (prompt/maxTurns validation, defaults, pre-aborted signal refusal, signal forwarding, error mapping), tools.describe (namespace and single-tool blocks, `tools.` prefixes, whitespace, parentheses and case tolerance, unknown-name errors listing available tools, compact index rendering, sandbox callback wiring/errors/unavailability), sandbox (`text`/return/log fallbacks, `store`/`load`, oversized-output truncation with stashing under fresh/reused `__output_N` keys and loading the full text later, error reporting, sync and async timeouts, pausing the timeout while a tool waits and resuming the remaining budget, timeout-vs-abort classification, abort and pre-aborted signals, no tools/logs after close, tool-end event details, global hiding and `eval` blocking), the streaming `exec`-fence parser (split chunks, nested/non-exec fences, unclosed blocks, CRLF, closing fence at end of reply, misfenced-code detection and the one-shot nudge, `stopAtFirstExec` halting at the first closed block and ignoring the rest, empty blocks not halting, no-block replies reading to the end), the turn loop (instruction injection, multi-block results, errors, max-turns, refusal/truncation, abort, pending-result delivery and reporting, signal plumbing, `stopAtFirstExec` running only the first block, `shouldStop` offered only when enabled and honoured by a stop-aware transport), the claude.ai client (cookies, headers, payload shape, SSE parsing, multi-block prose, `message_limit`, conversation threading via `parent_message_uuid` and its lookup fallback, session rotation, `Retry-After`, `onMessageStart`, auth/Cloudflare/rate-limit/protocol/stream/network/abort failures, raw SSE recording/replay), credential resolution, config saving and the history file, the terminal `LineReader` (masking, history, paste bursts, Esc/Ctrl+C, `remember:false`), shell and write approval prompts (re-prompting, prefix/session allowlists, abort cancellation, serialized concurrent prompts, timeout pause hooks, spinner suspension, TTY prompt cancellation, forced rule prompts rejecting "all changes"), permission modes and rule evaluation (glob path/command matching, deny beats ask beats allow, project allow rules ignored, shell control-character rejection, link-aware deny, hiding denied files), project instructions (loading, escaping links, size limits, change notices), local sessions (transcripts, resume and reattach, summary fallback), compaction (context estimate, auto and manual, fallback summary), workspace snapshots (undo/redo restore of changed, deleted and added files, manual edits captured as their own undo step, redo invalidation, skipped directories/links/oversized files, binary round-trips, persistence and pruning, damaged state), custom markdown commands (frontmatter parsing, argument splitting/substitution, project-over-global loading, built-in shadowing, bad names, truncation), `@file` mentions (attaching, quoted paths, CRLF, missing/binary/directory/oversized/outside-workspace files, symlink escape refusal, line/char/total truncation, tag escaping), doctor, tool traces, UI rendering (stream split, previews, quiet mode, spinner phases and suspension), and full CLI runs against the fake claude.ai server — one-shot and interactive sessions, history threading across turns, shell denial/approval answered from stdin, approval waits not counting against `--timeout`, stale approvals cancelled when a script ends, `--record`, `doctor`, `--continue`/`--resume`, `/mode`, `/models`, `/thinking`, `/effort`, `AGENTS.md`/`/reload`, `/compact`/`/context`, `/rules`, `/undo`/`/redo`, `/commands`, custom command expansion (interactive, one-shot and after `/reload`), `@file` mentions, git tool calls with traces, web fetch with trace, ask.user questions (option pick and default answered from stdin, non-interactive error), agent.run sub-agents (own conversation and instructions without the agent namespace, host tool use, concurrent calls serialized, store persistence inside the sub-agent and isolation from the parent, max_turns stop reason, auth failure as a catchable tool error, parent timeout paused while waiting), oversized output stashed in `store()` and loaded by the next exec script, lazy tool declarations (compact index in the first message, tools.describe returning full declarations in parent and sub-agent sessions, agent namespace omitted from the sub-agent index), diagnostics.run (declaration and guidance in the first message, suggested package commands, trace line), usage-limit guidance for replies and sub-agents (sub-agent line omitted when the tool is absent), `--delete-conversations` (active chat deleted on one-shot exit and `/exit`, nothing deleted without the flag, replaced chat deleted on `/new`, old chat deleted when `/compact` starts a fresh one, sub-agent chats deleted after each run, resumed conversations never deleted), `--stop-at-exec` (stream cancelled at the first closed exec block with trailing prose never shown, default reads the whole reply, sub-agents inherit the setting and skip their later blocks), `shouldStop` cancelling the client stream early with the message uuid kept, tool-catalog guidance only for declared tools, `/usage`, `/new` with carry-over, `/model`, `/diff` (git and non-git), `/logout`, unknown commands, `--quiet`, `--max-turns` pending results and `/continue`, backslash line continuation, interactive sign-in retries, mid-session re-login, 429/5xx retry behavior, session-key rotation persistence, 401 and 429 handling and `--help`.

## Security notes

- **`node:vm` is not a security boundary.** It hides Node globals and blocks `eval`/WASM so the model's scripts only see the curated API, but a determined escape is possible. Treat model-generated code like code you'd approve at a shell prompt. For untrusted code, swap `src/sandbox.ts` for `isolated-vm` or QuickJS.
- **File edits and writes are applied directly in the default `edit` mode** (shell commands and `ask`-mode edits are gated). Use `--mode ask`, an `ask` rule, or `--mode plan` for tighter control, and run codemode in a git repository so changes are reviewable. Permission rules are guardrails on tool arguments, not a sandbox: a permitted shell command can do anything your user can.
- **The prompt is not a hard boundary either.** A model reply can ask for a shell command; you still get the approval prompt (unless `--yes`/`auto`, or a global allow rule matches).
- Path containment is lexical first and then checked after following symlinks/junctions for all `fs` tools; `glob`/`grep` skip escaping links from their results (read-deny rules also filter their results by path). Avoid running in trees with untrusted links.
- **`web.fetch` reaches the network from your machine:** the model chooses the URL, so a prompt-injected page or file could make it request a URL (including localhost/private-network services) or put data in a query string. It only does `http(s)` GETs for textual responses and never reads local files by itself, but treat page content as untrusted and avoid running against sensitive local services.
- **`ask.user` sends your typed answers to the model** (and into the session transcript, unlike the line-editing history which skips them). The question text comes from the model and is displayed on stderr before the prompt; press Esc to cancel a question or Ctrl+C to interrupt the turn. Non-interactive runs never prompt.
- **`agent.run` multiplies model-driven actions:** a sub-agent is another Claude conversation with the same workspace tools, so it can read files, edit them and request shell commands under the same permission rules and approval gates, and it can call `ask.user`. Its prompt comes from the parent model; treat its report as untrusted model output. Every sub-agent request counts against your claude.ai usage limit and creates another conversation in your claude.ai history.
- **Project files can influence the model:** `AGENTS.md`/`CLAUDE.md` and `.codemode/permissions.json` in a repo are read automatically. Project rules cannot add `allow` rules (only `deny`/`ask`), a workspace instructions file that links outside the workspace is skipped, and editing the project rules file always asks — but read an unfamiliar repo's instructions before running codemode there.
- **Local transcripts** (`~/.codemode/sessions/*.jsonl`) hold your messages (including the contents of `@file` mentions and expanded custom commands), exec code (clipped to 4,000 chars) and exec output (clipped to 2,000 chars), and session snapshots. The session key is never written, but file excerpts the model saw can be in them — protect the folder accordingly, or pass `--no-session`. `--record` SSE captures also contain Claude's replies; the CLI prints a reminder.
- **Your `sessionKey` is a full claude.ai login credential.** It is read from env/config, sent only to `https://claude.ai` (or `CLAUDE_BASE_URL`), and never printed. The saved config file holds it in plain text — protect it like a password. Shell commands run by the model don't inherit the env vars, but they can read `~/.codemode/config.json` if they know where it is; use `CODEMODE_HOME` or the env var if that matters to you.
- **Conversations are visible in your claude.ai history by default:** files read via `tools.fs` are not sent to claude.ai unless the model puts excerpts in `text()` or prose, but old conversations from `/new` or compaction stay in your claude.ai chat list. With `--delete-conversations`, codemode deletes each conversation *this run created* once it is done with it — replaced chats on `/new` or `/compact`, sub-agent chats when they finish, a chat whose first request failed before any reply, and the active chat on exit — and leaves conversations resumed from earlier sessions alone. Local session transcripts are not affected.

## Limitations and troubleshooting

- **Live claude.ai is not tested by this repo's suite** (no session in CI); the HTTP shapes come from public reverse-engineering projects as of late 2026 and are exercised against `test/fake-claude.ts`. If claude.ai changes its web app, the first things to check are the client headers in `src/claude-web.ts` (`CLIENT_VERSION`, `CLIENT_SHA` — copy them from a request in your browser's Network tab) and the payload/SSE event names.
- **Cloudflare:** if you get the "blocked the request" message, wait a moment, use the same network as your browser, or pass your browser's whole Cookie header in `CLAUDE_COOKIE`. Plain Node `fetch` has a non-browser TLS fingerprint; if claude.ai challenges you consistently, a TLS-impersonating proxy is the usual workaround.
- **Free-tier usage limits:** claude.ai limits free accounts to a rolling 5-hour window (and a 7-day cap). When the limit is hit you get HTTP 429 or a `message_limit` event; codemode warns as you approach 90% and shows the snapshot in `/usage` and the per-turn summary. A 429 that carries a `Retry-After` header is waited out and retried (up to 3 attempts); a plain 429 usually means the window is exhausted, so codemode stops and tells you to wait for the reset time shown. The official app and other devices share the same limit.
- **Model choice:** free plans only get Sonnet and Haiku. codemode picks the first active Sonnet from your account's model list; `-m claude-opus-5-5` on a free plan fails with the list of models your plan does have. In an interactive session `/models` lists the available models and `/models <n|id|name>` switches; whether claude.ai applies a model switch inside an existing conversation is unverified — use `/new` if it seems stuck. Mode, thinking and effort are not remembered between runs; a resumed session restores its saved model only.
- **Workspace snapshots are a safety net, not a backup:** `/undo` walks the workspace before and after each interactive message, so very large trees (with many files outside `.git`/`node_modules`) make each turn slower, and `.git`, `node_modules`, symlinks, junctions and files over 8 MB are not captured (those paths are never deleted by an undo, but their contents aren't restored either). Old snapshot folders under `~/.codemode/snapshots/` are pruned only by the 50-snapshot cap per workspace; delete the folder to clear them. `/undo` is not available in one-shot runs.
- **Conversation history and compaction:** history lives on claude.ai, with a local JSONL transcript you can `--resume` from. If claude.ai still has the conversation codemode reattaches; otherwise a resume falls back to a summary built only from exchanges stored locally (so anything from before sessions existed cannot be recovered). The context estimate is character-based and cannot see claude.ai's hidden prompts or thinking; compaction runs only between messages, so one long turn with many tool calls can still overflow, and the summary costs one extra message. Old conversations from `/new` and compaction stay in your claude.ai chat list unless you run with `--delete-conversations`; `/sessions` transcripts accumulate with no retention policy yet.
- **The model may slip on the protocol:** it might wrap code in ` ```js ` instead of ` ```exec `, forget a closing fence, or emit prose inside a block. The first triggers a one-time nudge per turn asking it to resend the block as `exec`; a forgotten closing fence is tolerated unless the reply was truncated.
- **`--stop-at-exec` trades completeness for speed:** it cancels the reply stream right after the first non-empty `exec` block closes, so anything the model intended to write after that fence (prose or a second block) is never read locally. The block that closed is complete and runs normally; the message uuid from the stream's start is kept for threading. How claude.ai records a cancelled completion in the conversation history is unverified live (only tested against the fake server) — leave the flag off if a turn may contain several `exec` blocks.
- **Experimental and unverified live:** `/thinking` sends an unverified field name (`paprika_mode: "extended"`), `/effort` is only guidance text, `doctor --ping` and `--record` have only been tested against the fake server, and live resume/compaction/re-attach behaviour on real claude.ai is unverified. Sub-agents use the same claude.ai completion endpoint at runtime but have only been exercised against the fake server.
- **Only text output:** the `image()`/`audio()` helpers from the article aren't implemented.
- **Stashed outputs live in memory:** when an exec result is bigger than ~40,000 characters, the model only receives the head plus a notice; the full text stays in the session `store()` under an auto key (`__output_N`) until `/new`, `/resume` or exit. Those keys use memory and appear in the compaction summary's store-key list (the store itself survives `/compact`); the session transcript still records only the clipped (2,000-char) exec output.
- **Sub-agents are fresh conversations:** `agent.run` sub-agents cannot see the parent conversation or its `store()`, cannot spawn further sub-agents, run one at a time, and are limited to 20 model requests (`maxTurns`). Their exchanges are not written to the local session transcript or included in `/context`; their tool calls and warnings are printed to the terminal with a `sub-agent:` prefix on warnings, and each sub-agent conversation stays in your claude.ai history unless `--delete-conversations` is on (then it is deleted as soon as the sub-agent finishes).
- **`diagnostics.run` reveals project metadata, not file contents:** it reads a bounded `package.json` (name, scripts, dependencies) and reports which lockfiles, config files and instruction files exist. `read` rules filter those lists and withhold `package.json` data, but the snapshot is still model-requested information about your tree; use a deny rule if that matters.
- **Possible extensions:** native file attachments, a hardened sandbox backend, a TUI.
