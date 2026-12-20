import { promises as fsp } from "node:fs";
import path from "node:path";

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const SESSION_KEY_RE = /sk-ant-[A-Za-z0-9_-]+/g;

/**
 * Make a recorded stream safe to keep next to the repo: session keys are
 * redacted and every uuid is replaced by a stable placeholder (the same id
 * always maps to the same placeholder across one recorder's files, so message
 * threading still lines up). The result is still a valid SSE stream.
 */
export function sanitizeSse(sse: string, ids: Map<string, string> = new Map()): string {
  return sse.replace(SESSION_KEY_RE, "sk-ant-REDACTED").replace(UUID_RE, (match) => {
    const key = match.toLowerCase();
    let replacement = ids.get(key);
    if (replacement === undefined) {
      replacement = "00000000-0000-4000-8000-" + String(ids.size + 1).padStart(12, "0");
      ids.set(key, replacement);
    }
    return replacement;
  });
}

/** One SSE event in wire format. */
export function formatSseEvent(eventName: string, data: string): string {
  const head = eventName.length > 0 ? "event: " + eventName + "\n" : "";
  return head + data.split("\n").map((line) => "data: " + line).join("\n") + "\n\n";
}

export interface RecordingSink {
  /** Pass this as the client's onRawEvent. */
  push: (eventName: string, data: string) => void;
  /** Write the sanitised stream to disk. Resolves with the file path, or null if there was nothing to write or the write failed. */
  end: () => Promise<string | null>;
}

/**
 * Saves each reply's raw event stream as NNN.sse files (one per request), in a
 * format the fake claude.ai server in the tests can replay through rawSse.
 */
export class StreamRecorder {
  readonly dir: string;
  private seq = 0;
  private readonly ids = new Map<string, string>();
  private readonly stamp = new Date().toISOString().replace(/[:.]/g, "-");

  constructor(dir: string) {
    this.dir = path.resolve(dir);
  }

  begin(): RecordingSink {
    const parts: string[] = [];
    const n = ++this.seq;
    return {
      push: (eventName, data) => {
        parts.push(formatSseEvent(eventName, data));
      },
      end: async () => {
        if (parts.length === 0) return null;
        try {
          await fsp.mkdir(this.dir, { recursive: true });
          const file = path.join(this.dir, this.stamp + "-" + String(n).padStart(3, "0") + ".sse");
          await fsp.writeFile(file, sanitizeSse(parts.join(""), this.ids), "utf8");
          return file;
        } catch {
          return null;
        }
      },
    };
  }
}
