import type { Completer } from "./completion.js";
import { pickerLines, pickerStep } from "./picker.js";
import readline from "node:readline";

export interface LineReaderOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** Saved history, oldest first. Only used in a terminal. */
  history?: string[];
}

/**
 * What a prompt is for. Line-based input ignores it; the TUI uses it to pick
 * between the main composer, a key-choice modal, a question modal and a masked
 * sign-in prompt.
 */
export type PromptKind = "main" | "continuation" | "approval" | "write-approval" | "ask" | "secret" | "confirm";

export interface QuestionOptions {
  /** Hide typed characters (for secrets such as the sessionKey). */
  mask?: boolean;
  /**
   * What Esc does while this question is waiting.
   * - "ignore" (default): leave the question open (stray Esc never cancels a prompt).
   * - "cancel": resolve the question with `null` without closing the reader.
   */
  escape?: "ignore" | "cancel";
  /** Put the answer in the Up-arrow history. Default true; pass false for one-letter confirmations. */
  remember?: boolean;
  /** Where this prompt comes from. Default "main". */
  kind?: PromptKind;
}

/** The prompt surface shared by the line reader and the TUI reader. */
export interface PromptReader {
  /** Called when Esc is pressed and no question is waiting (interrupt the active turn). */
  onEscape: (() => void) | null;
  /** Called when Ctrl+C is pressed on an empty line. Defaults to closing the reader. */
  onInterrupt: (() => void) | null;
  /** Tab completion for the main prompt. */
  completer: Completer | null;
  /** Called on Shift+Tab (switch permission mode). */
  onCycleMode: (() => void) | null;
  /**
   * Run a management slash command immediately while a turn is running.
   * Return true when the command was handled (not queued behind the turn).
   */
  onImmediateCommand?: ((name: string, arg: string, line: string) => boolean) | null;
  /** Ask one question. Resolves `null` on EOF (or Esc cancel) once queued lines are exhausted. */
  question(prompt: string, opts?: QuestionOptions): Promise<string | null>;
  /** Cancel the question currently waiting (if any) without closing the reader. */
  cancelPending(): void;
  /**
   * Remove and return the messages typed ahead while a turn runs, oldest first,
   * stopping at the first one `accept` rejects so their order is kept.
   */
  takeQueued(accept: (line: string) => boolean): string[];
  /** Set by graphical front ends, which can open a browser for sign-in without a TTY. */
  readonly graphical?: boolean;
  /**
   * Sign in through the front end's own window (used by the desktop app's
   * embedded webview). Returns the sessionKey, or null when cancelled.
   * Readers without it fall back to an external browser.
   */
  signIn?(url: string): Promise<string | null>;
  /** True when pick() can show a list (a real terminal). */
  readonly canPick: boolean;
  /** Choose one item with the arrow keys. Resolves its index, or null when cancelled. */
  pick(title: string, items: readonly string[], selected?: number): Promise<number | null>;
  close(): void;
  /** History entries (oldest first, newlines as "\n") collected so far. Empty without a terminal. */
  getHistory(): string[];
}

interface PendingQuestion {
  resolve: (line: string | null) => void;
  opts: QuestionOptions;
  prompt: string;
}

function toReadlineEntry(entry: string): string {
  // readline's history stores a multi-line entry with its lines in reverse
  // order separated by "\r" (and flips them back when recalling it).
  return entry.split("\n").reverse().join("\r");
}

function fromReadlineEntry(entry: string): string {
  return entry.split("\r").reverse().join("\n");
}

const WRITE_OUTPUT_SYMBOL = Object.getOwnPropertySymbols(readline.Interface.prototype).find(
  (sym) => sym.description === "_writeToOutput",
);

const TTY_WRITE_SYMBOL = Object.getOwnPropertySymbols(readline.Interface.prototype).find(
  (sym) => sym.description === "_ttyWrite",
);

/**
 * Whether a message typed while a turn runs can go to Claude mid-task. Commands,
 * `@file` mentions and continued lines need the full message handling, so they wait.
 */
export function canSteer(line: string): boolean {
  const t = line.trim();
  return !t.startsWith("/") && !t.startsWith("!") && !/(^|\s)@\S/.test(t) && !stripLineContinuation(line).continues;
}

