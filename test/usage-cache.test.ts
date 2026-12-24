import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { WebUsage } from "../src/claude-web.js";
import { getConfigPaths } from "../src/config.js";
import { ACCOUNT_USAGE_TTL_MS, fetchAccountUsage, usageCacheKey } from "../src/usage-cache.js";

const tmpDirs: string[] = [];

after(async () => {
  await Promise.all(tmpDirs.map((dir) => fsp.rm(dir, { recursive: true, force: true })));
});

async function makePaths() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-usage-cache-"));
  tmpDirs.push(home);
  return getConfigPaths({ RAPTOR_HOME: home });
}

function sampleUsage(percent: number): WebUsage {
  return {
    withinLimit: true,
    percent,
    resetsAt: null,
    windows: [{ key: "session", label: "Session", utilizationPercent: percent, resetsAtMs: null }],
  };
}

describe("shared account usage cache", () => {
  it("coalesces concurrent lookups, shares fresh entries, and refreshes after the TTL", async () => {
    const paths = await makePaths();
    const key = "sk-ant-sid01-usage-secret";
    let calls = 0;
    let release!: (usage: WebUsage) => void;
    const deferred = new Promise<WebUsage>((resolve) => {
      release = resolve;
    });
    const fetcher = () => {
      calls += 1;
      return deferred;
    };
    const [a, b] = [fetchAccountUsage(paths, key, fetcher), fetchAccountUsage(paths, key, fetcher)];
    release(sampleUsage(12));
    const results = await Promise.all([a, b]);
    assert.equal(calls, 1, "concurrent callers share one network request");
    assert.equal(results.filter((r) => r.fetched).length, 1);
    assert.equal(results.find((r) => r.cached)?.usage?.percent, 12);

    let laterCalls = 0;
    const shared = await fetchAccountUsage(paths, key, async () => {
      laterCalls += 1;
      return sampleUsage(99);
    });
    assert.equal(laterCalls, 0);
    assert.equal(shared.cached, true);
    assert.equal(shared.fetched, false);
    assert.equal(shared.usage?.percent, 12);

    const refreshed = await fetchAccountUsage(
      paths,
      key,
      async () => {
        laterCalls += 1;
        return sampleUsage(42);
      },
      { now: Date.now() + ACCOUNT_USAGE_TTL_MS + 1_000 },
    );
    assert.equal(laterCalls, 1);
    assert.equal(refreshed.fetched, true);
    assert.equal(refreshed.usage?.percent, 42);

    const raw = await fsp.readFile(path.join(paths.home, "usage-cache.json"), "utf8");
    assert.ok(!raw.includes(key), "raw sessionKey must not be written to the usage cache");
    assert.ok(raw.includes(usageCacheKey(key)));
  });

  it("backs off after failures and keeps the last known usage", async () => {
    const paths = await makePaths();
    const key = "sk-ant-sid01-usage-fail";
    let calls = 0;
    const ok = await fetchAccountUsage(paths, key, async () => {
      calls += 1;
      return sampleUsage(50);
    });
    assert.equal(ok.usage?.percent, 50);

    const failed = await fetchAccountUsage(
      paths,
      key,
      async () => {
        calls += 1;
        throw new Error("usage endpoint unavailable");
      },
      { ttlMs: 0 },
    );
    assert.equal(failed.fetched, true);
    assert.equal(failed.usage?.percent, 50);
    assert.ok(failed.error instanceof Error);

    const backedOff = await fetchAccountUsage(
      paths,
      key,
      async () => {
        calls += 1;
        return sampleUsage(75);
      },
      { ttlMs: 0 },
    );
    assert.equal(calls, 2, "the failure backoff suppresses another request");
    assert.equal(backedOff.cached, true);
    assert.equal(backedOff.fetched, false);
    assert.equal(backedOff.usage?.percent, 50);
  });
});
