import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, promises as fsp } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { startFakeClaude, type FakeClaude } from "./fake-claude.js";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(projectRoot, "dist", "cli.js");
const F = "```";
const execBlock = (code: string): string => F + "exec\n" + code + "\n" + F + "\n";

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(ANTHROPIC_|CLAUDE|CODEMODE_|RAPTOR_)/i.test(key)) continue;
    env[key] = value;
  }
  return { ...env, NO_COLOR: "1", RAPTOR_TEST: "1", NODE_ENV: "test", ...extra };
}

function runCli(args: string[], cwd: string, fake: FakeClaude, home: string): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      env: cleanEnv({ CLAUDE_SESSION_KEY: "sk-ant-sid01-test", CLAUDE_BASE_URL: fake.url, RAPTOR_HOME: home, HOME: home, USERPROFILE: home }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout += c));
    child.stderr.on("data", (c: string) => (stderr += c));
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("CLI timed out.\n--- stdout ---\n" + stdout + "\n--- stderr ---\n" + stderr));
    }, 30_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe("web namespace (local HTTP server + fake claude.ai web API)", () => {
  let tmpRoot: string;
  let pageServer: http.Server;
  let pageBase: string;

  before(async () => {
    assert.ok(existsSync(cliPath), "run npm run build first (npm test does)");
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "raptor-cli-web-"));
    pageServer = http.createServer((req, res) => {
      if (req.url === "/page") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body><h1>Title</h1><p>Body words here.</p><script>bad()</script></body></html>");
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
    });
    await new Promise<void>((resolve) => pageServer.listen(0, "127.0.0.1", resolve));
    const address = pageServer.address();
    assert.ok(address !== null && typeof address === "object");
    pageBase = `http://127.0.0.1:${address.port}`;
  });
  after(async () => {
    await new Promise<void>((resolve) => pageServer.close(() => resolve()));
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("fetches a page in exec and shows a trace", async () => {
    const workspace = path.join(tmpRoot, "ws");
    const home = path.join(tmpRoot, "home");
    await fsp.mkdir(workspace, { recursive: true });
    await fsp.mkdir(home, { recursive: true });

    const code = [
      `const r = await tools.web.fetch({ url: ${JSON.stringify(pageBase + "/page")} });`,
      "const miss = await tools.web.fetch({ url: " + JSON.stringify(pageBase + "/missing") + " });",
      'text(JSON.stringify({ status: r.status, text: r.text, contentType: r.contentType, missing: miss.status }));',
    ].join("\n");
    const fake = await startFakeClaude([{ text: execBlock(code) }, { text: "Fetched." }]);
    try {
      const result = await runCli(["--no-session", "fetch the page"], workspace, fake, home);
      assert.equal(result.code, 0, result.stderr);
      const completions = fake.completions();
      assert.equal(completions.length, 2);
      const instructions = completions[0]!.body.prompt as string;
      assert.ok(instructions.includes("namespace web {"), "web declarations are in the instructions");
      assert.ok(instructions.includes("function fetch(args: { url: string"), "web.fetch is declared");
      const second = completions[1]!.body.prompt as string;
      assert.ok(second.includes('"status":200'), second);
      assert.ok(second.includes('"text":"Title\\nBody words here."'), second);
      assert.ok(second.includes('"missing":404'), second);
      assert.match(result.stderr, /web fetch http:\/\/127\.0\.0\.1:\d+\/page · HTTP 200 · \d+ chars/);
    } finally {
      await fake.close();
    }
  });
});
