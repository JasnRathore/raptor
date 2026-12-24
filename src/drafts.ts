/**
 * Unsent composer text, one small file per chat, so it survives switching and restarts.
 * Writes are synchronous: a terminal can be closed right after a keystroke.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface DraftStore {
  get(key: string): string;
  /** Empty text removes the draft. Failures are ignored: drafts are best-effort. */
  set(key: string, text: string): void;
}

export interface DraftChat {
  sessionId: string | null;
  /** False until the session has a file, so it cannot be found again by id. */
  saved: boolean;
  workspace: string;
}

/** A saved session is keyed by its id; a chat with nothing saved yet by its folder. */
export function draftKey({ sessionId, saved, workspace }: DraftChat): string {
  if (saved && sessionId) return sessionId;
  const folder = path.resolve(workspace);
  return "new:" + (process.platform === "win32" ? folder.toLowerCase() : folder);
}

export function draftStore(home: string): DraftStore {
  const dir = path.join(home, "drafts");
  const file = (key: string): string => path.join(dir, createHash("sha256").update(key).digest("hex").slice(0, 32) + ".txt");
  return {
    get(key) {
      try {
        return readFileSync(file(key), "utf8");
      } catch {
        return "";
      }
    },
    set(key, text) {
      try {
        if (text.trim().length === 0) {
          rmSync(file(key), { force: true });
          return;
        }
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(file(key), text, { encoding: "utf8", mode: 0o600 });
      } catch {
        /* best effort */
      }
    },
  };
}
