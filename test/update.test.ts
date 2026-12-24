import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { getConfigPaths, loadConfig, saveAccount, saveActiveAccount, saveUpdateUrl } from "../src/config.js";
import {
  DEFAULT_UPDATE_URL,
  checkForUpdate,
  installUpdate,
  loadUpdate,
  parseUpdateManifest,
  resolveUpdateSource,
  runUpdateCommand,
} from "../src/update.js";

interface Route {
  status?: number;
  body: string | Buffer;
  contentType?: string;
}

async function startServer(routes: Record<string, Route>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const route = routes[req.url ?? ""];
    if (!route) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const body = route.body;
    res.writeHead(route.status ?? 200, {
      "content-type": route.contentType ?? (Buffer.isBuffer(body) ? "application/octet-stream" : "application/json"),
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

describe("update source config", () => {
  let root: string;
  before(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-update-test-"));
  });
  after(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it("saves and clears the update URL while preserving accounts", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "source") });
    await saveAccount(paths, "main", "sk-ant-sid01-test");
    await saveActiveAccount(paths, "main");
    await saveUpdateUrl(paths, "https://example.com/raptor/latest.json");
    assert.deepEqual(await loadConfig(paths), {
      accounts: { main: "sk-ant-sid01-test" },
      activeAccount: "main",
      updateUrl: "https://example.com/raptor/latest.json",
    });
    await saveUpdateUrl(paths, null);
    assert.deepEqual(await loadConfig(paths), {
      accounts: { main: "sk-ant-sid01-test" },
      activeAccount: "main",
    });
  });

  it("prefers RAPTOR_UPDATE_URL over the saved source", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "precedence") });
    await saveUpdateUrl(paths, "https://example.com/from-config.json");
    assert.deepEqual(await resolveUpdateSource(paths, {}), {
      url: "https://example.com/from-config.json",
      origin: "config",
    });
    assert.deepEqual(await resolveUpdateSource(paths, { RAPTOR_UPDATE_URL: "https://example.com/from-env.json" }), {
      url: "https://example.com/from-env.json",
      origin: "env",
    });
    assert.deepEqual(await resolveUpdateSource(getConfigPaths({ RAPTOR_HOME: path.join(root, "none") }), {}), {
      url: DEFAULT_UPDATE_URL,
      origin: "default",
    });
    assert.deepEqual(await resolveUpdateSource(getConfigPaths({ RAPTOR_HOME: path.join(root, "none") }), { RAPTOR_UPDATE_URL: "off" }), {
      url: null,
      origin: "env",
    });
  });
});

