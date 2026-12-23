import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./tools/fsutil.js";

/**
 * Workspace snapshots for /undo and /redo.
 *
 * Every snapshot is a manifest of the workspace's files (path, size, sha256)
 * pointed at by the age of content-addressed blobs. Snapshots are taken before
 * and after each interactive turn, so /undo steps back one change at a time
 * (whether raptor or you made it) and /redo steps forward again. Nothing
 * here touches git; it works the same in any directory.
 */

interface FileEntry {
  hash: string;
  size: number;
}

interface Manifest {
  version: 1;
  files: Record<string, FileEntry>;
  /** Files that exist on disk but were not snapshotted (too large, unreadable). Never deleted by a restore. */
  excluded: string[];
}

interface SnapshotMeta {
  seq: number;
  createdAt: number;
  label: string;
}

interface StoreState {
  version: 1;
  cursor: number;
  nextSeq: number;
  snapshots: SnapshotMeta[];
}

export interface SnapshotStoreOptions {
  workspaceRoot: string;
  /** Config home (~/.codemode); snapshots go in <home>/snapshots/<workspace-key>/. */
  home: string;
  /** How many snapshots to keep (oldest dropped). Default 50. */
  maxSnapshots?: number;
}

export interface SnapshotChange {
  /** Files written back from the target snapshot. */
  filesRestored: number;
  /** Files that existed in the newer state but not in the target, and were deleted. */
  filesRemoved: number;
  /** Undo steps still available after this change. */
  remainingUndo: number;
  /** Redo steps still available after this change. */
  remainingRedo: number;
}

export type SnapshotResult = ({ ok: true } & SnapshotChange) | { ok: false; message: string };

export interface CaptureResult {
  ok: boolean;
  changed: boolean;
  message?: string;
}

/** Directories never snapshotted (version control and dependencies). */
const SKIP_DIRS = new Set([".git", "node_modules"]);
/** Marks a regenerable cache folder, such as Cargo's target/ (https://bford.info/cachedir/). */
const CACHE_TAG = "CACHEDIR.TAG";
/** Files bigger than this are left out of snapshots (they are not restored or deleted by undo). */
export const MAX_SNAPSHOT_FILE_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_SNAPSHOTS = 50;

interface CachedStat {
  size: number;
  mtimeMs: number;
  hash: string;
}

function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateState(data: unknown): StoreState | null {
  if (!isRecord(data) || data["version"] !== 1) return null;
  if (!Array.isArray(data["snapshots"])) return null;
  const cursor = data["cursor"];
  const nextSeq = data["nextSeq"];
  if (typeof cursor !== "number" || !Number.isInteger(cursor)) return null;
  if (typeof nextSeq !== "number" || !Number.isInteger(nextSeq) || nextSeq < 1) return null;
  const snapshots: SnapshotMeta[] = [];
  for (const raw of data["snapshots"]) {
    if (!isRecord(raw)) return null;
    const seq = raw["seq"];
    const createdAt = raw["createdAt"];
    const label = raw["label"];
    if (typeof seq !== "number" || !Number.isInteger(seq)) return null;
    if (typeof createdAt !== "number") return null;
    if (typeof label !== "string") return null;
    snapshots.push({ seq, createdAt, label });
  }
  return { version: 1, cursor, nextSeq, snapshots };
}

function validateManifest(data: unknown): Manifest | null {
  if (!isRecord(data) || data["version"] !== 1 || !isRecord(data["files"])) return null;
  const files: Record<string, FileEntry> = {};
  for (const [rel, entry] of Object.entries(data["files"])) {
    if (!isRecord(entry)) return null;
    const hash = entry["hash"];
    const size = entry["size"];
    if (typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) return null;
    if (typeof size !== "number" || !Number.isFinite(size) || size < 0) return null;
    files[rel] = { hash, size };
  }
  const excluded: string[] = [];
  const rawExcluded = data["excluded"];
  if (rawExcluded !== undefined) {
    if (!Array.isArray(rawExcluded)) return null;
    for (const item of rawExcluded) {
      if (typeof item !== "string") return null;
      excluded.push(item);
    }
  }
  return { version: 1, files, excluded };
}

