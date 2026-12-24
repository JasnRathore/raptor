import { folderKey } from "./bridge";

export interface DesktopDraftChat {
  sessionId: string | null;
  saved: boolean;
  workspace: string;
}

const PREFIX = "draft:";

/** Saved sessions are keyed by id; unsaved chats are keyed by normalized workspace folder. */
export function desktopDraftKey({ sessionId, saved, workspace }: DesktopDraftChat): string {
  if (saved && sessionId) return sessionId;
  return "new:" + folderKey(workspace);
}

export function readDesktopDraft(key: string): string {
  try {
    return localStorage.getItem(PREFIX + key) ?? "";
  } catch {
    return "";
  }
}

export function writeDesktopDraft(key: string, text: string): void {
  try {
    if (text.trim().length === 0) localStorage.removeItem(PREFIX + key);
    else localStorage.setItem(PREFIX + key, text);
  } catch {
    /* storage is optional */
  }
}

export function moveDesktopDraft(fromKey: string, toKey: string): void {
  if (fromKey === toKey) return;
  const text = readDesktopDraft(fromKey);
  if (text.length === 0) return;
  writeDesktopDraft(toKey, text);
  writeDesktopDraft(fromKey, "");
}
