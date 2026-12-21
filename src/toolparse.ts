/**
 * Splits a streamed assistant reply into prose (forwarded live) and `exec`
 * code blocks (collected for the sandbox).
 *
 * Chat models on claude.ai have no native tool channel for us, so the CLI
 * asks Claude to wrap code in a fenced block whose info string is `exec`:
 *
 *     ```exec
 *     text("hello");
 *     ```
 *
 * Everything else — including ordinary ```js / ``` fences — is prose.
 */

export type ProseSink = (text: string) => void;

export interface ExecStreamFilterOptions {
  /**
   * Stop consuming input as soon as the first non-empty `exec` block closes;
   * `halted` becomes true and later prose or blocks are ignored. Used to stop
   * reading a reply stream once the block it produced can run.
   */
  stopAtFirstExec?: boolean;
}

const FENCE_RE = /^(\s*)(`{3,})(.*)$/;

/** A closing fence is a line of backticks only, at least as long as the opener. */
function isClosingFence(line: string, fenceLen: number): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fenceLen) return false;
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] !== "`") return false;
  }
  return true;
}

/**
 * Could `line` (the current, still incomplete line) still turn into a fence
 * opener? Leading whitespace and 0+ backticks are fine; once there are 3+
 * backticks, a following info string without backticks is still pending.
 */