/** Split a trailing odd run of backslashes as a line-continuation marker. */
export function stripLineContinuation(line: string): { text: string; continues: boolean } {
  let count = 0;
  for (let i = line.length - 1; i >= 0 && line[i] === "\\"; i--) count++;
  if (count % 2 === 0) return { text: line, continues: false };
  return { text: line.slice(0, -1), continues: true };
}

/**
 * Line-based prompts with two backends:
 *
 * - A real terminal (TTY): `node:readline` in terminal mode gives line editing,
 *   persistent history, Esc and Ctrl+C via raw mode. Lines are collected by a
 *   single `line` listener into a queue, so several lines pasted at once (or
 *   typed while a turn is running) are never dropped. A burst of lines that
 *   arrives in one tick (a multi-line paste) is joined into one entry.
 * - Anything else (piped input, tests): lines are queued as data arrives, so
 *   answers written ahead of time are never lost while we are busy thinking.
 *
 * `question()` resolves with `null` once the input is exhausted and no queued
 * lines remain, so callers never hang on a dead stdin.
 */
export class LineReader implements PromptReader {
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly terminal: boolean;
  private readonly outputIsTTY: boolean;
  private rl: readline.Interface | null = null;
  private closed = false;

  // Non-terminal backend state.
  private buffer = "";
  private readonly queued: string[] = [];
  private readonly waiting: Array<(line: string | null) => void> = [];

  // Terminal backend state.
  private pending: PendingQuestion | null = null;
  private burstLines: string[] = [];
  private burstScheduled = false;

  private closeWaiters: Array<() => void> = [];
  completer: Completer | null = null;
  onCycleMode: (() => void) | null = null;
  onImmediateCommand: ((name: string, arg: string, line: string) => boolean) | null = null;
  private turnBusy = false;

  private tryImmediate(line: string): boolean {
    if (!this.turnBusy || this.onImmediateCommand === null) return false;
    const parsed = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(line.trim());
    if (parsed === null) return false;
    return this.onImmediateCommand((parsed[1] ?? "").toLowerCase(), (parsed[2] ?? "").trim(), line);
  }

  /** Called when Esc is pressed and no question is waiting (interrupt the active turn). */
  onEscape: (() => void) | null = null;
  /** Called when Ctrl+C is pressed on an empty line. Defaults to closing the reader. */
  onInterrupt: (() => void) | null = null;

  constructor(opts: LineReaderOptions = {}) {
    const input = opts.input ?? process.stdin;
    const output = opts.output ?? process.stdout;
    this.input = input;
    this.output = output;
    this.terminal = Boolean((input as NodeJS.ReadableStream & { isTTY?: boolean }).isTTY);
    this.outputIsTTY = Boolean((output as NodeJS.WritableStream & { isTTY?: boolean }).isTTY);

    if (this.terminal) {
      const savedHistory =
        opts.history && opts.history.length > 0
          ? [...opts.history].reverse().map(toReadlineEntry)
          : undefined;
      const rl = readline.createInterface({
        input,
        output: output as NodeJS.WritableStream,
        terminal: true,
        historySize: 500,
        removeHistoryDuplicates: true,
        // Make a lone Esc register quickly instead of waiting for a possible
        // escape-sequence continuation for half a second.
        escapeCodeTimeout: 40,
        ...(savedHistory !== undefined ? { history: savedHistory } : {}),
      });
      this.rl = rl;

      // Masked questions: intercept readline's line rendering so typed secrets
      // never appear on screen. The method is symbol-keyed in Node's readline,
      // and on current Node versions it is a getter-only prototype property, so
      // shadow it with an own property instead of assigning.
      if (WRITE_OUTPUT_SYMBOL !== undefined) {
        const target = rl as unknown as Record<symbol, unknown>;
        const original = target[WRITE_OUTPUT_SYMBOL];
        if (typeof original === "function") {
          try {
            Object.defineProperty(rl, WRITE_OUTPUT_SYMBOL, {
              configurable: true,
              writable: true,
              value: (text: string) => this.writeTerminalOutput(text, (original as (text: string) => void).bind(rl)),
            });
          } catch {
            // If the property cannot be shadowed, fall back to the unmodified renderer.
          }
        }
      }

      // Tab and Shift+Tab: handled here rather than by readline's completer, which would also
      // swallow the tabs of pasted, indented code.
      if (TTY_WRITE_SYMBOL !== undefined) {
        const original = (rl as unknown as Record<symbol, unknown>)[TTY_WRITE_SYMBOL];
        if (typeof original === "function") {
          Object.defineProperty(rl, TTY_WRITE_SYMBOL, {
            configurable: true,
            writable: true,
            value: (s: string, key: { name?: string; shift?: boolean; ctrl?: boolean } | undefined) => {
              // An open list takes every key, so none of them reaches the input line.
              if (this.picking !== null) {
                this.picking(key?.ctrl === true && (key.name === "c" || key.name === "d") ? "cancel" : (key?.name ?? ""));
                return;
              }
              if (key?.name === "tab" && this.onTab(key.shift === true)) return;
              (original as (s: string, key: unknown) => void).call(rl, s, key);
            },
          });
        }
      }

      rl.on("line", (line: string) => this.onTerminalLine(line));
      rl.on("close", () => this.finish());
      rl.on("SIGINT", () => this.onCtrlC());
      (input as unknown as import("node:events").EventEmitter).on(
        "keypress",
        (_str: string, key: { name?: string } | undefined) => {
          if (key?.name === "escape") this.onEscapeKey();
        },
      );
    } else {
      const emitter = input as unknown as import("node:events").EventEmitter;
      emitter.on("data", (chunk: string | Buffer) => this.onData(chunk.toString()));
      emitter.on("end", () => this.finish());
      emitter.on("close", () => this.finish());
      emitter.on("error", () => this.finish());
    }
  }

