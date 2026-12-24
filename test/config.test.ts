import assert from "node:assert/strict";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  clearConfig,
  DEFAULT_AUTO_SETTLE_DAYS,
  getConfigPaths,
  isValidAccountName,
  loadConfig,
  loadHistory,
  loadOrCreateInstallIdentity,
  loadSessionSettings,
  locationFilePath,
  readLocationSettings,
  resetDataHome,
  resolveCookie,
  saveAccount,
  saveAccountIfCurrent,
  saveActiveAccount,
  saveHistory,
  saveLocationPaths,
  saveSessionSettings,
  setDataHome,
  uniqueAccountName,
} from "../src/config.js";

describe("config paths", () => {
  it("defaults to ~/.raptor/config.json", () => {
    const paths = getConfigPaths({}, path.join(os.tmpdir(), "raptor-no-such-user"));
    assert.equal(paths.home, path.join(os.tmpdir(), "raptor-no-such-user", ".raptor"));
    assert.equal(paths.file, path.join(os.tmpdir(), "raptor-no-such-user", ".raptor", "config.json"));
    assert.equal(paths.historyFile, path.join(os.tmpdir(), "raptor-no-such-user", ".raptor", "history"));
  });

  it("honours RAPTOR_HOME", () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(os.tmpdir(), "cm-home") });
    assert.equal(paths.file, path.join(path.resolve(os.tmpdir(), "cm-home"), "config.json"));
  });
});

describe("account names", () => {
  it("rejects the reserved old sentinel and picks unique real names", () => {
    assert.equal(isValidAccountName("work"), true);
    assert.equal(isValidAccountName("a.b_c-1"), true);
    assert.equal(isValidAccountName("default"), false);
    assert.equal(isValidAccountName("Default"), false);
    assert.equal(isValidAccountName("bad name"), false);
    assert.equal(isValidAccountName("-leading"), false);
    assert.equal(isValidAccountName("x".repeat(33)), false);
    assert.equal(uniqueAccountName({}), "main");
    assert.equal(uniqueAccountName({ main: "x" }), "main-2");
    assert.equal(uniqueAccountName({ main: "x", "main-2": "y" }), "main-3");
  });
});

describe("resolveCookie", () => {
  it("returns null without any credential", () => {
    assert.equal(resolveCookie({}, null), null);
    assert.equal(resolveCookie({ CLAUDE_COOKIE: "cf_clearance=abc" }, null), null);
    assert.equal(resolveCookie({}, {}), null);
    assert.equal(resolveCookie({}, { accounts: { main: "file-key" } }), null, "no implicit default account");
    assert.equal(resolveCookie({}, { accounts: { main: "file-key" }, activeAccount: "missing" }), null);
  });

  it("accepts a bare sessionKey, sessionKey=..., and a full Cookie header", () => {
    const a = resolveCookie({ CLAUDE_SESSION_KEY: "sk-ant-sid01-abc" }, null);
    assert.deepEqual(a, {
      cookie: "sessionKey=sk-ant-sid01-abc",
      source: "env:CLAUDE_SESSION_KEY",
      sessionKey: "sk-ant-sid01-abc",
    });
    const b = resolveCookie({ CLAUDE_SESSION_KEY: "sessionKey=sk-ant-sid01-abc" }, null);
    assert.equal(b?.cookie, "sessionKey=sk-ant-sid01-abc");
    const c = resolveCookie({ CLAUDE_SESSION_KEY: "Cookie: sessionKey=sk-ant-sid01-abc; __cf_bm=x" }, null);
    assert.equal(c?.cookie, "sessionKey=sk-ant-sid01-abc; __cf_bm=x");
  });

  it("merges CLAUDE_COOKIE with CLAUDE_SESSION_KEY, letting the session key win", () => {
    const cred = resolveCookie(
      { CLAUDE_COOKIE: "cf_clearance=cf1; sessionKey=old", CLAUDE_SESSION_KEY: "new" },
      null,
    );
    assert.equal(cred?.source, "env:CLAUDE_SESSION_KEY");
    assert.equal(cred?.sessionKey, "new");
    assert.equal(cred?.cookie, "cf_clearance=cf1; sessionKey=new");
  });

  it("uses CLAUDE_COOKIE alone when it contains the sessionKey", () => {
    const cred = resolveCookie({ CLAUDE_COOKIE: "cf_clearance=cf1; sessionKey=abc" }, null);
    assert.equal(cred?.source, "env:CLAUDE_COOKIE");
    assert.equal(cred?.cookie, "cf_clearance=cf1; sessionKey=abc");
  });

  it("prefers environment variables over the saved active account", () => {
    const cred = resolveCookie(
      { CLAUDE_SESSION_KEY: "env-key" },
      { accounts: { main: "file-key" }, activeAccount: "main" },
    );
    assert.equal(cred?.source, "env:CLAUDE_SESSION_KEY");
    assert.equal(cred?.sessionKey, "env-key");
  });

  it("falls back to the saved active named account", () => {
    const a = resolveCookie({}, { accounts: { main: "file-key", work: "other-key" }, activeAccount: "work" });
    assert.deepEqual(a, { cookie: "sessionKey=other-key", source: "config", sessionKey: "other-key" });
  });
});