function isFencePrefix(line: string): boolean {
  const m = /^(\s*)(`*)([\s\S]*)$/.exec(line);
  if (m === null) return false;
  const ticks = m[2] ?? "";
  const rest = m[3] ?? "";
  if (rest.length === 0) return true;
  if (ticks.length < 3) return false;
  return !rest.includes("`");
}

export class ExecStreamFilter {
  private readonly sink: ProseSink;
  private readonly stopAtFirstExec: boolean;
  private state: "normal" | "exec" | "other" = "normal";
  /** In "normal" state: we already proved this line is prose and are streaming it live. */
  private proseMode = false;
  /** Current (partial) line while deciding/buffering. */
  private line = "";
  /** Backtick count of the open fence (exec or other). */
  private fenceLen = 0;
  private codeLines: string[] = [];
  private readonly blocks: string[] = [];
  private endedInExec = false;
  private isHalted = false;
  private finished = false;

  constructor(sink: ProseSink = () => {}, options: ExecStreamFilterOptions = {}) {
    this.sink = sink;
    this.stopAtFirstExec = options.stopAtFirstExec === true;
  }

  /** Feed a raw assistant text delta. Prose is forwarded to the sink immediately. */
  push(delta: string): void {
    if (this.finished) throw new Error("ExecStreamFilter: push() after finish()");
    if (this.isHalted) return;
    // claude.ai streams "\n"; normalising CRLF keeps fence detection simple.
    const text = delta.replace(/\r/g, "");
    for (let i = 0; i < text.length; i++) {
      if (this.isHalted) break;
      this.feed(text[i] as string);
    }
  }

  /** Flush whatever is left at the end of the reply. Safe to call more than once. */
  finish(): void {
    if (this.finished) return;
    this.finished = true;
    if (this.isHalted) return;
    if (this.state === "exec") {
      if (this.line.length > 0) {
        // Replies often end right at the closing fence with no trailing newline.
        if (isClosingFence(this.line, this.fenceLen)) {
          this.line = "";
          this.closeExecBlock();
          return;
        }
        this.codeLines.push(this.line);
        this.line = "";
      }
      // A reply that ended inside an exec block still yields the code (closing
      // fence forgotten, or the reply was cut off — the caller decides).
      this.endedInExec = true;
      this.closeExecBlock();
      return;
    }
    if (this.state === "other") {
      if (this.line.length > 0) {
        this.emit(this.line);
        this.line = "";
      }
      this.state = "normal";
      return;
    }
    if (!this.proseMode && this.line.length > 0) {
      // A dangling line that was still a potential fence prefix (e.g. "``" or
      // "```exec" with no newline) is just prose.
      this.emit(this.line);
      this.line = "";
    }
  }

  /** Exec blocks found so far (complete, plus the unclosed one after finish()). */
  get execBlocks(): string[] {
    return [...this.blocks];
  }

  /** True after finish() when the reply ended in the middle of an exec block. */
  get endedInsideExec(): boolean {
    return this.endedInExec;
  }

  /** True once stopAtFirstExec stopped the filter after the first complete exec block. */
  get halted(): boolean {
    return this.isHalted;
  }

  private emit(text: string): void {
    if (text.length > 0) this.sink(text);
  }

  private closeExecBlock(): void {
    const code = this.codeLines.join("\n");
    this.codeLines = [];
    this.fenceLen = 0;
    this.state = "normal";
    if (code.trim().length > 0) {
      this.blocks.push(code);
      if (this.stopAtFirstExec) this.isHalted = true;
    }
  }

  private feed(ch: string): void {
    if (this.state === "exec") {
      if (ch === "\n") {
        const line = this.line;
        this.line = "";
        if (isClosingFence(line, this.fenceLen)) this.closeExecBlock();
        else this.codeLines.push(line);
      } else {
        this.line += ch;
      }
      return;
    }

    if (this.state === "other") {
      if (ch === "\n") {
        const line = this.line;
        this.line = "";
        if (isClosingFence(line, this.fenceLen)) this.state = "normal";
        this.emit(`${line}\n`);
      } else {
        this.line += ch;
      }
      return;
    }

    // state === "normal"
    if (this.proseMode) {
      if (ch === "\n") {
        this.emit("\n");
        this.proseMode = false;
        this.line = "";
      } else {
        this.emit(ch);
      }
      return;
    }

    if (ch === "\n") {
      const line = this.line;
      this.line = "";
      const m = FENCE_RE.exec(line);
      if (m !== null) {
        const ticks = m[2] ?? "";
        const info = (m[3] ?? "").trim();
        const firstWord = (info.split(/\s+/)[0] ?? "").toLowerCase();
        if (firstWord === "exec") {
          this.state = "exec";
          this.fenceLen = ticks.length;
          this.codeLines = [];
          return;
        }
        // Some other code fence: show it as prose and ignore fences inside it.
        this.state = "other";
        this.fenceLen = ticks.length;
        this.emit(`${line}\n`);
        return;
      }
      this.emit(`${line}\n`);
      return;
    }

    this.line += ch;
    if (!isFencePrefix(this.line)) {
      this.proseMode = true;
      const buffered = this.line;
      this.line = "";
      this.emit(buffered);
    }
  }
}

const TOOL_CALL_RE = /\btools\s*\.\s*[A-Za-z_$][\w$]*\s*\.\s*[A-Za-z_$][\w$]*\s*\(/;
const CODE_INFOS = new Set(["", "js", "javascript", "ts", "typescript", "mjs", "node"]);

/**
 * Finds tool-calling code that the model put in an ordinary code fence
 * (```js, ```ts or a bare fence) instead of an `exec` fence. Such code
 * never runs, which usually means the model slipped on the protocol. Returns
 * the first offending block's code, or null. Fences with other info strings
 * (json, bash, markdown...) and fences that merely contain other fences are
 * ignored.
 */
export function findMisfencedToolCode(reply: string): string | null {
  const lines = reply.replace(/\r/g, "").split("\n");
  let open: { len: number; info: string; code: string[] } | null = null;
  const offending = (block: { info: string; code: string[] }): string | null => {
    if (!CODE_INFOS.has(block.info)) return null;
    const code = block.code.join("\n");
    return TOOL_CALL_RE.test(code) ? code : null;
  };
  for (const line of lines) {
    if (open === null) {
      const m = FENCE_RE.exec(line);
      if (m !== null) {
        const info = ((m[3] ?? "").trim().split(/\s+/)[0] ?? "").toLowerCase();
        open = { len: (m[2] ?? "").length, info, code: [] };
      }
      continue;
    }
    if (isClosingFence(line, open.len)) {
      const hit = offending(open);
      if (hit !== null) return hit;
      open = null;
      continue;
    }
    open.code.push(line);
  }
  return open === null ? null : offending(open);
}
