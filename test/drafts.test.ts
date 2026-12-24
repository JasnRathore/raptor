import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { draftKey, draftStore } from "../src/drafts.js";

const tmpDirs: string[] = [];

after(async () => {
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

describe("drafts", () => {
  it("keys saved chats by session id and unsaved chats by workspace folder", () => {
    assert.equal(draftKey({ sessionId: "20261224-000000-abcd", saved: true, workspace: "/tmp/proj" }), "20261224-000000-abcd");
    const unsaved = draftKey({ sessionId: "20261224-000000-abcd", saved: false, workspace: path.resolve("/tmp/proj") });
    assert.ok(unsaved.startsWith("new:"));
    const noId = draftKey({ sessionId: null, saved: true, workspace: path.resolve("/tmp/proj") });
    assert.equal(noId, unsaved);
  });

  it("persists drafts across store instances and clears on empty or whitespace", async () => {
    const home = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-drafts-"));
    tmpDirs.push(home);
    const store = draftStore(home);
    const key = draftKey({ sessionId: "sess-1", saved: true, workspace: home });

    assert.equal(store.get(key), "");
    store.set(key, "unsent prompt");
    assert.equal(store.get(key), "unsent prompt");

    // A fresh store instance reads the same persisted draft.
    assert.equal(draftStore(home).get(key), "unsent prompt");

    // Whitespace clears the draft file.
    store.set(key, "   \n");
    assert.equal(draftStore(home).get(key), "");
  });
});