function sameManifest(a: Manifest, b: Manifest): boolean {
  const aKeys = Object.keys(a.files);
  const bKeys = Object.keys(b.files);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const other = b.files[key];
    const mine = a.files[key]!;
    if (other === undefined || other.hash !== mine.hash || other.size !== mine.size) return false;
  }
  if (a.excluded.length !== b.excluded.length) return false;
  const excluded = new Set(a.excluded);
  return b.excluded.every((rel) => excluded.has(rel));
}

/** Resolve a snapshot-relative POSIX path inside the workspace, refusing anything that escapes. */
function safePath(root: string, rel: string): string | null {
  if (rel.length === 0 || rel.includes("\0")) return null;
  const abs = path.resolve(root, ...rel.split("/"));
  const back = path.relative(root, abs);
  if (back === "" || back === ".." || back.startsWith(".." + path.sep) || path.isAbsolute(back)) return null;
  return abs;
}

export class SnapshotStore {
  readonly workspaceRoot: string;
  readonly dir: string;
  private readonly blobsDir: string;
  private readonly statePath: string;
  private readonly maxSnapshots: number;
  private state: StoreState = { version: 1, cursor: -1, nextSeq: 1, snapshots: [] };
  private readonly manifests = new Map<number, Manifest>();
  /** Saved to disk so a new process does not re-read and re-hash every file. */
  private statCache = new Map<string, CachedStat>();
  /** Non-null when the store could not be opened; the reason is shown by /undo. */
  unavailableReason: string | null = null;

  private constructor(workspaceRoot: string, home: string, maxSnapshots: number) {
    this.workspaceRoot = path.resolve(workspaceRoot);
    const key = sha256(this.workspaceRoot.toLowerCase()).slice(0, 16);
    this.dir = path.join(home, "snapshots", key);
    this.blobsDir = path.join(this.dir, "blobs");
    this.statePath = path.join(this.dir, "state.json");
    this.maxSnapshots = Math.max(2, maxSnapshots);
  }