describe("config file", () => {
  let tmp: string;

  before(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-config-"));
  });

  after(async () => {
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  it("loadConfig returns null for a missing or malformed file", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "missing") });
    assert.equal(await loadConfig(paths), null);

    const badHome = path.join(tmp, "bad");
    await fsp.mkdir(badHome, { recursive: true });
    await fsp.writeFile(path.join(badHome, "config.json"), "not json", "utf8");
    assert.equal(await loadConfig(getConfigPaths({ RAPTOR_HOME: badHome })), null);
  });

  it("saves only the sessionKey value under a named account and loads it back", async () => {
    const home = path.join(tmp, "roundtrip");
    const paths = getConfigPaths({ RAPTOR_HOME: home });
    await saveAccount(paths, "main", "sessionKey=sk-ant-sid01-rotated; __cf_bm=zzz");

    const raw = JSON.parse(await fsp.readFile(paths.file, "utf8")) as Record<string, unknown>;
    assert.deepEqual(raw, { accounts: { main: "sk-ant-sid01-rotated" } });

    await saveActiveAccount(paths, "main");
    const stored = await loadConfig(paths);
    assert.deepEqual(stored, { accounts: { main: "sk-ant-sid01-rotated" }, activeAccount: "main" });
    const cred = resolveCookie({}, stored);
    assert.equal(cred?.sessionKey, "sk-ant-sid01-rotated");
  });

  it("rejects bad and reserved account names and empty keys", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "bad-names") });
    await assert.rejects(saveAccount(paths, "default", "sk-ant-sid01-x"));
    await assert.rejects(saveAccount(paths, "Default", "sk-ant-sid01-x"));
    await assert.rejects(saveAccount(paths, "has space", "sk-ant-sid01-x"));
    await assert.rejects(saveAccount(paths, "ok", "cf_clearance=abc"), /no sessionKey/i);
  });

  it("loads default settling settings and saves custom values without disturbing accounts", async () => {
    const home = path.join(tmp, "settling");
    const paths = getConfigPaths({ RAPTOR_HOME: home });
    assert.deepEqual(await loadSessionSettings(paths), { autoSettleDays: DEFAULT_AUTO_SETTLE_DAYS });
    assert.equal(DEFAULT_AUTO_SETTLE_DAYS, 7);

    await saveAccount(paths, "main", "sessionKey=sk-ant-sid01-settings");
    assert.deepEqual(await saveSessionSettings(paths, { autoSettleDays: 14 }), { autoSettleDays: 14 });
    assert.deepEqual(await loadSessionSettings(paths), { autoSettleDays: 14 });
    assert.deepEqual(await loadConfig(paths), {
      accounts: { main: "sk-ant-sid01-settings" },
      sessionSettings: { autoSettleDays: 14 },
    });

    await saveSessionSettings(paths, { autoSettleDays: 0 });
    assert.deepEqual(await loadSessionSettings(paths), { autoSettleDays: 0 });
    await assert.rejects(saveSessionSettings(paths, { autoSettleDays: -1 }), /Auto-settle days/);
    await assert.rejects(saveSessionSettings(paths, { autoSettleDays: 5000 }), /Auto-settle days/);
    await assert.rejects(saveSessionSettings(paths, { autoSettleDays: Number.NaN }), /Auto-settle days/);

    const badHome = path.join(tmp, "settling-bad");
    const badPaths = getConfigPaths({ RAPTOR_HOME: badHome });
    await fsp.mkdir(badHome, { recursive: true });
    await fsp.writeFile(badPaths.file, JSON.stringify({ sessionSettings: { autoSettleDays: "week" } }), "utf8");
    assert.deepEqual(await loadSessionSettings(badPaths), { autoSettleDays: DEFAULT_AUTO_SETTLE_DAYS });
  });

  it("clearConfig removes all saved accounts (and tolerates a missing file)", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "logout") });
    await saveAccount(paths, "main", "sessionKey=sk-ant-sid01-keep");
    assert.deepEqual(await loadConfig(paths), { accounts: { main: "sk-ant-sid01-keep" } });

    assert.equal(await clearConfig(paths), true);
    assert.equal(await loadConfig(paths), null);
    assert.equal(existsSync(paths.file), false);
    assert.equal(await clearConfig(paths), false);
  });

  it("serializes concurrent updates from parallel sessions without losing accounts", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "parallel") });
    await saveAccount(paths, "main", "sk-ant-sid01-main-old");
    const names = Array.from({ length: 12 }, (_, i) => "acct" + i);
    await saveAccount(paths, "acct3", "sk-ant-sid01-key-3");
    await Promise.all([
      ...names.map((n, i) => saveAccount(paths, n, "sk-ant-sid01-key-" + i)),
      saveActiveAccount(paths, "acct3"),
      saveAccountIfCurrent(paths, "main", "sessionKey=sk-ant-sid01-main-rotated", "sk-ant-sid01-main-old"),
    ]);

    const stored = await loadConfig(paths);
    assert.equal(stored?.accounts?.main, "sk-ant-sid01-main-rotated");
    assert.equal(stored?.activeAccount, "acct3");
    for (const [i, name] of names.entries()) {
      assert.equal(stored?.accounts?.[name], "sk-ant-sid01-key-" + i);
    }
    assert.equal(existsSync(paths.file + ".lock"), false, "the lock file is cleaned up");
  });

  it("only saves a rotated key when the slot still holds the key the rotation started from", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "cas") });
    await saveAccount(paths, "main", "sk-ant-sid01-old");
    const first = await saveAccountIfCurrent(paths, "main", "sessionKey=sk-ant-sid01-new-a", "sk-ant-sid01-old");
    assert.deepEqual(first, { saved: true, currentKey: "sk-ant-sid01-new-a", conflict: false });
    const stale = await saveAccountIfCurrent(paths, "main", "sessionKey=sk-ant-sid01-new-b", "sk-ant-sid01-old");
    assert.deepEqual(stale, { saved: false, currentKey: "sk-ant-sid01-new-a", conflict: true });
    assert.equal((await loadConfig(paths))?.accounts?.main, "sk-ant-sid01-new-a");
    const repeat = await saveAccountIfCurrent(paths, "main", "sessionKey=sk-ant-sid01-new-a", "sk-ant-sid01-old");
    assert.deepEqual(repeat, { saved: false, currentKey: "sk-ant-sid01-new-a", conflict: false });

    await saveAccount(paths, "work", "sk-ant-sid01-work-old");
    const acct = await saveAccountIfCurrent(paths, "work", "sessionKey=sk-ant-sid01-work-new", "sk-ant-sid01-work-old");
    assert.deepEqual(acct, { saved: true, currentKey: "sk-ant-sid01-work-new", conflict: false });
    const acctStale = await saveAccountIfCurrent(paths, "work", "sessionKey=sk-ant-sid01-work-other", "sk-ant-sid01-work-old");
    assert.deepEqual(acctStale, { saved: false, currentKey: "sk-ant-sid01-work-new", conflict: true });
    assert.equal((await loadConfig(paths))?.accounts?.work, "sk-ant-sid01-work-new");
  });

  it("migrates a legacy top-level sessionKey to the main named account and persists the new shape", async () => {
    const home = path.join(tmp, "legacy-session");
    const paths = getConfigPaths({ RAPTOR_HOME: home });
    await fsp.mkdir(home, { recursive: true });
    await fsp.writeFile(path.join(home, "config.json"), JSON.stringify({ sessionKey: "sk-ant-sid01-legacy" }), "utf8");

    const stored = await loadConfig(paths);
    assert.deepEqual(stored, { accounts: { main: "sk-ant-sid01-legacy" }, activeAccount: "main" });
    const raw = JSON.parse(await fsp.readFile(paths.file, "utf8")) as Record<string, unknown>;
    assert.deepEqual(raw, { accounts: { main: "sk-ant-sid01-legacy" }, activeAccount: "main" });
    assert.equal(resolveCookie({}, stored)?.sessionKey, "sk-ant-sid01-legacy");
  });

  it("migrates a legacy top-level cookie field", async () => {
    const home = path.join(tmp, "legacy-cookie");
    const paths = getConfigPaths({ RAPTOR_HOME: home });
    await fsp.mkdir(home, { recursive: true });
    await fsp.writeFile(
      path.join(home, "config.json"),
      JSON.stringify({ cookie: "sessionKey=sk-ant-sid01-cookie; __cf_bm=zzz" }),
      "utf8",
    );
    assert.deepEqual(await loadConfig(paths), {
      accounts: { main: "sk-ant-sid01-cookie" },
      activeAccount: "main",
    });
  });

  it("renames an old accounts.default entry and points activeAccount at it", async () => {
    const home = path.join(tmp, "legacy-default-slot");
    const paths = getConfigPaths({ RAPTOR_HOME: home });
    await fsp.mkdir(home, { recursive: true });
    await fsp.writeFile(
      path.join(home, "config.json"),
      JSON.stringify({ accounts: { default: "sk-ant-sid01-def", work: "sk-ant-sid01-work" }, activeAccount: "default" }),
      "utf8",
    );
    assert.deepEqual(await loadConfig(paths), {
      accounts: { main: "sk-ant-sid01-def", work: "sk-ant-sid01-work" },
      activeAccount: "main",
    });
  });

  it("does not duplicate a legacy key shared by accounts.default and the top-level sessionKey", async () => {
    const home = path.join(tmp, "legacy-same-key");
    const paths = getConfigPaths({ RAPTOR_HOME: home });
    await fsp.mkdir(home, { recursive: true });
    await fsp.writeFile(
      path.join(home, "config.json"),
      JSON.stringify({
        sessionKey: "sk-ant-sid01-shared",
        accounts: { default: "sk-ant-sid01-shared" },
        activeAccount: "default",
      }),
      "utf8",
    );
    assert.deepEqual(await loadConfig(paths), {
      accounts: { main: "sk-ant-sid01-shared" },
      activeAccount: "main",
    });
  });

  it("preserves named accounts and activeAccount while migrating a top-level sessionKey", async () => {
    const home = path.join(tmp, "legacy-mixed");
    const paths = getConfigPaths({ RAPTOR_HOME: home });
    await fsp.mkdir(home, { recursive: true });
    await fsp.writeFile(
      path.join(home, "config.json"),
      JSON.stringify({
        sessionKey: "sk-ant-sid01-top",
        accounts: { main: "sk-ant-sid01-named-main", work: "sk-ant-sid01-work" },
        activeAccount: "work",
      }),
      "utf8",
    );
    assert.deepEqual(await loadConfig(paths), {
      accounts: {
        main: "sk-ant-sid01-named-main",
        work: "sk-ant-sid01-work",
        "main-2": "sk-ant-sid01-top",
      },
      activeAccount: "work",
    });
  });

  it("keeps one install identity across loads, independent of the session key", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "identity") });
    const first = await loadOrCreateInstallIdentity(paths);
    const second = await loadOrCreateInstallIdentity(paths);
    assert.deepEqual(second, first);
    assert.match(first.anonymousId, /^claudeai\.v1\.[0-9a-f-]{36}$/);
    assert.match(first.deviceId, /^[0-9a-f-]{36}$/);
    assert.equal(existsSync(paths.identityFile), true);

    await saveAccount(paths, "main", "sessionKey=sk-ant-sid01-rotated");
    assert.deepEqual(await loadOrCreateInstallIdentity(paths), first);
  });
});