describe("update manifests and checks", () => {
  let root: string;
  before(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-update-check-"));
  });
  after(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it("parses platform assets, notes and relative URLs", () => {
    const parsed = parseUpdateManifest(
      {
        version: "v0.2.0",
        notes: "Fixes and improvements.",
        publishedAt: "2026-12-24T00:00:00Z",
        cli: { url: "assets/raptor-cli.js", sha256: "A".repeat(64) },
        cliExecutable: {
          windows: { url: "assets/raptor-cli.exe", sha256: "C".repeat(64), size: 789 },
        },
        desktop: {
          windows: { url: "assets/raptor.exe", size: 123 },
          macos: { url: "assets/raptor.dmg" },
          linux: "assets/raptor.AppImage",
        },
        installers: {
          windows: {
            msi: { url: "assets/raptor.msi", sha256: "B".repeat(64), size: 456 },
            nsis: "assets/raptor-setup.exe",
          },
          linux: { appimage: "assets/raptor.AppImage" },
        },
      },
      "https://example.com/releases/latest.json",
      "win32",
    );
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.manifest?.version, "0.2.0");
    assert.equal(parsed.manifest?.notes, "Fixes and improvements.");
    assert.equal(parsed.manifest?.cli?.url, "https://example.com/releases/assets/raptor-cli.js");
    assert.equal(parsed.manifest?.cli?.sha256, "a".repeat(64));
    assert.equal(parsed.manifest?.cliExecutable?.url, "https://example.com/releases/assets/raptor-cli.exe");
    assert.equal(parsed.manifest?.cliExecutable?.sha256, "c".repeat(64));
    assert.equal(parsed.manifest?.cliExecutable?.size, 789);
    assert.equal(
      parseUpdateManifest(
        { version: "1.0.0", cliExecutable: { windows: "raptor-cli.exe" } },
        "https://example.com/latest.json",
        "linux",
      ).manifest?.cliExecutable,
      null,
      "Windows CLI executable is not selected on Linux",
    );
    assert.equal(parsed.manifest?.desktop?.url, "https://example.com/releases/assets/raptor.exe");
    assert.equal(parsed.manifest?.desktop?.size, 123);
    assert.deepEqual(Object.keys(parsed.manifest?.installers ?? {}).sort(), ["msi", "nsis"]);
    assert.equal(parsed.manifest?.installers.msi?.url, "https://example.com/releases/assets/raptor.msi");
    assert.equal(parsed.manifest?.installers.msi?.sha256, "b".repeat(64));
    assert.equal(parsed.manifest?.installers.msi?.size, 456);
    assert.equal(parsed.manifest?.installers.nsis?.url, "https://example.com/releases/assets/raptor-setup.exe");
    assert.equal(
      parseUpdateManifest(
        { version: "1.0.0", installers: { windows: { msi: "raptor.msi" } } },
        "https://example.com/latest.json",
        "linux",
      ).manifest?.installers.msi,
      undefined,
      "Windows installers are not selected on Linux",
    );
    assert.equal(
      parseUpdateManifest({ version: "1.0.0", desktop: { linux: "linux.bin" } }, "https://example.com/latest.json", "linux")
        .manifest?.desktop?.url,
      "https://example.com/linux.bin",
    );
    assert.match(parseUpdateManifest({ version: "not-a-version" }, "https://example.com/latest.json").error ?? "", /version/i);
    assert.match(parseUpdateManifest([], "https://example.com/latest.json").error ?? "", /object/i);
  });

  it("generates a release manifest that includes MSI and NSIS installers", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-manifest-test-"));
    try {
      const assets = path.join(root, "assets");
      await fsp.mkdir(assets);
      const files: Record<string, Buffer> = {
        "raptor-cli.js": Buffer.from("// cli\n"),
        "raptor-windows-x64-cli.exe": Buffer.from("standalone-cli-bytes"),
        "raptor-windows-x64.exe": Buffer.from("exe-bytes"),
        "raptor-windows-x64.msi": Buffer.from("msi-bytes"),
        "raptor-windows-x64-setup.exe": Buffer.from("nsis-bytes"),
      };
      for (const [name, bytes] of Object.entries(files)) await fsp.writeFile(path.join(assets, name), bytes);
      const outFile = path.join(root, "latest.json");
      execFileSync(
        process.execPath,
        [
          path.resolve("scripts/release-manifest.mjs"),
          "v0.3.0",
          "https://github.com/JasnRathore/raptor/releases/download/v0.3.0",
          assets,
          outFile,
        ],
        { env: { ...process.env, RELEASE_NOTES: "Installer release" }, stdio: "pipe" },
      );
      const manifest = JSON.parse(await fsp.readFile(outFile, "utf8")) as {
        version: string;
        notes: string;
        cli: { url: string; sha256: string; size: number; filename: string };
        cliExecutable: { windows: { url: string; filename: string; sha256: string; size: number } };
        desktop: { windows: { url: string; filename: string; size: number } };
        installers: {
          windows: {
            msi: { url: string; filename: string; sha256: string; size: number };
            nsis: { url: string; filename: string; sha256: string; size: number };
          };
        };
      };
      assert.equal(manifest.version, "0.3.0");
      assert.equal(manifest.notes, "Installer release");
      assert.equal(manifest.cliExecutable.windows.url.endsWith("/raptor-windows-x64-cli.exe"), true);
      assert.equal(manifest.cliExecutable.windows.filename, "raptor-windows-x64-cli.exe");
      assert.equal(manifest.cliExecutable.windows.size, files["raptor-windows-x64-cli.exe"]!.length);
      assert.equal(manifest.cliExecutable.windows.sha256, sha256(files["raptor-windows-x64-cli.exe"]!));
      assert.equal(manifest.desktop.windows.url.endsWith("/raptor-windows-x64.exe"), true);
      assert.equal(manifest.installers.windows.msi.filename, "raptor-windows-x64.msi");
      assert.equal(manifest.installers.windows.msi.size, files["raptor-windows-x64.msi"]!.length);
      assert.equal(manifest.installers.windows.msi.sha256, sha256(files["raptor-windows-x64.msi"]!));
      assert.equal(manifest.installers.windows.msi.url.endsWith("/raptor-windows-x64.msi"), true);
      assert.equal(manifest.installers.windows.nsis.filename, "raptor-windows-x64-setup.exe");
      assert.equal(
        manifest.installers.windows.nsis.url.endsWith("/raptor-windows-x64-setup.exe"),
        true,
      );
      assert.equal(manifest.installers.windows.nsis.sha256, sha256(files["raptor-windows-x64-setup.exe"]!));
    } finally {
      await fsp.rm(root, { recursive: true, force: true });
    }
  });

  it("checks a manifest and reports update availability and platform assets", async () => {
    const manifest = JSON.stringify({
      version: "0.2.0",
      notes: "New things",
      publishedAt: "2026-12-24T00:00:00Z",
      cli: { url: "cli.js" },
      cliExecutable: { windows: { url: "raptor-cli.exe" } },
      desktop: { win32: { url: "raptor.exe" }, darwin: { url: "raptor.dmg" } },
      installers: { windows: { msi: "raptor.msi", nsis: "raptor-setup.exe" } },
    });
    const server = await startServer({ "/latest.json": { body: manifest }, "/cli.js": { body: "cli" }, "/raptor.exe": { body: "exe" } });
    try {
      const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "check") });
      await saveUpdateUrl(paths, `${server.url}/latest.json`);
      const result = await checkForUpdate({ currentVersion: "0.1.0", paths, env: {}, platform: "win32" });
      assert.equal(result.configured, true);
      assert.equal(result.updateAvailable, true);
      assert.equal(result.latestVersion, "0.2.0");
      assert.equal(result.notes, "New things");
      assert.equal(result.cliAsset, true);
      assert.equal(result.cliExecutableAsset, true);
      assert.equal(result.desktopAsset, true);
      assert.deepEqual(result.installers, ["msi", "nsis"]);
      assert.equal(result.error, undefined);
      const linux = await checkForUpdate({ currentVersion: "0.1.0", paths, env: {}, platform: "linux" });
      assert.equal(linux.desktopAsset, false, "no Linux desktop asset in this manifest");
      assert.equal(linux.cliExecutableAsset, false, "no Linux standalone CLI asset in this manifest");
      const current = await checkForUpdate({ currentVersion: "0.2.0", paths, env: {}, platform: "win32" });
      assert.equal(current.updateAvailable, false);
      const newer = await checkForUpdate({ currentVersion: "0.3.0", paths, env: {}, platform: "win32" });
      assert.equal(newer.updateAvailable, false);
    } finally {
      await server.close();
    }
  });

  it("reports malformed manifests, HTTP failures and missing sources without throwing", async () => {
    const server = await startServer({
      "/bad.json": { body: "not json" },
      "/version.json": { body: JSON.stringify({ version: "nope" }) },
      "/missing.json": { status: 404, body: JSON.stringify({ error: "gone" }) },
    });
    try {
      const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "errors") });
      const none = await checkForUpdate({ currentVersion: "0.1.0", paths, env: { RAPTOR_UPDATE_URL: "off" } });
      assert.equal(none.configured, false);
      assert.equal(none.updateAvailable, false);
      await saveUpdateUrl(paths, `${server.url}/bad.json`);
      assert.match((await checkForUpdate({ currentVersion: "0.1.0", paths, env: {} })).error ?? "", /valid JSON|not valid/i);
      await saveUpdateUrl(paths, `${server.url}/version.json`);
      assert.match((await checkForUpdate({ currentVersion: "0.1.0", paths, env: {} })).error ?? "", /version/i);
      await saveUpdateUrl(paths, `${server.url}/missing.json`);
      assert.match((await checkForUpdate({ currentVersion: "0.1.0", paths, env: {} })).error ?? "", /HTTP 404/i);
      await saveUpdateUrl(paths, "not a url");
      assert.match((await checkForUpdate({ currentVersion: "0.1.0", paths, env: {} })).error ?? "", /http/i);
      const guarded = await checkForUpdate({
        currentVersion: "0.1.0",
        paths,
        env: { RAPTOR_TEST: "1", RAPTOR_UPDATE_URL: "https://example.com/latest.json" },
      });
      assert.match(guarded.error ?? "", /Refusing to contact/i);
    } finally {
      await server.close();
    }
  });
});