  // ---- terminal backend ---------------------------------------------------

  private writeTerminalOutput(text: string, original: (text: string) => void): void {
    const pending = this.pending;
    if (pending === null || pending.opts.mask !== true) {
      original(text);
      return;
    }
    // readline writes:
    //  - the full `prompt + line` on every refresh (cursor already moved to
    //    column 0 and the line cleared by readline itself),
    //  - single characters as they are appended at the end,
    //  - "\r\n" (or "\n") when the line is submitted.
    // Never let the typed characters reach the terminal: redraw the whole line
    // from readline's buffer with every character replaced by a star.
    if (text === "\r\n" || text === "\r" || text === "\n") {
      original(text);
      return;
    }
    if (text.length === 1) {
      this.output.write("*");
      return;
    }
    const line = this.rl?.line ?? "";
    original(pending.prompt + "*".repeat(Math.max(0, line.length)));
  }

  private onTerminalLine(rawLine: string): void {
    // A recalled multi-line history entry is submitted with "\r" between its
    // lines; normalise it back to "\n".
    const line = rawLine.replace(/\r\n?/g, "\n");
    // Lines from one paste arrive in a single tick. Collect the burst and
    // deliver it on the next turn of the event loop as one entry.
    this.burstLines.push(line);
    if (this.burstScheduled) return;
    this.burstScheduled = true;
    setImmediate(() => this.flushBurst());
  }

  private flushBurst(): void {
    this.burstScheduled = false;
    const lines = this.burstLines;
    this.burstLines = [];
    if (lines.length === 0) return;
    const entry = lines.join("\n");
    const pending = this.pending;
    const masked = pending?.opts.mask === true;
    const remember = pending?.opts.remember !== false;
    this.reconcileHistory(lines, entry, masked, remember);
    if (pending !== null) {
      this.pending = null;
      this.turnBusy = true;
      pending.resolve(entry);
      return;
    }
    if (this.tryImmediate(entry)) return;
    this.queued.push(entry);
  }

  /** Keep one history entry per delivered message (readline records each pasted line). */
  private reconcileHistory(lines: string[], entry: string, masked: boolean, remember: boolean): void {
    const history = (this.rl as unknown as { history?: string[] } | null)?.history;
    if (!Array.isArray(history)) return;
    // readline records the newest entry at index 0, with newlines as "\r".
    const recorded = [...lines].reverse().map(toReadlineEntry);
    if (masked || !remember) {
      // Secrets and one-letter confirmations must never end up in in-memory or persisted history.
      for (const line of recorded) {
        const index = history.indexOf(line);
        if (index >= 0) history.splice(index, 1);
      }
      return;
    }
    if (lines.length <= 1) return;
    // A pasted burst: readline recorded each line as its own entry. Replace
    // them with the single entry that was actually delivered.
    const matches = recorded.every((line, index) => history[index] === line);
    if (matches) history.splice(0, lines.length, toReadlineEntry(entry));
  }