  /** Open (or create) the snapshot store. Never throws: failures make undo/redo unavailable. */
  static async open(opts: SnapshotStoreOptions): Promise<SnapshotStore> {
    const store = new SnapshotStore(opts.workspaceRoot, opts.home, opts.maxSnapshots ?? DEFAULT_MAX_SNAPSHOTS);
    try {
      await fsp.mkdir(store.blobsDir, { recursive: true });
      let raw: string | null = null;
      try {
        raw = await fsp.readFile(store.statePath, "utf8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      if (raw !== null) {
        const parsed = validateState(JSON.parse(raw) as unknown);
        if (parsed === null) throw new Error("its state file is damaged");
        // Drop metadata that points at missing manifests so a half-deleted
        // folder cannot make every later undo fail.
        const kept: SnapshotMeta[] = [];
        let cursor = -1;
        for (let i = 0; i < parsed.snapshots.length; i++) {
          const meta = parsed.snapshots[i]!;
          try {
            await fsp.access(store.manifestPath(meta.seq));
            kept.push(meta);
            if (i <= parsed.cursor) cursor = kept.length - 1;
          } catch {
            /* manifest missing: skip this snapshot */
          }
        }
        store.state = { version: 1, cursor, nextSeq: parsed.nextSeq, snapshots: kept };
      }
      await store.loadStatCache();
    } catch (err) {
      store.unavailableReason = err instanceof Error ? err.message : String(err);
    }
    return store;
  }

  get available(): boolean {
    return this.unavailableReason === null;
  }

  get canUndo(): boolean {
    return this.state.cursor > 0;
  }

  get canRedo(): boolean {
    return this.state.cursor >= 0 && this.state.cursor < this.state.snapshots.length - 1;
  }

  /** Number of snapshots on record. */
  get snapshotCount(): number {
    return this.state.snapshots.length;
  }

  /** Id of the snapshot the workspace currently corresponds to, for restore(). */
  get currentSeq(): number | null {
    return this.state.snapshots[this.state.cursor]?.seq ?? null;
  }

  /** Put the workspace back to a given snapshot. The state before restoring stays reachable with redo(). */
  async restore(seq: number): Promise<SnapshotResult> {
    if (!this.available) return { ok: false, message: "Restore is unavailable: " + (this.unavailableReason ?? "unknown error") };
    const captured = await this.captureDetailed("before rewind");
    if (!captured.ok) return { ok: false, message: "Could not snapshot the workspace first: " + (captured.message ?? "unknown error") };
    const index = this.state.snapshots.findIndex((s) => s.seq === seq);
    const target = index < 0 ? null : await this.loadManifest(seq);
    if (target === null) return { ok: false, message: "That snapshot is no longer stored." };
    try {
      const counts = await this.restoreManifest(target);
      this.state.cursor = index;
      this.statCache.clear();
      await this.saveState();
      return { ok: true, ...counts, remainingUndo: index, remainingRedo: this.state.snapshots.length - 1 - index };
    } catch (err) {
      return { ok: false, message: "Restore failed: " + (err instanceof Error ? err.message : String(err)) };
    }
  }

  /** Index of the snapshot the workspace currently corresponds to (-1 when none). */
  get cursor(): number {
    return this.state.cursor;
  }

  private get statCachePath(): string {
    return path.join(this.dir, "stat-cache.json");
  }

  private async loadStatCache(): Promise<void> {
    try {
      // A cached hash skips writing the blob, so drop entries whose blob was pruned.
      const blobs = new Set(await fsp.readdir(this.blobsDir));
      const rows = JSON.parse(await fsp.readFile(this.statCachePath, "utf8")) as Array<[string, CachedStat]>;
      this.statCache = new Map(rows.filter(([, entry]) => blobs.has(entry.hash)));
    } catch {
      /* missing or damaged: hash everything again */
    }
  }

  private manifestPath(seq: number): string {
    return path.join(this.dir, "snapshot-" + seq + ".json");
  }

  private blobPath(hash: string): string {
    return path.join(this.blobsDir, hash);
  }

  private async loadManifest(seq: number): Promise<Manifest | null> {
    const cached = this.manifests.get(seq);
    if (cached !== undefined) return cached;
    try {
      const parsed = validateManifest(JSON.parse(await fsp.readFile(this.manifestPath(seq), "utf8")) as unknown);
      if (parsed === null) return null;
      this.manifests.set(seq, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  private async saveState(): Promise<void> {
    await writeFileAtomic(this.statePath, JSON.stringify(this.state));
  }

  private async currentManifest(): Promise<Manifest | null> {
    if (this.state.cursor < 0) return null;
    const meta = this.state.snapshots[this.state.cursor];
    if (meta === undefined) return null;
    return this.loadManifest(meta.seq);
  }

  /** Walk the workspace (skipping .git, node_modules, links and very large files). */
  private async scanWorkspace(): Promise<{ manifest: Manifest; cache: Map<string, CachedStat> }> {
    const files: Record<string, FileEntry> = {};
    const excluded: string[] = [];
    const cache = new Map<string, CachedStat>();
    const stack: Array<{ abs: string; rel: string }> = [{ abs: this.workspaceRoot, rel: "" }];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      let entries: import("node:fs").Dirent[];
      try {
        entries = await fsp.readdir(dir.abs, { withFileTypes: true });
      } catch {
        continue;
      }
      // Build output can be gigabytes, and every message would wait while it is read.
      if (dir.rel !== "" && entries.some((entry) => entry.name === CACHE_TAG && entry.isFile())) continue;
      for (const entry of entries) {
        const rel = dir.rel.length === 0 ? entry.name : dir.rel + "/" + entry.name;
        const abs = path.join(dir.abs, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          stack.push({ abs, rel });
          continue;
        }
        if (!entry.isFile()) continue;
        let stat: import("node:fs").Stats;
        try {
          stat = await fsp.stat(abs);
        } catch {
          excluded.push(rel);
          continue;
        }
        if (stat.size > MAX_SNAPSHOT_FILE_BYTES) {
          excluded.push(rel);
          continue;
        }
        const cached = this.statCache.get(rel);
        let hash: string;
        if (cached !== undefined && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
          hash = cached.hash;
        } else {
          let data: Buffer;
          try {
            data = await fsp.readFile(abs);
          } catch {
            excluded.push(rel);
            continue;
          }
          hash = sha256(data);
          const blob = this.blobPath(hash);
          try {
            await fsp.access(blob);
          } catch {
            await writeFileAtomic(blob, data).catch(() => undefined);
          }
        }
        files[rel] = { hash, size: stat.size };
        cache.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs, hash });
      }
    }
    excluded.sort();
    return { manifest: { version: 1, files, excluded }, cache };
  }

  private async captureDetailed(label: string): Promise<CaptureResult> {
    if (!this.available) return { ok: false, changed: false, message: this.unavailableReason ?? "unavailable" };
    try {
      const { manifest, cache } = await this.scanWorkspace();
      this.statCache = cache;
      // Best-effort: without it the next process is only slower.
      await writeFileAtomic(this.statCachePath, JSON.stringify([...cache])).catch(() => undefined);
      const current = await this.currentManifest();
      if (current !== null && sameManifest(current, manifest)) return { ok: true, changed: false };

      // A new state invalidates anything that was undone.
      let droppedAny = false;
      if (this.state.cursor < this.state.snapshots.length - 1) {
        const dropped = this.state.snapshots.splice(this.state.cursor + 1);
        droppedAny = droppedAny || dropped.length > 0;
        for (const meta of dropped) {
          this.manifests.delete(meta.seq);
          await fsp.rm(this.manifestPath(meta.seq), { force: true }).catch(() => undefined);
        }
      }

      const seq = this.state.nextSeq++;
      await writeFileAtomic(this.manifestPath(seq), JSON.stringify(manifest));
      this.manifests.set(seq, manifest);
      this.state.snapshots.push({ seq, createdAt: Date.now(), label });
      this.state.cursor = this.state.snapshots.length - 1;

      if (this.state.snapshots.length > this.maxSnapshots) {
        const overflow = this.state.snapshots.length - this.maxSnapshots;
        const dropped = this.state.snapshots.splice(0, overflow);
        droppedAny = true;
        this.state.cursor -= overflow;
        for (const meta of dropped) {
          this.manifests.delete(meta.seq);
          await fsp.rm(this.manifestPath(meta.seq), { force: true }).catch(() => undefined);
        }
      }
      await this.saveState();
      if (droppedAny) await this.pruneBlobs();
      return { ok: true, changed: true };
    } catch (err) {
      return { ok: false, changed: false, message: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Record the workspace as a new snapshot if it differs from the current one. Never throws. */
  async capture(label: string): Promise<boolean> {
    const result = await this.captureDetailed(label);
    return result.ok && result.changed;
  }

  /** Delete blobs no remaining snapshot references. */
  private async pruneBlobs(): Promise<void> {
    try {
      const used = new Set<string>();
      for (const meta of this.state.snapshots) {
        const manifest = await this.loadManifest(meta.seq);
        if (manifest === null) return; // something is missing: keep every blob
        for (const entry of Object.values(manifest.files)) used.add(entry.hash);
      }
      for (const name of await fsp.readdir(this.blobsDir)) {
        if (!used.has(name)) await fsp.rm(path.join(this.blobsDir, name), { force: true }).catch(() => undefined);
      }
    } catch {
      /* pruning is best-effort */
    }
  }

  private async inCacheDir(rel: string): Promise<boolean> {
    const parts = rel.split("/").slice(0, -1);
    for (let depth = parts.length; depth > 0; depth--) {
      try {
        await fsp.access(path.join(this.workspaceRoot, ...parts.slice(0, depth), CACHE_TAG));
        return true;
      } catch {
        /* not tagged */
      }
    }
    return false;
  }

  private async restoreManifest(target: Manifest): Promise<{ filesRestored: number; filesRemoved: number }> {
    const current = await this.currentManifest();
    const root = this.workspaceRoot;
    const targetExcluded = new Set(target.excluded);
    let filesRemoved = 0;
    if (current !== null) {
      for (const rel of Object.keys(current.files)) {
        if (rel in target.files || targetExcluded.has(rel)) continue;
        const abs = safePath(root, rel);
        if (abs === null) continue;
        try {
          const stat = await fsp.lstat(abs);
          if (stat.isSymbolicLink()) {
            await fsp.rm(abs, { force: true });
          } else if (stat.isFile()) {
            await fsp.rm(abs, { force: true });
          } else {
            continue;
          }
          filesRemoved++;
          await this.removeEmptyParents(path.dirname(abs));
        } catch {
          /* already gone or not removable */
        }
      }
    }
    let filesRestored = 0;
    for (const [rel, entry] of Object.entries(target.files)) {
      const existing = current?.files[rel];
      if (existing !== undefined && existing.hash === entry.hash) continue;
      const abs = safePath(root, rel);
      // Snapshots taken before cache folders were skipped still list their files.
      if (abs === null || (await this.inCacheDir(rel))) continue;
      let data: Buffer;
      try {
        data = await fsp.readFile(this.blobPath(entry.hash));
      } catch {
        throw new Error("a snapshot file is missing (" + rel + "); its stored copy is gone");
      }
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await writeFileAtomic(abs, data);
      filesRestored++;
    }
    return { filesRestored, filesRemoved };
  }

  /** Remove directories left empty by a restore, stopping at the workspace root. */
  private async removeEmptyParents(start: string): Promise<void> {
    let dir = start;
    for (;;) {
      if (dir === this.workspaceRoot || dir.length <= this.workspaceRoot.length) return;
      const rel = path.relative(this.workspaceRoot, dir);
      if (rel === "" || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) return;
      try {
        const stat = await fsp.lstat(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return;
        await fsp.rmdir(dir);
      } catch {
        return;
      }
      dir = path.dirname(dir);
    }
  }

  /** Step back one snapshot. First records any workspace changes made since the last snapshot. */
  async undo(): Promise<SnapshotResult> {
    if (!this.available) return { ok: false, message: "Undo is unavailable: " + (this.unavailableReason ?? "unknown error") };
    if (this.state.snapshots.length === 0) return { ok: false, message: "Nothing to undo." };
    const captured = await this.captureDetailed("before undo");
    if (!captured.ok) return { ok: false, message: "Could not snapshot the workspace before undoing: " + (captured.message ?? "unknown error") };
    if (this.state.cursor <= 0) return { ok: false, message: "Nothing to undo." };
    const targetMeta = this.state.snapshots[this.state.cursor - 1]!;
    const target = await this.loadManifest(targetMeta.seq);
    if (target === null) return { ok: false, message: "Could not read the previous snapshot." };
    try {
      const counts = await this.restoreManifest(target);
      this.state.cursor -= 1;
      this.statCache.clear();
      await this.saveState();
      return {
        ok: true,
        ...counts,
        remainingUndo: this.state.cursor,
        remainingRedo: this.state.snapshots.length - 1 - this.state.cursor,
      };
    } catch (err) {
      return { ok: false, message: "Undo failed: " + (err instanceof Error ? err.message : String(err)) };
    }
  }

  /** Step forward to the state that was undone. First records any workspace changes made since the last snapshot. */
  async redo(): Promise<SnapshotResult> {
    if (!this.available) return { ok: false, message: "Redo is unavailable: " + (this.unavailableReason ?? "unknown error") };
    if (!this.canRedo) return { ok: false, message: "Nothing to redo." };
    const captured = await this.captureDetailed("before redo");
    if (!captured.ok) return { ok: false, message: "Could not snapshot the workspace before redoing: " + (captured.message ?? "unknown error") };
    if (!this.canRedo) {
      return { ok: false, message: "Nothing to redo: the workspace changed after the undo, so the redo history was cleared." };
    }
    const targetMeta = this.state.snapshots[this.state.cursor + 1]!;
    const target = await this.loadManifest(targetMeta.seq);
    if (target === null) return { ok: false, message: "Could not read the next snapshot." };
    try {
      const counts = await this.restoreManifest(target);
      this.state.cursor += 1;
      this.statCache.clear();
      await this.saveState();
      return {
        ok: true,
        ...counts,
        remainingUndo: this.state.cursor,
        remainingRedo: this.state.snapshots.length - 1 - this.state.cursor,
      };
    } catch (err) {
      return { ok: false, message: "Redo failed: " + (err instanceof Error ? err.message : String(err)) };
    }
  }
}

/** One-line summary for /undo and /redo output. */
export function formatSnapshotChange(verb: string, result: SnapshotResult): string {
  if (!result.ok) return result.message;
  const parts: string[] = [];
  if (result.filesRestored > 0) parts.push(result.filesRestored + " file" + (result.filesRestored === 1 ? "" : "s") + " restored");
  if (result.filesRemoved > 0) parts.push(result.filesRemoved + " file" + (result.filesRemoved === 1 ? "" : "s") + " removed");
  const detail = parts.length > 0 ? " (" + parts.join(", ") + ")" : "";
  return (
    verb + detail + ". Undo steps left: " + result.remainingUndo + " · redo steps: " + result.remainingRedo + "."
  );
}
