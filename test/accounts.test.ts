import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  accountKeyHash,
  checkAccountStatus,
  clearAccountCooldown,
  exportAccountsBundle,
  formatPendingExecNotice,
  importAccountsBundle,
  loadAccountCooldowns,
  partitionCooldownCandidates,
  recordAccountCooldown,
} from "../src/accounts.js";
import { getConfigPaths, loadConfig, saveAccount, saveConfigCookie } from "../src/config.js";
import { startFakeClaude } from "./fake-claude.js";

const tmpDirs: string[] = [];

after(async () => {
  await Promise.all(tmpDirs.map((d) => fsp.rm(d, { recursive: true, force: true })));
});

async function makePaths() {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-accounts-"));
  tmpDirs.push(home);
  return getConfigPaths({ RAPTOR_HOME: home });
}

describe("account cooldown cache", () => {
  it("stores hashed keys, prunes expired entries, and clears on demand", async () => {
    const paths = await makePaths();
    const now = 1_000_000;
    const keyA = "sk-ant-sid01-secret-alpha";
    const keyB = "sk-ant-sid01-secret-beta";

    await recordAccountCooldown(paths, keyA, now + 60_000, now);
    await recordAccountCooldown(paths, keyB, now + 10_000, now);
    await recordAccountCooldown(paths, "sk-ant-sid01-expired", now - 5_000, now);

    const raw = await fsp.readFile(path.join(paths.home, "account-limits.json"), "utf8");
    assert.ok(!raw.includes(keyA), "raw sessionKey must not be written to account-limits.json");
    assert.ok(!raw.includes(keyB), "raw sessionKey must not be written to account-limits.json");

    const loaded = await loadAccountCooldowns(paths, now);
    assert.equal(loaded[accountKeyHash(keyA)], now + 60_000);
    assert.equal(loaded[accountKeyHash(keyB)], now + 10_000);
    assert.equal(Object.keys(loaded).length, 2);

    const split = partitionCooldownCandidates(
      [
        { name: "alpha", key: keyA },
        { name: "beta", key: keyB },
        { name: "gamma", key: "sk-ant-sid01-gamma" },
      ],
      loaded,
      now + 20_000,
    );
    assert.deepEqual(split.ready.map((c) => c.name), ["beta", "gamma"]);
    assert.deepEqual(split.cooling.map((c) => c.name), ["alpha"]);

    await clearAccountCooldown(paths, keyA, now);
    const afterClear = await loadAccountCooldowns(paths, now);
    assert.equal(afterClear[accountKeyHash(keyA)], undefined);
    assert.equal(afterClear[accountKeyHash(keyB)], now + 10_000);
  });

  it("formats singular and plural pending exec notices", () => {
    assert.equal(formatPendingExecNotice(1), "1 exec result kept - send any message or /continue to hand it back to Claude.");
    assert.equal(formatPendingExecNotice(3), "3 exec results kept - send any message or /continue to hand them back to Claude.");
  });

  it("exports and imports accounts with overwrite/skip handling and validation", async () => {
    const src = await makePaths();
    await saveConfigCookie(src, "sk-ant-sid01-default-src");
    await saveAccount(src, "alpha", "sk-ant-sid01-alpha-src");
    await saveAccount(src, "beta", "sk-ant-sid01-beta-src");

    const bundle = await exportAccountsBundle(src, { includeDefault: true });
    assert.equal(bundle.version, 1);
    assert.equal(bundle.defaultSessionKey, "sk-ant-sid01-default-src");
    assert.deepEqual(bundle.accounts, {
      alpha: "sk-ant-sid01-alpha-src",
      beta: "sk-ant-sid01-beta-src",
    });

    const withoutDefault = await exportAccountsBundle(src, { includeDefault: false });
    assert.equal(withoutDefault.defaultSessionKey, undefined);

    const dst = await makePaths();
    await saveAccount(dst, "alpha", "sk-ant-sid01-alpha-existing");

    const skipped = await importAccountsBundle(dst, {
      ...bundle,
      accounts: { ...bundle.accounts, default: "sk-ant-sid01-bad", "bad name": "sk-ant-sid01-nope" },
    }, { overwrite: false, includeDefault: true });
    assert.equal(skipped.imported, 1);
    assert.equal(skipped.updated, 0);
    assert.equal(skipped.skipped, 1);
    assert.equal(skipped.importedDefault, true);
    assert.deepEqual(skipped.invalid.sort(), ["bad name", "default"]);

    const afterSkip = await loadConfig(dst);
    assert.equal(afterSkip?.accounts?.alpha, "sk-ant-sid01-alpha-existing");
    assert.equal(afterSkip?.accounts?.beta, "sk-ant-sid01-beta-src");
    assert.equal(afterSkip?.sessionKey, "sk-ant-sid01-default-src");

    const overwritten = await importAccountsBundle(dst, bundle, { overwrite: true, includeDefault: false });
    assert.equal(overwritten.imported, 0);
    assert.equal(overwritten.updated, 2);
    assert.equal(overwritten.skipped, 0);
    assert.equal((await loadConfig(dst))?.accounts?.alpha, "sk-ant-sid01-alpha-src");
  });

  it("checks whether session keys are valid, invalid, or missing", async () => {
    const paths = await makePaths();
    const fake = await startFakeClaude([], { sessionKeys: ["sk-ant-sid01-good"] });
    try {
      const valid = await checkAccountStatus(paths, "good", "sessionKey=sk-ant-sid01-good", { baseUrl: fake.url });
      assert.equal(valid.status, "valid");
      assert.equal(valid.name, "good");
      assert.ok(valid.email);

      const invalid = await checkAccountStatus(paths, "bad", "sessionKey=sk-ant-sid01-nope", { baseUrl: fake.url });
      assert.equal(invalid.status, "invalid");
      assert.ok(invalid.error);

      const missing = await checkAccountStatus(paths, "empty", null, { baseUrl: fake.url });
      assert.equal(missing.status, "missing");
    } finally {
      await fake.close();
    }
  });
});
