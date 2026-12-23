import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { initialStore, reduceStore, type LiveStore } from "../desktop/src/state.js";

const catalog = (account: string, usagePercent: number | null) => ({
  type: "catalog",
  model: "claude-sonnet-5-5",
  mode: "edit",
  effort: "medium",
  sessionId: null,
  workspace: "/work",
  account,
  usagePercent,
  usage: usagePercent === null
    ? null
    : {
        percent: usagePercent,
        resetsAt: "2026-12-24T00:00:00.000Z",
        windows: [{ key: "five_hour", label: "5-hour limit", utilizationPercent: usagePercent, resetsAtMs: Date.parse("2026-12-24T00:00:00.000Z") }],
      },
  models: [],
  accounts: ["default", "second"],
  sessions: [],
  commands: [],
});

describe("desktop store usage tracking", () => {
  it("shares live usage across sessions and ignores stale catalog snapshots", () => {
    let store: LiveStore = initialStore;
    store = reduceStore(store, { type: "start", key: 1, cwd: "/work" });
    store = reduceStore(store, { type: "bridge", key: 1, event: catalog("default", 54) });
    assert.equal(store.usageByAccount["default"]?.usage.percent, 54);
    assert.equal(store.usageByAccount["default"]?.source, "catalog");

    // A live /usage response reports the account is actually exhausted.
    store = reduceStore(store, {
      type: "bridge",
      key: 1,
      event: {
        type: "response",
        id: 4,
        result: {
          account: "default",
          usage: {
            percent: 100,
            resetsAt: "2026-12-24T00:00:00.000Z",
            windows: [{ key: "five_hour", label: "5-hour limit", utilizationPercent: 100, resetsAtMs: Date.parse("2026-12-24T00:00:00.000Z") }],
          },
        },
      },
    });
    assert.equal(store.usageByAccount["default"]?.usage.percent, 100);
    assert.equal(store.usageByAccount["default"]?.source, "live");

    // A second session (or daemon replay) emitting a stale 54% catalog must not overwrite live 100%.
    store = reduceStore(store, { type: "start", key: 2, cwd: "/work" });
    store = reduceStore(store, { type: "bridge", key: 2, event: catalog("default", 54) });
    assert.equal(store.usageByAccount["default"]?.usage.percent, 100);
    assert.equal(store.usageByAccount["default"]?.source, "live");

    // Switching to another account keeps reports separated per account.
    store = reduceStore(store, { type: "bridge", key: 2, event: catalog("second", 20) });
    assert.equal(store.usageByAccount["default"]?.usage.percent, 100);
    assert.equal(store.usageByAccount["second"]?.usage.percent, 20);
  });

  it("bumps usageEpoch when a session syncs, switches accounts, or finishes a turn", () => {
    let store: LiveStore = initialStore;
    store = reduceStore(store, { type: "start", key: 1, cwd: "/work" });
    const startEpoch = store.usageEpoch;

    store = reduceStore(store, { type: "bridge", key: 1, event: { type: "synced" } });
    assert.equal(store.usageEpoch, startEpoch + 1);

    store = reduceStore(store, { type: "bridge", key: 1, event: catalog("default", 10) });
    assert.equal(store.usageEpoch, startEpoch + 2);

    store = reduceStore(store, { type: "bridge", key: 1, event: { type: "busy" } });
    store = reduceStore(store, { type: "bridge", key: 1, event: { type: "idle" } });
    assert.equal(store.usageEpoch, startEpoch + 3);

    // Same account catalog without a turn change does not churn usageEpoch.
    store = reduceStore(store, { type: "bridge", key: 1, event: catalog("default", 10) });
    assert.equal(store.usageEpoch, startEpoch + 3);
  });

  it("ignores duplicate exit events for an already-ended session", () => {
    let store: LiveStore = initialStore;
    store = reduceStore(store, { type: "start", key: 1, cwd: "/work" });
    store = reduceStore(store, { type: "bridge", key: 1, event: { type: "exit" } });
    const countAfterFirst = store.sessions[1]!.state.items.length;
    store = reduceStore(store, { type: "bridge", key: 1, event: { type: "exit" } });
    assert.equal(store.sessions[1]!.state.items.length, countAfterFirst);
  });
});