  /** Returns true when the key was used up. */
  private onTab(shift: boolean): boolean {
    const rl = this.rl;
    const pending = this.pending;
    if (rl === null || (pending !== null && pending.opts.kind !== "main")) return false;
    if (shift) {
      if (this.onCycleMode === null) return false;
      this.output.write("\n");
      this.onCycleMode();
      if (pending !== null) rl.prompt(true);
      return true;
    }
    if (pending === null) return false;
    const result = this.completer?.(rl.line, rl.cursor) ?? null;
    if (result === null) return false;
    if (result.line !== rl.line) {
      rl.write(null, { ctrl: true, name: "e" });
      rl.write(null, { ctrl: true, name: "u" });
      rl.write(result.line);
      for (let back = result.line.length - (result.cursor ?? result.line.length); back > 0; back--) rl.write(null, { name: "left" });
    }
    if (result.candidates.length > 0) {
      this.output.write("\n" + result.candidates.join("  ") + "\n");
      rl.prompt(true);
    }
    return true;
  }

  private onEscapeKey(): void {
    const pending = this.pending;
    if (pending !== null) {
      if (pending.opts.escape === "cancel") this.cancelPending();
      return;
    }
    this.onEscape?.();
  }

  private onCtrlC(): void {
    const rl = this.rl;
    // First press with text on the line: clear the line instead of exiting.
    if (rl !== null && rl.line.length > 0) {
      rl.write(null, { ctrl: true, name: "u" });
      return;
    }
    if (this.onInterrupt) this.onInterrupt();
    else this.close();
  }

  /** Cancel the question currently waiting (if any) without closing the reader. */
  cancelPending(): void {
    if (this.rl === null) {
      const wake = this.waiting.shift();
      if (wake) wake(null);
      return;
    }
    const pending = this.pending;
    if (pending === null) return;
    this.pending = null;
    const rl = this.rl;
    if (rl.line.length > 0) rl.write(null, { ctrl: true, name: "u" });
    this.output.write("\n");
    pending.resolve(null);
  }

  /** Piped input is a script of later turns, so only lines typed at a terminal are handed over. */
  takeQueued(accept: (line: string) => boolean): string[] {
    const taken: string[] = [];
    if (this.rl === null) return taken;
    while (this.queued.length > 0 && accept(this.queued[0] as string)) taken.push(this.queued.shift() as string);
    return taken;
  }

  private picking: ((key: string) => void) | null = null;

  get canPick(): boolean {
    return this.rl !== null && this.outputIsTTY && TTY_WRITE_SYMBOL !== undefined;
  }

