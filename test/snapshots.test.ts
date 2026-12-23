import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { MAX_SNAPSHOT_FILE_BYTES, SnapshotStore, formatSnapshotChange } from "../src/snapshots.js";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const exists = (p: string): Promise<boolean> => fsp.access(p).then(() => true, () => false);
const read = (p: string): Promise<string> => fsp.readFile(p, "utf8");

describe("SnapshotStore (/undo, /redo)", () => {
  let base: string;
  let n = 0;
  before(async () => {
    base = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-snap-"));
  });
  after(async () => {
    await fsp.rm(base, { recursive: true, force: true });
  });

  async function fresh() {
    const dir = path.join(base, "t" + ++n);
    const ws = path.join(dir, "ws");
    const home = path.join(dir, "home");
    await fsp.mkdir(ws, { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    return { ws, home };
  }

  it("undo restores changed and deleted files and removes added files; redo puts them back", async () => {
    const { ws, home } = await fresh();
    await fsp.mkdir(path.join(ws, "sub"));
    await fsp.writeFile(path.join(ws, "a.txt"), "one", "utf8");
    await fsp.writeFile(path.join(ws, "sub", "b.txt"), "two", "utf8");
    const store = await SnapshotStore.open({ workspaceRoot: ws, home });
    assert.equal(await store.capture("start"), true);

    await fsp.writeFile(path.join(ws, "a.txt"), "one changed", "utf8");
    await fsp.rm(path.join(ws, "sub", "b.txt"));
    await fsp.writeFile(path.join(ws, "c.txt"), "new", "utf8");
    await fsp.mkdir(path.join(ws, "newdir"));
    await fsp.writeFile(path.join(ws, "newdir", "x.txt"), "deep", "utf8");
    await sleep(10);
    assert.equal(await store.capture("after"), true);
    assert.equal(store.snapshotCount, 2);
    assert.equal(store.canUndo, true);
    assert.equal(store.canRedo, false);

    const undone = await store.undo();
    assert.equal(undone.ok, true);
    if (undone.ok) {
      assert.equal(undone.filesRestored, 2);
      assert.equal(undone.filesRemoved, 2);
      assert.equal(undone.remainingUndo, 0);
      assert.equal(undone.remainingRedo, 1);
    }
    assert.equal(await read(path.join(ws, "a.txt")), "one");
    assert.equal(await read(path.join(ws, "sub", "b.txt")), "two");
    assert.equal(await exists(path.join(ws, "c.txt")), false);
    assert.equal(await exists(path.join(ws, "newdir", "x.txt")), false);
    assert.equal(await exists(path.join(ws, "newdir")), false, "empty directories created by the turn are removed");
    assert.equal(store.canUndo, false);
    assert.equal(store.canRedo, true);

    const redone = await store.redo();
    assert.equal(redone.ok, true);
    if (redone.ok) {
      assert.equal(redone.filesRestored, 3, "a.txt, c.txt and newdir/x.txt written");
      assert.equal(redone.filesRemoved, 1, "b.txt removed again");
      assert.equal(redone.remainingUndo, 1);
      assert.equal(redone.remainingRedo, 0);
    }
    assert.equal(await read(path.join(ws, "a.txt")), "one changed");
    assert.equal(await read(path.join(ws, "c.txt")), "new");
    assert.equal(await read(path.join(ws, "newdir", "x.txt")), "deep");
    assert.equal(await exists(path.join(ws, "sub", "b.txt")), false);
  });

  it("skips tagged cache folders, even ones an older snapshot recorded", async () => {
    const { ws, home } = await fresh();
    await fsp.mkdir(path.join(ws, "target", "debug"), { recursive: true });
    const built = path.join(ws, "target", "debug", "app.bin");
    await fsp.writeFile(built, "old build", "utf8");
    const store = await SnapshotStore.open({ workspaceRoot: ws, home });
    await store.capture("untagged");
    await fsp.writeFile(path.join(ws, "target", "CACHEDIR.TAG"), "Signature: test", "utf8");
    await fsp.writeFile(built, "new build", "utf8");
    await store.capture("tagged");
    assert.equal((await store.undo()).ok, true);
    assert.equal(await read(built), "new build");
  });

  it("stores a blob again when the saved file cache points at a missing one", async () => {
    const { ws, home } = await fresh();
    await fsp.writeFile(path.join(ws, "a.txt"), "one", "utf8");
    const first = await SnapshotStore.open({ workspaceRoot: ws, home });
    await first.capture("start");
    await fsp.rm(path.join(first.dir, "blobs"), { recursive: true });
    const second = await SnapshotStore.open({ workspaceRoot: ws, home });
    await second.capture("again");
    assert.equal((await fsp.readdir(path.join(second.dir, "blobs"))).length, 1);
  });

  it("steps back one snapshot at a time and forward again", async () => {
    const { ws, home } = await fresh();
    const store = await SnapshotStore.open({ workspaceRoot: ws, home });
    await fsp.writeFile(path.join(ws, "a.txt"), "v0", "utf8");
    await store.capture("s0");
    await sleep(5);
    await fsp.writeFile(path.join(ws, "a.txt"), "v1", "utf8");
    await store.capture("s1");
    await sleep(5);
    await fsp.writeFile(path.join(ws, "a.txt"), "v2", "utf8");
    await store.capture("s2");
    assert.equal(store.snapshotCount, 3);

    assert.equal((await store.undo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "v1");
    assert.equal((await store.undo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "v0");
    const nothing = await store.undo();
    assert.equal(nothing.ok, false);
    assert.equal(nothing.ok ? "" : nothing.message, "Nothing to undo.");
    assert.equal((await store.redo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "v1");
    assert.equal((await store.redo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "v2");
    const noRedo = await store.redo();
    assert.equal(noRedo.ok, false);
    assert.equal(noRedo.ok ? "" : noRedo.message, "Nothing to redo.");
  });

  it("capture is a no-op when nothing changed, and an empty workspace works", async () => {
    const { ws, home } = await fresh();
    const store = await SnapshotStore.open({ workspaceRoot: ws, home });
    assert.equal((await store.undo()).ok, false, "nothing recorded yet");
    assert.equal(await store.capture("empty"), true);
    assert.equal(await store.capture("still empty"), false);
    assert.equal(store.snapshotCount, 1);
    await fsp.writeFile(path.join(ws, "a.txt"), "x", "utf8");
    await sleep(5);
    assert.equal(await store.capture("one file"), true);
    assert.equal((await store.undo()).ok, true);
    assert.equal(await exists(path.join(ws, "a.txt")), false);
    assert.equal((await store.redo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "x");
  });

  it("a new change after an undo discards the redo history", async () => {
    const { ws, home } = await fresh();
    const store = await SnapshotStore.open({ workspaceRoot: ws, home });
    await fsp.writeFile(path.join(ws, "a.txt"), "0", "utf8");
    await store.capture("s0");
    await sleep(5);
    await fsp.writeFile(path.join(ws, "a.txt"), "1", "utf8");
    await store.capture("s1");
    assert.equal((await store.undo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "0");
    assert.equal(store.canRedo, true);
    await sleep(5);
    await fsp.writeFile(path.join(ws, "a.txt"), "2", "utf8");
    assert.equal(await store.capture("s2"), true);
    assert.equal(store.canRedo, false);
    const redo = await store.redo();
    assert.equal(redo.ok, false);
    assert.equal(redo.ok ? "" : redo.message, "Nothing to redo.");
    assert.equal(await read(path.join(ws, "a.txt")), "2");
  });

  it("manual edits made after the last snapshot become their own undo step", async () => {
    const { ws, home } = await fresh();
    const store = await SnapshotStore.open({ workspaceRoot: ws, home });
    await fsp.writeFile(path.join(ws, "a.txt"), "0", "utf8");
    await store.capture("s0");
    await sleep(5);
    await fsp.writeFile(path.join(ws, "a.txt"), "manual", "utf8");
    const undone = await store.undo();
    assert.equal(undone.ok, true);
    if (undone.ok) {
      assert.equal(undone.remainingUndo, 0, "the manual state is recorded before undoing, then we step back to s0");
      assert.equal(undone.remainingRedo, 1);
    }
    assert.equal(await read(path.join(ws, "a.txt")), "0");
    assert.equal((await store.redo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "manual", "nothing is lost");
  });

  it("skips .git, node_modules, links and files over the size cap", async (t) => {
    const { ws, home } = await fresh();
    const outside = path.join(path.dirname(ws), "outside.txt");
    await fsp.writeFile(outside, "outside", "utf8");
    await fsp.mkdir(path.join(ws, ".git"));
    await fsp.mkdir(path.join(ws, "node_modules", "pkg"), { recursive: true });
    await fsp.writeFile(path.join(ws, ".git", "HEAD"), "ref: refs/heads/main", "utf8");
    await fsp.writeFile(path.join(ws, "node_modules", "pkg", "index.js"), "dep", "utf8");
    await fsp.writeFile(path.join(ws, "a.txt"), "one", "utf8");
    const big = Buffer.alloc(MAX_SNAPSHOT_FILE_BYTES + 1, 0x61);
    await fsp.writeFile(path.join(ws, "big.bin"), big);
    let linkOk = true;
    try {
      await fsp.symlink(path.join(ws, "a.txt"), path.join(ws, "link.txt"), "file");
    } catch {
      linkOk = false;
    }
    const store = await SnapshotStore.open({ workspaceRoot: ws, home });
    await store.capture("s0");
    await sleep(5);
    await fsp.writeFile(path.join(ws, ".git", "HEAD"), "changed", "utf8");
    await fsp.writeFile(path.join(ws, "node_modules", "pkg", "index.js"), "changed dep", "utf8");
    await fsp.writeFile(path.join(ws, "big.bin"), "small now", "utf8");
    await fsp.writeFile(path.join(ws, "a.txt"), "two", "utf8");
    await store.capture("s1");
    assert.equal((await store.undo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "one");
    assert.equal(await read(path.join(ws, ".git", "HEAD")), "changed", ".git is untouched");
    assert.equal(await read(path.join(ws, "node_modules", "pkg", "index.js")), "changed dep", "node_modules is untouched");
    assert.equal(await read(path.join(ws, "big.bin")), "small now", "files over the cap are untouched");
    if (linkOk) assert.equal(await read(path.join(ws, "link.txt")), "one");
    else t.diagnostic("symlinks are not available here");
    // The manifest holds only a.txt; big.bin and the link are skipped.
    const state = JSON.parse(await read(path.join(store.dir, "state.json"))) as { snapshots: Array<{ seq: number }> };
    const manifest = JSON.parse(await read(path.join(store.dir, "snapshot-" + state.snapshots[0]!.seq + ".json"))) as {
      files: Record<string, unknown>;
      excluded?: string[];
    };
    assert.deepEqual(Object.keys(manifest.files), ["a.txt"]);
    assert.ok(manifest.excluded?.includes("big.bin"), "oversized files are recorded as excluded");
  });

  it("round-trips binary files byte for byte", async () => {
    const { ws, home } = await fresh();
    const store = await SnapshotStore.open({ workspaceRoot: ws, home });
    const original = Buffer.from([0, 1, 2, 255, 254, 10, 13, 0, 128, 0]);
    await fsp.writeFile(path.join(ws, "data.bin"), original);
    await store.capture("s0");
    await sleep(5);
    await fsp.writeFile(path.join(ws, "data.bin"), Buffer.from([9, 9, 9]));
    await store.capture("s1");
    await store.undo();
    assert.deepEqual(await fsp.readFile(path.join(ws, "data.bin")), original);
  });

  it("reopens saved snapshots in a later run", async () => {
    const { ws, home } = await fresh();
    const first = await SnapshotStore.open({ workspaceRoot: ws, home });
    await fsp.writeFile(path.join(ws, "a.txt"), "0", "utf8");
    await first.capture("s0");
    await sleep(5);
    await fsp.writeFile(path.join(ws, "a.txt"), "1", "utf8");
    await first.capture("s1");

    const second = await SnapshotStore.open({ workspaceRoot: ws, home });
    assert.equal(second.available, true);
    assert.equal(second.snapshotCount, 2);
    assert.equal(second.canUndo, true);
    assert.equal((await second.undo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "0");
    assert.equal((await second.redo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "1");
  });

  it("prunes old snapshots beyond the limit and keeps undo working", async () => {
    const { ws, home } = await fresh();
    const store = await SnapshotStore.open({ workspaceRoot: ws, home, maxSnapshots: 3 });
    await fsp.writeFile(path.join(ws, "a.txt"), "0", "utf8");
    await store.capture("s0");
    for (let i = 1; i <= 4; i++) {
      await sleep(5);
      await fsp.writeFile(path.join(ws, "a.txt"), "v" + i, "utf8");
      await store.capture("s" + i);
    }
    assert.equal(store.snapshotCount, 3, "keeps the three newest states");
    assert.equal(store.cursor, 2);
    assert.equal((await store.undo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "v3");
    assert.equal((await store.undo()).ok, true);
    assert.equal(await read(path.join(ws, "a.txt")), "v2");
    const none = await store.undo();
    assert.equal(none.ok, false);
    assert.equal(none.ok ? "" : none.message, "Nothing to undo.");
  });

  it("reports a damaged state file as unavailable instead of throwing", async () => {
    const { ws, home } = await fresh();
    const store = await SnapshotStore.open({ workspaceRoot: ws, home });
    await fsp.writeFile(path.join(ws, "a.txt"), "x", "utf8");
    await store.capture("s0");
    await fsp.writeFile(path.join(store.dir, "state.json"), "{ not json", "utf8");
    const broken = await SnapshotStore.open({ workspaceRoot: ws, home });
    assert.equal(broken.available, false);
    assert.match(broken.unavailableReason ?? "", /damaged|JSON|Unexpected/i);
    assert.equal(await broken.capture("x"), false);
    const result = await broken.undo();
    assert.equal(result.ok, false);
    assert.match(result.ok ? "" : result.message, /^Undo is unavailable/);
    assert.equal(await broken.redo().then((r) => r.ok), false);
  });

  it("formats results for /undo and /redo", () => {
    assert.equal(
      formatSnapshotChange("Undid the last change", { ok: true, filesRestored: 1, filesRemoved: 0, remainingUndo: 0, remainingRedo: 1 }),
      "Undid the last change (1 file restored). Undo steps left: 0 · redo steps: 1.",
    );
    assert.equal(
      formatSnapshotChange("Redid the last undone change", { ok: true, filesRestored: 0, filesRemoved: 2, remainingUndo: 2, remainingRedo: 0 }),
      "Redid the last undone change (2 files removed). Undo steps left: 2 · redo steps: 0.",
    );
    assert.equal(
      formatSnapshotChange("Undid the last change", { ok: true, filesRestored: 0, filesRemoved: 0, remainingUndo: 1, remainingRedo: 1 }),
      "Undid the last change. Undo steps left: 1 · redo steps: 1.",
    );
    assert.equal(formatSnapshotChange("Undid the last change", { ok: false, message: "Nothing to undo." }), "Nothing to undo.");
  });
});