describe("REPL history file", () => {
  let tmp: string;

  before(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-history-"));
  });

  after(async () => {
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  it("returns an empty list when the history file is missing or corrupt", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "missing") });
    assert.deepEqual(await loadHistory(paths), []);

    const badHome = path.join(tmp, "garbled");
    await fsp.mkdir(badHome, { recursive: true });
    await fsp.writeFile(path.join(badHome, "history"), "\"unterminated json\n\n\"plain line\"\n", "utf8");
    assert.deepEqual(await loadHistory(getConfigPaths({ RAPTOR_HOME: badHome })), [
      "\"unterminated json",
      "plain line",
    ]);
  });

  it("round-trips single-line and multi-line entries, keeping only the newest", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "roundtrip") });
    const entries = ["first question", "multi\nline\nentry", 'quotes "and" \\ backslashes', "newest"];
    await saveHistory(paths, entries);

    assert.deepEqual(await loadHistory(paths), entries);
    const raw = await fsp.readFile(paths.historyFile, "utf8");
    assert.equal(raw.trim().split("\n").length, entries.length, "one JSON-encoded entry per line");

    assert.deepEqual(await loadHistory(paths, 2), ["quotes \"and\" \\ backslashes", "newest"]);
    await saveHistory(paths, ["a", "b", "c"], 2);
    assert.deepEqual(await loadHistory(paths), ["b", "c"]);
  });

  it("does nothing when there is nothing to save", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "empty") });
    await saveHistory(paths, []);
    assert.equal(existsSync(paths.historyFile), false);
    assert.deepEqual(await loadHistory(paths), []);
  });
});