  pick(title: string, items: readonly string[], selected = 0): Promise<number | null> {
    if (!this.canPick || this.closed || this.pending !== null || items.length === 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let index = Math.max(0, Math.min(items.length - 1, selected));
      let drawn = 0;
      const erase = (): void => {
        if (drawn > 0) this.output.write(`\x1b[${drawn}A\r\x1b[J`);
        drawn = 0;
      };
      const draw = (): void => {
        erase();
        const lines = pickerLines(title, items, index, (this.output as NodeJS.WriteStream).columns ?? 80);
        this.output.write(lines.join("\n") + "\n");
        drawn = lines.length;
      };
      const finish = (choice: number | null): void => {
        this.picking = null;
        erase();
        resolve(choice);
      };
      this.picking = (key) => {
        if (key === "return" || key === "enter") finish(index);
        else if (key === "escape" || key === "cancel") finish(null);
        else {
          index = pickerStep(index, key, items.length);
          draw();
        }
      };
      draw();
    });
  }

  /** What has been typed, but not submitted, while no question is waiting. */
  get typedAhead(): string {
    return this.pending === null ? (this.rl?.line ?? "") : "";
  }

  // ---- non-terminal backend ----------------------------------------------

  private onData(chunk: string): void {
    if (this.closed) return;
    this.buffer += chunk;
    let newlineAt: number;
    while ((newlineAt = this.buffer.indexOf("\n")) >= 0) {
      let line = this.buffer.slice(0, newlineAt);
      this.buffer = this.buffer.slice(newlineAt + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.deliver(line);
    }
  }

  private deliver(line: string): void {
    const wake = this.waiting.shift();
    if (wake) {
      this.turnBusy = true;
      wake(line);
      return;
    }
    if (this.tryImmediate(line)) return;
    this.queued.push(line);
  }

  private finish(): void {
    if (this.closed) return;
    this.picking?.("cancel");
    if (!this.terminal && this.buffer.length > 0) {
      const last = this.buffer.replace(/\r$/, "");
      this.buffer = "";
      this.deliver(last);
    }
    this.closed = true;
    const pending = this.pending;
    this.pending = null;
    if (pending !== null) pending.resolve(null);
    while (this.waiting.length > 0) this.waiting.shift()?.(null);
    const waiters = this.closeWaiters;
    this.closeWaiters = [];
    for (const wake of waiters) wake();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /** True when input is a real terminal (line editing, history, masking). */
  get isTerminal(): boolean {
    return this.terminal;
  }

  /** History entries (oldest first, newlines as "\n") collected so far. Empty without a terminal. */
  getHistory(): string[] {
    if (this.rl === null) return [];
    const history = (this.rl as unknown as { history?: string[] }).history ?? [];
    return [...history].reverse().map(fromReadlineEntry);
  }

  /** Resolves true when the reader closes before the timeout, false otherwise. */
  waitClosed(timeoutMs: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
      this.closeWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /** Ask one question. Resolves `null` on EOF (or Esc cancel) once queued lines are exhausted. */
  question(prompt: string, opts: QuestionOptions = {}): Promise<string | null> {
    if (this.rl !== null) return this.questionWithReadline(prompt, opts);

    if (this.outputIsTTY) this.output.write(prompt);
    const next = this.queued.shift();
    if (next !== undefined) {
      this.turnBusy = true;
      return Promise.resolve(next);
    }
    if (this.closed) return Promise.resolve(null);
    const kind = opts.kind ?? "main";
    if (kind === "main" || kind === "continuation") this.turnBusy = false;
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  private questionWithReadline(prompt: string, opts: QuestionOptions): Promise<string | null> {
    const rl = this.rl;
    // A message typed ahead is for Claude: it never answers an approval or another question.
    const kind = opts.kind ?? "main";
    const gate = kind === "approval" || kind === "write-approval" || kind === "ask" || kind === "confirm";
    const queuedLine = gate ? undefined : this.queued.shift();
    if (queuedLine !== undefined) {
      // Echo a queued line (e.g. pasted ahead of time) as if it had been typed.
      const shown = opts.mask === true ? "*".repeat(queuedLine.replace(/\n/g, "").length) : queuedLine;
      this.output.write(`${prompt}${shown}\n`);
      this.turnBusy = true;
      return Promise.resolve(queuedLine);
    }
    if (this.closed || rl === null) return Promise.resolve(null);
    if (this.pending !== null) {
      return Promise.reject(new Error("LineReader.question() called while another question is pending"));
    }
    // A half-typed message must not become part of an approval's answer: set it
    // aside and put it back once the question is answered.
    let draft = "";
    if (gate && rl.line.length > 0) {
      draft = rl.line;
      rl.write(null, { ctrl: true, name: "e" });
      rl.write(null, { ctrl: true, name: "u" });
    }
    return new Promise((done) => {
      const resolve = (line: string | null): void => {
        done(line);
        if (draft.length > 0 && !this.closed) rl.write(draft);
      };
      if (kind === "main" || kind === "continuation") this.turnBusy = false;
      this.pending = { resolve, opts, prompt };
      rl.setPrompt(prompt);
      rl.prompt();
    });
  }

  close(): void {
    if (this.closed) return;
    if (this.rl !== null) {
      this.rl.close();
    } else {
      this.finish();
      // Let the process exit if stdin is an open pipe that nobody is writing to.
      (this.input as NodeJS.ReadStream).pause?.();
    }
  }
}
