import assert from "node:assert/strict";
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  clearConfig,
  getConfigPaths,
  loadConfig,
  loadHistory,
  resolveCookie,
  saveAccount,
  saveActiveAccount,
  saveConfigCookie,
  saveHistory,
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

describe("resolveCookie", () => {
  it("returns null without any credential", () => {
    assert.equal(resolveCookie({}, null), null);
    assert.equal(resolveCookie({ CLAUDE_COOKIE: "cf_clearance=abc" }, null), null);
    assert.equal(resolveCookie({}, {}), null);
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

  it("prefers environment variables over the saved config", () => {
    const cred = resolveCookie({ CLAUDE_SESSION_KEY: "env-key" }, { sessionKey: "file-key" });
    assert.equal(cred?.source, "env:CLAUDE_SESSION_KEY");
    assert.equal(cred?.sessionKey, "env-key");
  });

  it("falls back to the saved config (sessionKey or cookie field)", () => {
    const a = resolveCookie({}, { sessionKey: "file-key" });
    assert.deepEqual(a, { cookie: "sessionKey=file-key", source: "config", sessionKey: "file-key" });
    const b = resolveCookie({}, { cookie: "sessionKey=sk-ant-sid01-x; __cf_bm=y" });
    assert.equal(b?.sessionKey, "sk-ant-sid01-x");
    assert.match(b?.cookie ?? "", /sessionKey=sk-ant-sid01-x/);
    assert.match(b?.cookie ?? "", /__cf_bm=y/);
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

  it("saves only the sessionKey value and loads it back", async () => {
    const home = path.join(tmp, "roundtrip");
    const paths = getConfigPaths({ RAPTOR_HOME: home });
    await saveConfigCookie(paths, "sessionKey=sk-ant-sid01-rotated; __cf_bm=zzz");

    const raw = JSON.parse(await fsp.readFile(paths.file, "utf8")) as Record<string, unknown>;
    assert.deepEqual(raw, { sessionKey: "sk-ant-sid01-rotated" });

    const stored = await loadConfig(paths);
    assert.deepEqual(stored, { sessionKey: "sk-ant-sid01-rotated" });
    const cred = resolveCookie({}, stored);
    assert.equal(cred?.sessionKey, "sk-ant-sid01-rotated");
  });

  it("refuses to save a cookie without a sessionKey", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "nokey") });
    await assert.rejects(saveConfigCookie(paths, "cf_clearance=abc"), /no sessionKey/i);
  });

  it("clearConfig removes the saved session (and tolerates a missing file)", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "logout") });
    await saveConfigCookie(paths, "sessionKey=sk-ant-sid01-keep");
    assert.deepEqual(await loadConfig(paths), { sessionKey: "sk-ant-sid01-keep" });

    assert.equal(await clearConfig(paths), true);
    assert.equal(await loadConfig(paths), null);
    assert.equal(existsSync(paths.file), false);
    assert.equal(await clearConfig(paths), false);
  });

  it("serializes concurrent updates from parallel sessions without losing accounts or the default key", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(tmp, "parallel") });
    await saveConfigCookie(paths, "sessionKey=sk-ant-sid01-default");
    const names = Array.from({ length: 12 }, (_, i) => "acct" + i);
    await saveAccount(paths, "acct3", "sk-ant-sid01-key-3");
    await Promise.all([
      ...names.map((n, i) => saveAccount(paths, n, "sk-ant-sid01-key-" + i)),
      saveActiveAccount(paths, "acct3"),
      saveConfigCookie(paths, "sessionKey=sk-ant-sid01-rotated"),
    ]);

    const stored = await loadConfig(paths);
    assert.equal(stored?.sessionKey, "sk-ant-sid01-rotated");
    assert.equal(stored?.activeAccount, "acct3");
    for (const [i, name] of names.entries()) {
      assert.equal(stored?.accounts?.[name], "sk-ant-sid01-key-" + i);
    }
    assert.equal(existsSync(paths.file + ".lock"), false, "the lock file is cleaned up");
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