describe("installing updates", () => {
  let root: string;
  before(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-update-install-"));
  });
  after(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it("downloads, verifies and atomically replaces the CLI file", async () => {
    const newCli = Buffer.from("#!/usr/bin/env node\nconsole.log('new CLI');\n", "utf8");
    const manifest = JSON.stringify({
      version: "0.2.0",
      cli: { url: "cli.js", sha256: sha256(newCli), size: newCli.length },
    });
    const server = await startServer({
      "/latest.json": { body: manifest },
      "/cli.js": { body: newCli },
    });
    try {
      const target = path.join(root, "cli.js");
      await fsp.writeFile(target, "old CLI\n", "utf8");
      const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "install-home") });
      await saveUpdateUrl(paths, `${server.url}/latest.json`);
      const loaded = await loadUpdate({ currentVersion: "0.1.0", paths, env: {} });
      assert.ok(loaded.manifest);
      const installed = await installUpdate({
        previousVersion: "0.1.0",
        manifest: loaded.manifest,
        cliTarget: target,
        env: {},
      });
      assert.equal(installed.cliUpdated, true);
      assert.equal(installed.desktopUpdated, false);
      assert.equal(installed.version, "0.2.0");
      assert.deepEqual(await fsp.readFile(target), newCli);
    } finally {
      await server.close();
    }
  });

  it("selects cliExecutable for standalone installs and cli for JavaScript installs", async () => {
    const jsCli = Buffer.from("#!/usr/bin/env node\n// new JavaScript CLI\n", "utf8");
    const exeCli = Buffer.from("MZ-new-standalone-executable", "utf8");
    const manifest = JSON.stringify({
      version: "0.2.0",
      cli: { url: "cli.js", sha256: sha256(jsCli), size: jsCli.length },
      cliExecutable: {
        windows: { url: "raptor-windows-x64-cli.exe", sha256: sha256(exeCli), size: exeCli.length },
      },
    });
    const server = await startServer({
      "/latest.json": { body: manifest },
      "/cli.js": { body: jsCli },
      "/raptor-windows-x64-cli.exe": { body: exeCli },
    });
    try {
      const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "standalone-home") });
      await saveUpdateUrl(paths, `${server.url}/latest.json`);
      const loaded = await loadUpdate({ currentVersion: "0.1.0", paths, env: {}, platform: "win32" });
      assert.ok(loaded.manifest);
      assert.equal(loaded.result.cliExecutableAsset, true);

      const exeTarget = path.join(root, "installed-raptor-cli.exe");
      await fsp.writeFile(exeTarget, "old executable\n", "utf8");
      const standalone = await installUpdate({
        previousVersion: "0.1.0",
        manifest: loaded.manifest,
        standalone: true,
        cliTarget: exeTarget,
        platform: "win32",
        env: {},
      });
      assert.equal(standalone.cliUpdated, true);
      assert.equal(standalone.cliScheduled, false);
      assert.deepEqual(await fsp.readFile(exeTarget), exeCli);

      const jsTarget = path.join(root, "installed-raptor-cli.js");
      await fsp.writeFile(jsTarget, "old JavaScript CLI\n", "utf8");
      const jsInstall = await installUpdate({
        previousVersion: "0.1.0",
        manifest: loaded.manifest,
        standalone: false,
        cliTarget: jsTarget,
        platform: "win32",
        env: {},
      });
      assert.equal(jsInstall.cliUpdated, true);
      assert.deepEqual(await fsp.readFile(jsTarget), jsCli);
    } finally {
      await server.close();
    }
  });

  it("schedules a delayed Windows swap when replacing the running standalone executable", async () => {
    if (process.platform !== "win32") return;
    const exeCli = Buffer.from("MZ-swapped-running-executable", "utf8");
    const manifest = JSON.stringify({
      version: "0.2.0",
      cliExecutable: {
        windows: { url: "raptor-windows-x64-cli.exe", sha256: sha256(exeCli), size: exeCli.length },
      },
    });
    const server = await startServer({
      "/latest.json": { body: manifest },
      "/raptor-windows-x64-cli.exe": { body: exeCli },
    });
    try {
      const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "standalone-self-home") });
      await saveUpdateUrl(paths, `${server.url}/latest.json`);
      const loaded = await loadUpdate({ currentVersion: "0.1.0", paths, env: {}, platform: "win32" });
      assert.ok(loaded.manifest);
      const target = path.join(root, "running-raptor-cli.exe");
      await fsp.writeFile(target, "old running executable\\n", "utf8");
      const result = await installUpdate({
        previousVersion: "0.1.0",
        manifest: loaded.manifest,
        standalone: true,
        cliTarget: target,
        runningExecutable: target,
        cliPid: 0,
        platform: "win32",
        env: {},
      });
      assert.equal(result.cliUpdated, true);
      assert.equal(result.cliScheduled, true);
      const deadline = Date.now() + 20_000;
      let swapped = false;
      while (Date.now() < deadline) {
        try {
          const current = await fsp.readFile(target);
          if (current.equals(exeCli)) {
            swapped = true;
            break;
          }
        } catch {
          /* the helper briefly moves the old file away before placing the new one */
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.equal(swapped, true, "delayed swap helper should replace the executable");
      assert.deepEqual(await fsp.readFile(target), exeCli);
    } finally {
      await server.close();
    }
  });

  it("refuses a standalone update when the manifest has no executable asset for this platform", async () => {
    const jsCli = Buffer.from("new JavaScript CLI\n", "utf8");
    const manifest = JSON.stringify({
      version: "0.2.0",
      cli: { url: "cli.js", sha256: sha256(jsCli) },
    });
    const server = await startServer({ "/latest.json": { body: manifest }, "/cli.js": { body: jsCli } });
    try {
      const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "standalone-missing-home") });
      await saveUpdateUrl(paths, `${server.url}/latest.json`);
      const loaded = await loadUpdate({ currentVersion: "0.1.0", paths, env: {}, platform: "win32" });
      assert.ok(loaded.manifest);
      const target = path.join(root, "missing-exe-update.exe");
      await fsp.writeFile(target, "old executable\n", "utf8");
      await assert.rejects(
        installUpdate({
          previousVersion: "0.1.0",
          manifest: loaded.manifest,
          standalone: true,
          cliTarget: target,
          platform: "win32",
          env: {},
        }),
        /standalone CLI executable/i,
      );
      assert.equal(await fsp.readFile(target, "utf8"), "old executable\n");
    } finally {
      await server.close();
    }
  });

  it("refuses a checksum mismatch and leaves the CLI untouched", async () => {
    const newCli = Buffer.from("new CLI", "utf8");
    const manifest = JSON.stringify({
      version: "0.2.0",
      cli: { url: "cli.js", sha256: "0".repeat(64) },
    });
    const server = await startServer({ "/latest.json": { body: manifest }, "/cli.js": { body: newCli } });
    try {
      const target = path.join(root, "bad-checksum.js");
      await fsp.writeFile(target, "old CLI\n", "utf8");
      const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "bad-home") });
      await saveUpdateUrl(paths, `${server.url}/latest.json`);
      const loaded = await loadUpdate({ currentVersion: "0.1.0", paths, env: {} });
      assert.ok(loaded.manifest);
      await assert.rejects(
        installUpdate({ previousVersion: "0.1.0", manifest: loaded.manifest, cliTarget: target, env: {} }),
        /checksum/i,
      );
      assert.equal(await fsp.readFile(target, "utf8"), "old CLI\n");
    } finally {
      await server.close();
    }
  });

  it("refuses to overwrite a TypeScript source entry", async () => {
    const newCli = Buffer.from("new", "utf8");
    const manifest = JSON.stringify({ version: "0.2.0", cli: { url: "cli.js" } });
    const server = await startServer({ "/latest.json": { body: manifest }, "/cli.js": { body: newCli } });
    try {
      const target = path.join(root, "cli.ts");
      await fsp.writeFile(target, "source\n", "utf8");
      const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "ts-home") });
      await saveUpdateUrl(paths, `${server.url}/latest.json`);
      const loaded = await loadUpdate({ currentVersion: "0.1.0", paths, env: {} });
      assert.ok(loaded.manifest);
      await assert.rejects(
        installUpdate({ previousVersion: "0.1.0", manifest: loaded.manifest, cliTarget: target, env: {} }),
        /built CLI/i,
      );
      assert.equal(await fsp.readFile(target, "utf8"), "source\n");
    } finally {
      await server.close();
    }
  });
});