it("the home folder falls back to ~/.codemode until ~/.raptor exists", async () => {
  const userHome = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-home-"));
  try {
    assert.equal(getConfigPaths({}, userHome).home, path.join(userHome, ".raptor"));
    await fsp.mkdir(path.join(userHome, ".codemode"));
    assert.equal(getConfigPaths({}, userHome).home, path.join(userHome, ".codemode"));
    await fsp.mkdir(path.join(userHome, ".raptor"));
    assert.equal(getConfigPaths({}, userHome).home, path.join(userHome, ".raptor"));
    assert.equal(getConfigPaths({ CODEMODE_HOME: userHome }, userHome).home, userHome);
  } finally {
    await fsp.rm(userHome, { recursive: true, force: true });
  }
});

describe("custom data folder and executable path settings", () => {
  const makeUserHome = async (label: string): Promise<string> =>
    fsp.mkdtemp(path.join(os.tmpdir(), `raptor-location-${label}-`));

  it("reads a saved custom data folder and keeps env and test precedence", async () => {
    const userHome = await makeUserHome("read");
    try {
      const location = locationFilePath(userHome);
      await fsp.writeFile(location, JSON.stringify({ home: "custom-data" }), "utf8");
      const custom = getConfigPaths({}, userHome);
      assert.equal(custom.source, "custom");
      assert.equal(custom.home, path.join(userHome, "custom-data"));
      assert.equal(custom.defaultHome, path.join(userHome, ".raptor"));
      assert.equal(custom.customHome, path.join(userHome, "custom-data"));
      assert.equal(custom.locationFile, location);
      assert.equal(custom.file, path.join(userHome, "custom-data", "config.json"));

      const envHome = path.join(userHome, "env-data");
      const fromEnv = getConfigPaths({ RAPTOR_HOME: envHome }, userHome);
      assert.equal(fromEnv.source, "env");
      assert.equal(fromEnv.home, envHome);
      assert.equal(fromEnv.customHome, path.join(userHome, "custom-data"));

      const hermetic = getConfigPaths({ RAPTOR_TEST: "1" }, userHome);
      assert.equal(hermetic.source, "hermetic");
      assert.equal(hermetic.customHome, path.join(userHome, "custom-data"));
      assert.match(hermetic.home, /raptor-hermetic-/);

      await fsp.writeFile(location, "not json", "utf8");
      assert.equal(getConfigPaths({}, userHome).source, "default");
      await fsp.writeFile(location, JSON.stringify({ home: path.parse(path.resolve(userHome)).root }), "utf8");
      assert.equal(getConfigPaths({}, userHome).source, "default", "a drive root is ignored");
    } finally {
      await fsp.rm(userHome, { recursive: true, force: true });
    }
  });

  it("copies existing data into a new or empty folder and records the pointer", async () => {
    const userHome = await makeUserHome("copy");
    try {
      const defaultHome = path.join(userHome, ".raptor");
      await fsp.mkdir(path.join(defaultHome, "sessions"), { recursive: true });
      await fsp.writeFile(path.join(defaultHome, "config.json"), '{"accounts":{}}', "utf8");
      await fsp.writeFile(path.join(defaultHome, "history"), "entry\n", "utf8");
      await fsp.writeFile(path.join(defaultHome, "config.json.lock"), "123\n", "utf8");
      await fsp.writeFile(path.join(defaultHome, "sessions", "one.jsonl"), "session\n", "utf8");

      const target = path.join(userHome, "custom-data");
      const result = await setDataHome(target, { env: {}, userHome });
      assert.equal(result.source, "custom");
      assert.equal(result.home, target);
      assert.equal(result.previousHome, defaultHome);
      assert.equal(result.migrated, true);
      assert.equal(result.copiedFiles, 3);
      assert.equal(result.destinationHadData, false);
      assert.equal(result.locationFile, locationFilePath(userHome));
      assert.equal(result.configFile, path.join(target, "config.json"));

      assert.equal(await fsp.readFile(path.join(target, "config.json"), "utf8"), '{"accounts":{}}');
      assert.equal(await fsp.readFile(path.join(target, "history"), "utf8"), "entry\n");
      assert.equal(await fsp.readFile(path.join(target, "sessions", "one.jsonl"), "utf8"), "session\n");
      assert.equal(existsSync(path.join(target, "config.json.lock")), false);
      assert.deepEqual(readLocationSettings(userHome), { home: target });
      assert.equal(getConfigPaths({}, userHome).home, target);

      // Switching to a folder that already has data keeps that data untouched.
      const existing = path.join(userHome, "existing-data");
      await fsp.mkdir(existing);
      await fsp.writeFile(path.join(existing, "config.json"), "keep-me", "utf8");
      const second = await setDataHome(existing, { env: {}, userHome });
      assert.equal(second.migrated, false);
      assert.equal(second.copiedFiles, 0);
      assert.equal(second.destinationHadData, true);
      assert.equal(second.home, existing);
      assert.equal(await fsp.readFile(path.join(existing, "config.json"), "utf8"), "keep-me");
      assert.deepEqual(readLocationSettings(userHome), { home: existing });

      // Saving the default folder removes the custom pointer instead of pinning it.
      const back = await setDataHome(defaultHome, { env: {}, userHome });
      assert.equal(back.source, "default");
      assert.equal(back.home, defaultHome);
      assert.deepEqual(readLocationSettings(userHome), {});
      assert.equal(existsSync(locationFilePath(userHome)), false);
    } finally {
      await fsp.rm(userHome, { recursive: true, force: true });
    }
  });

  it("validates data folder targets and refuses to change while an override is active", async () => {
    const userHome = await makeUserHome("validate");
    try {
      const root = path.parse(path.resolve(userHome)).root;
      await assert.rejects(setDataHome("", { env: {}, userHome }), /empty/i);
      await assert.rejects(setDataHome(root, { env: {}, userHome }), /root/i);
      const file = path.join(userHome, "not-a-folder");
      await fsp.writeFile(file, "x", "utf8");
      await assert.rejects(setDataHome(file, { env: {}, userHome }), /not a folder/i);
      await assert.rejects(
        setDataHome(path.join(userHome, "env-blocked"), {
          env: { RAPTOR_HOME: path.join(userHome, "override") },
          userHome,
        }),
        /RAPTOR_HOME\/CODEMODE_HOME is set/i,
      );
      await assert.rejects(
        setDataHome(path.join(userHome, "test-blocked"), { env: { RAPTOR_TEST: "1" }, userHome }),
        /RAPTOR_TEST\/NODE_ENV=test/i,
      );
      await assert.rejects(resetDataHome({ env: { NODE_ENV: "test" }, userHome }), /RAPTOR_TEST\/NODE_ENV=test/i);
    } finally {
      await fsp.rm(userHome, { recursive: true, force: true });
    }
  });

  it("resetDataHome copies a custom folder back only when the default folder is empty", async () => {
    const userHome = await makeUserHome("reset");
    try {
      const defaultHome = path.join(userHome, ".raptor");
      await fsp.mkdir(defaultHome, { recursive: true });
      await fsp.writeFile(path.join(defaultHome, "config.json"), "from-default", "utf8");
      const custom = path.join(userHome, "custom-data");
      await setDataHome(custom, { env: {}, userHome });
      await fsp.rm(defaultHome, { recursive: true, force: true });
      await fsp.writeFile(path.join(custom, "history"), "new-entry\n", "utf8");

      const sinceDefaultRemoved = await resetDataHome({ env: {}, userHome });
      assert.equal(sinceDefaultRemoved.source, "default");
      assert.equal(sinceDefaultRemoved.home, defaultHome);
      assert.equal(sinceDefaultRemoved.previousHome, custom);
      assert.equal(sinceDefaultRemoved.migrated, true);
      assert.equal(sinceDefaultRemoved.copiedFiles, 2);
      assert.equal(await fsp.readFile(path.join(defaultHome, "config.json"), "utf8"), "from-default");
      assert.equal(await fsp.readFile(path.join(defaultHome, "history"), "utf8"), "new-entry\n");
      assert.equal(existsSync(locationFilePath(userHome)), false);

      // When the default folder already has data, reset leaves it alone.
      const custom2 = path.join(userHome, "custom-2");
      await fsp.mkdir(custom2, { recursive: true });
      await fsp.writeFile(path.join(custom2, "config.json"), "from-custom", "utf8");
      await setDataHome(custom2, { env: {}, userHome });
      await fsp.writeFile(path.join(defaultHome, "local.txt"), "keep", "utf8");
      const blocked = await resetDataHome({ env: {}, userHome });
      assert.equal(blocked.source, "default");
      assert.equal(blocked.migrated, false);
      assert.equal(blocked.destinationHadData, true);
      assert.equal(await fsp.readFile(path.join(defaultHome, "config.json"), "utf8"), "from-default");
      assert.equal(await fsp.readFile(path.join(defaultHome, "local.txt"), "utf8"), "keep");
    } finally {
      await fsp.rm(userHome, { recursive: true, force: true });
    }
  });

  it("saves and clears desktop CLI and Node paths alongside the data pointer", async () => {
    const userHome = await makeUserHome("exe");
    try {
      const custom = path.join(userHome, "custom-data");
      await setDataHome(custom, { env: {}, userHome });
      const cliFile = path.join(userHome, "raptor-cli.js");
      const nodeFile = path.join(userHome, "node.exe");
      await fsp.writeFile(cliFile, "// cli\n", "utf8");
      await fsp.writeFile(nodeFile, "node", "utf8");

      const saved = await saveLocationPaths({ cliPath: cliFile, nodePath: nodeFile }, { userHome });
      assert.deepEqual(saved, { home: custom, cliPath: cliFile, nodePath: nodeFile });
      assert.deepEqual(readLocationSettings(userHome), { home: custom, cliPath: cliFile, nodePath: nodeFile });

      const clearedCli = await saveLocationPaths({ cliPath: null }, { userHome });
      assert.deepEqual(clearedCli, { home: custom, nodePath: nodeFile });
      const clearedAll = await saveLocationPaths({ nodePath: "" }, { userHome });
      assert.deepEqual(clearedAll, { home: custom });

      await assert.rejects(saveLocationPaths({ cliPath: path.join(userHome, "missing.js") }, { userHome }), /not found/i);
      await assert.rejects(saveLocationPaths({ nodePath: userHome }, { userHome }), /not a file/i);
      await assert.rejects(saveLocationPaths({ cliPath: path.parse(path.resolve(userHome)).root }, { userHome }), /root/i);
    } finally {
      await fsp.rm(userHome, { recursive: true, force: true });
    }
  });
});