describe("runUpdateCommand", () => {
  let root: string;
  before(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-update-cmd-"));
  });
  after(async () => {
    await fsp.rm(root, { recursive: true, force: true });
  });

  it("checks, saves a source and installs in JSON mode", async () => {
    const newCli = Buffer.from("#!/usr/bin/env node\n// updated\n", "utf8");
    const manifest = JSON.stringify({
      version: "0.2.0",
      notes: "Better update support",
      cli: { url: "cli.js", sha256: sha256(newCli) },
    });
    const server = await startServer({ "/latest.json": { body: manifest }, "/cli.js": { body: newCli } });
    try {
      const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "cmd-home") });
      const target = path.join(root, "installed-cli.js");
      await fsp.writeFile(target, "old\n", "utf8");

      let stdout = "";
      let stderr = "";
      const setSourceCode = await runUpdateCommand(
        { setSource: `${server.url}/latest.json`, json: true },
        { version: "0.1.0", paths, env: {}, stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) },
      );
      assert.equal(setSourceCode, 0, stderr);
      assert.deepEqual(JSON.parse(stdout.trim()), { saved: true, source: `${server.url}/latest.json` });

      stdout = "";
      const checkCode = await runUpdateCommand(
        { check: true, json: true },
        { version: "0.1.0", paths, env: {}, stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) },
      );
      assert.equal(checkCode, 0);
      const checked = JSON.parse(stdout.trim()) as Record<string, unknown>;
      assert.equal(checked["configured"], true);
      assert.equal(checked["updateAvailable"], true);
      assert.equal(checked["latestVersion"], "0.2.0");

      stdout = "";
      const installCode = await runUpdateCommand(
        { json: true },
        {
          version: "0.1.0",
          paths,
          env: {},
          cliTarget: target,
          stdout: (t) => (stdout += t),
          stderr: (t) => (stderr += t),
        },
      );
      assert.equal(installCode, 0, stderr);
      const installed = JSON.parse(stdout.trim()) as Record<string, unknown>;
      assert.equal(installed["cliUpdated"], true);
      assert.equal(installed["version"], "0.2.0");
      assert.deepEqual(await fsp.readFile(target), newCli);
    } finally {
      await server.close();
    }
  });

  it("installs the standalone executable asset when running standalone", async () => {
    const jsCli = Buffer.from("// js\n", "utf8");
    const exeCli = Buffer.from("standalone-exe-from-command", "utf8");
    const manifest = JSON.stringify({
      version: "0.2.0",
      cli: { url: "cli.js", sha256: sha256(jsCli) },
      cliExecutable: { windows: { url: "raptor-windows-x64-cli.exe", sha256: sha256(exeCli) } },
    });
    const server = await startServer({
      "/latest.json": { body: manifest },
      "/cli.js": { body: jsCli },
      "/raptor-windows-x64-cli.exe": { body: exeCli },
    });
    try {
      const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "standalone-cmd-home") });
      await saveUpdateUrl(paths, `${server.url}/latest.json`);
      const target = path.join(root, "command-raptor-cli.exe");
      await fsp.writeFile(target, "old\n", "utf8");
      let stdout = "";
      let stderr = "";
      const code = await runUpdateCommand(
        { json: true },
        {
          version: "0.1.0",
          paths,
          env: {},
          platform: "win32",
          standalone: true,
          cliTarget: target,
          stdout: (t) => (stdout += t),
          stderr: (t) => (stderr += t),
        },
      );
      assert.equal(code, 0, stderr);
      const installed = JSON.parse(stdout.trim()) as Record<string, unknown>;
      assert.equal(installed["cliUpdated"], true);
      assert.equal(installed["cliScheduled"], false);
      assert.deepEqual(await fsp.readFile(target), exeCli);
    } finally {
      await server.close();
    }
  });

  it("explains when no update source is configured", async () => {
    const paths = getConfigPaths({ RAPTOR_HOME: path.join(root, "none-home") });
    let stdout = "";
    let stderr = "";
    const code = await runUpdateCommand(
      { check: true },
      {
        version: "0.1.0",
        paths,
        env: { RAPTOR_UPDATE_URL: "off" },
        stdout: (t) => (stdout += t),
        stderr: (t) => (stderr += t),
      },
    );
    assert.equal(code, 1);
    assert.match(stderr, /No update source is configured/i);
    assert.equal(stdout, "");
  });
});
