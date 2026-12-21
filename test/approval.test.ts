import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { commandMatchesPrefix, commandPrefix, createShellApprover, createWriteApprover } from "../src/approval.js";
import { LineReader } from "../src/input.js";
import { Ui } from "../src/ui.js";

function setup() {
  const input = new PassThrough();
  const err = new PassThrough();
  let written = "";
  err.on("data", (chunk: Buffer) => {
    written += chunk.toString();
  });
  // A TTY-like prompt stream so the prompt text itself can be asserted on.
  const promptOut = new PassThrough();
  (promptOut as PassThrough & { isTTY?: boolean }).isTTY = true;
  let prompts = "";
  promptOut.on("data", (chunk: Buffer) => {
    prompts += chunk.toString();
  });
  const reader = new LineReader({ input, output: promptOut });
  const ui = new Ui({ out: new PassThrough(), err, color: false });
  const controller = new AbortController();
  let quit = 0;
  let waitStarts = 0;
  let waitEnds = 0;
  const approver = createShellApprover({
    autoApprove: false,
    reader,
    ui,
    cwd: "/work/project",
    getSignal: () => controller.signal,
    onWaitStart: () => {
      waitStarts++;
    },
    onWaitEnd: () => {
      waitEnds++;
    },
    onQuit: () => {
      quit++;
      controller.abort();
    },
  });
  return {
    input,
    reader,
    ui,
    controller,
    approver,
    get output() {
      return written;
    },
    get prompts() {
      return prompts;
    },
    get quit() {
      return quit;
    },
    get waitStarts() {
      return waitStarts;
    },
    get waitEnds() {
      return waitEnds;
    },
  };
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type FakeTty = PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };

function fakeTty(): FakeTty {
  const stream = new PassThrough() as FakeTty;
  stream.isTTY = true;
  stream.setRawMode = () => {};
  return stream;
}

describe("shell approval prompts", () => {
  it("re-prompts on empty or unrecognised answers instead of denying", async () => {
    const env = setup();
    env.input.write("maybe\n\nsure\ny\n");
    assert.equal(await env.approver("npm test"), true);
    assert.match(env.prompts, /Allow\?/);
    assert.match(env.prompts, /always allow "npm …"/);
    assert.match(env.prompts, /y.*es · .*n.*o · .*a.*lways/);
    assert.match(env.output, /cwd \/work\/project/);
    assert.match(env.output, /npm test/);
    assert.match(env.output, /Please answer y \(yes\), n \(no\), a \(always allow "npm …"\), s \(session\), or q \(quit\)/);
    env.reader.close();
  });

  it("'a' allows that command prefix for the rest of the session only", async () => {
    const env = setup();
    env.input.write("a\nn\n");
    assert.equal(await env.approver("npm test"), true);
    assert.match(env.output, /Commands starting with "npm" will be allowed/);

    // Same prefix: allowed without asking (and without consuming the "n" line).
    assert.equal(await env.approver("npm run build"), true);
    assert.equal(env.prompts.match(/Allow\?/g)?.length, 1, "the second npm command should be approved silently");

    // A different command still asks; the queued "n" denies it.
    assert.equal(await env.approver("node script.js"), false);
    assert.equal(env.prompts.match(/Allow\?/g)?.length, 2, "the queued n answered the second real prompt");

    // The prefix is exact: "npmx" is not "npm".
    env.input.write("n\n");
    assert.equal(await env.approver("npmx install"), false);
    env.reader.close();
  });

  it("'s' allows every shell command for the session without asking again", async () => {
    const env = setup();
    env.input.write("s\n");
    assert.equal(await env.approver("echo one"), true);
    assert.match(env.output, /All shell commands will be allowed/);
    assert.equal(await env.approver("rm -rf build"), true);
    assert.equal(await env.approver("curl https://example.com"), true);
    assert.equal(env.prompts.match(/Allow\?/g)?.length, 1);
    env.reader.close();
  });

  it("y runs once (asks again next time), n denies, q quits", async () => {
    const env = setup();
    env.input.write("y\ny\nn\n");
    assert.equal(await env.approver("echo one"), true);
    assert.equal(await env.approver("echo two"), true);
    assert.equal(await env.approver("echo three"), false);
    assert.equal(env.prompts.match(/Allow\?/g)?.length, 3, "y is never remembered");

    env.input.write("q\n");
    assert.equal(await env.approver("echo four"), false);
    assert.equal(env.quit, 1);
    env.reader.close();
  });

  it("aborting the turn cancels a waiting prompt and resolves false", async () => {
    const env = setup();
    const pending = env.approver("echo hi");
    await tick();
    env.controller.abort();
    assert.equal(await pending, false);
    assert.match(env.output, /Cancelled\./);

    // The cancelled question must not eat the next line.
    env.input.write("after\n");
    assert.equal(await env.reader.question("next › "), "after");
    env.reader.close();
  });

  it("calls onWaitStart/onWaitEnd around a prompt (but not for auto-approved commands)", async () => {
    const env = setup();
    const pending = env.approver("npm test");
    await tick();
    assert.equal(env.waitStarts, 1, "the exec timeout is paused while the prompt waits");
    assert.equal(env.waitEnds, 0);
    env.input.write("a\n");
    assert.equal(await pending, true);
    assert.equal(env.waitStarts, 1);
    assert.equal(env.waitEnds, 1, "the timeout resumes when the prompt is answered");

    // Allowed by prefix: no prompt, no wait.
    assert.equal(await env.approver("npm run build"), true);
    assert.equal(env.waitStarts, 1);
    assert.equal(env.waitEnds, 1);
    env.reader.close();
  });

  it("serializes concurrent approval prompts", async () => {
    // A script may start several shell.run calls at once (Promise.all): only
    // one prompt may be pending on the reader at a time.
    const env = setup();
    const first = env.approver("echo one");
    const second = env.approver("echo two");
    await tick();
    assert.equal(env.prompts.match(/Allow\?/g)?.length, 1, "only the first prompt is shown");
    assert.equal(env.waitStarts, 1);
    env.input.write("y\n");
    assert.equal(await first, true);
    await tick();
    assert.equal(env.prompts.match(/Allow\?/g)?.length, 2, "the second prompt appears after the first is answered");
    env.input.write("n\n");
    assert.equal(await second, false);
    assert.equal(env.waitEnds, 2);
    env.reader.close();
  });

  it("denies queued approvals without prompting once the turn is aborted", async () => {
    const env = setup();
    const first = env.approver("echo one");
    const second = env.approver("echo two");
    await tick();
    env.controller.abort();
    assert.equal(await first, false);
    assert.equal(await second, false);
    assert.equal(env.prompts.match(/Allow\?/g)?.length, 1, "the second command never prompts");
    assert.equal(env.waitStarts, 1);
    assert.equal(env.waitEnds, 1);
    // The reader is usable afterwards.
    env.input.write("after\n");
    assert.equal(await env.reader.question("next › "), "after");
    env.reader.close();
  });

  it("cancels a pending TTY prompt on abort without leaving the reader stuck", async () => {
    const input = fakeTty();
    const output = fakeTty();
    let written = "";
    output.on("data", (chunk: Buffer) => {
      written += chunk.toString();
    });
    const reader = new LineReader({ input, output });
    const ui = new Ui({ out: new PassThrough(), err: output, color: false });
    const controller = new AbortController();
    const approver = createShellApprover({
      autoApprove: false,
      reader,
      ui,
      cwd: "/w",
      getSignal: () => controller.signal,
      onQuit: () => {},
    });
    const pending = approver("npm test");
    await tick();
    assert.match(written, /Allow\?/);
    controller.abort();
    assert.equal(await pending, false);
    assert.match(written, /Cancelled\./);
    // A later question on the same terminal reader must work.
    const next = reader.question("› ");
    await tick();
    input.write("hello\r");
    assert.equal(await next, "hello");
    reader.close();
  });

  it("suspends the running spinner while the approval prompt waits", async () => {
    const input = fakeTty();
    const output = fakeTty();
    let written = "";
    output.on("data", (chunk: Buffer) => {
      written += chunk.toString();
    });
    const reader = new LineReader({ input, output });
    const ui = new Ui({ out: new PassThrough(), err: output, color: false });
    const approver = createShellApprover({
      autoApprove: false,
      reader,
      ui,
      cwd: "/w",
      getSignal: () => undefined,
      onQuit: () => {},
    });
    ui.startSpinner("Running exec", { hintDelaySeconds: 0 });
    const pending = approver("npm test");
    await tick();
    assert.match(written, /Allow\?/);
    const promptAt = written.indexOf("Allow?");
    // Several spinner frames would have been drawn by now if it were running;
    // none may land on top of the prompt.
    await sleep(250);
    const whileWaiting = written.slice(promptAt);
    assert.ok(!whileWaiting.includes("Running exec"), `spinner redrew over the prompt: ${JSON.stringify(whileWaiting)}`);
    assert.ok(!/[\u2800-\u28ff]/.test(whileWaiting), "no spinner frames while the prompt is waiting");

    input.write("y\r");
    assert.equal(await pending, true);
    await sleep(200);
    assert.match(written.slice(promptAt), /Running exec/, "the spinner resumes after the prompt is answered");
    ui.stopSpinner();
    reader.close();
  });

  it("denies non-interactive commands and honours --yes", async () => {
    const err = new PassThrough();
    let written = "";
    err.on("data", (chunk: Buffer) => {
      written += chunk.toString();
    });
    const ui = new Ui({ out: new PassThrough(), err, color: false });
    const deny = createShellApprover({
      autoApprove: false,
      reader: null,
      ui,
      getSignal: () => undefined,
      onQuit: () => {},
    });
    assert.equal(await deny("echo hi"), false);
    assert.match(written, /shell command denied \(running non-interactively without --yes\): echo hi/);

    const allow = createShellApprover({
      autoApprove: true,
      reader: null,
      ui,
      getSignal: () => undefined,
      onQuit: () => {},
    });
    assert.equal(await allow("echo hi"), true);
  });

  it("commandPrefix uses the first token, or the whole command for assignments", () => {
    assert.equal(commandPrefix("  npm test -- --watch "), "npm");
    assert.equal(commandPrefix("git status"), "git");
    assert.equal(commandPrefix(""), "");
    assert.equal(commandPrefix('"C:\\Program Files\\tool.exe" --flag'), '"C:\\Program');

    assert.equal(commandMatchesPrefix("npm test", "npm"), true);
    assert.equal(commandMatchesPrefix("npm", "npm"), true);
    assert.equal(commandMatchesPrefix("  npm   run build", "npm"), true);
    assert.equal(commandMatchesPrefix("npmx test", "npm"), false);
    assert.equal(commandMatchesPrefix("npm-test", "npm"), false);
    assert.equal(commandMatchesPrefix("anything", ""), false);
  });
});

describe("write approval prompts", () => {
  function setupWrite(options: { reader?: LineReader | null } = {}) {
    const input = new PassThrough();
    const err = new PassThrough();
    let written = "";
    err.on("data", (chunk: Buffer) => {
      written += chunk.toString();
    });
    const promptOut = new PassThrough();
    (promptOut as PassThrough & { isTTY?: boolean }).isTTY = true;
    let prompts = "";
    promptOut.on("data", (chunk: Buffer) => {
      prompts += chunk.toString();
    });
    const reader = options.reader === undefined ? new LineReader({ input, output: promptOut }) : options.reader;
    const ui = new Ui({ out: new PassThrough(), err, color: false });
    let quits = 0;
    const approver = createWriteApprover({
      reader,
      ui,
      getSignal: () => undefined,
      onQuit: () => {
        quits++;
      },
    });
    return {
      input,
      reader,
      approver,
      get output() {
        return written;
      },
      get prompts() {
        return prompts;
      },
      get quits() {
        return quits;
      },
    };
  }

  it("a rule-forced request does not offer or accept 'a' (all changes)", async () => {
    const env = setupWrite();
    const pending = env.approver({ tool: "fs.writeFile", path: "package.json", preview: ["+ {}"], forced: true });
    env.input.write("a\n");
    env.input.write("y\n");
    assert.equal(await pending, true);
    const asked = env.prompts.match(/Apply\?/g) ?? [];
    assert.equal(asked.length, 2, "an invalid 'a' re-prompts instead of allowing everything");
    assert.ok(!env.prompts.includes("all changes"), "the prompt does not offer all changes");
    assert.match(env.output, /Please answer y \(yes\), n \(no\), or q \(quit\)\./);
    env.reader?.close();
  });

  it("'a' on a mode prompt does not silently approve a later rule-forced change", async () => {
    const env = setupWrite();
    const first = env.approver({ tool: "fs.writeFile", path: "a.txt", preview: ["+ a"] });
    env.input.write("a\n");
    assert.equal(await first, true);
    assert.match(env.prompts, /all changes this session/);

    const second = env.approver({ tool: "fs.writeFile", path: "package.json", preview: ["+ {}"], forced: true });
    env.input.write("n\n");
    assert.equal(await second, false, "the forced change is still asked and can be denied");
    assert.equal((env.prompts.match(/Apply\?/g) ?? []).length, 2);
    env.reader?.close();
  });

  it("denies a rule-forced change non-interactively with a message naming the rule", async () => {
    const env = setupWrite({ reader: null });
    assert.equal(await env.approver({ tool: "fs.writeFile", path: ".env", preview: [], forced: true }), false);
    assert.match(env.output, /file change denied \(your ask rule needs approval and this run is non-interactive\): fs\.writeFile \.env/);
  });

  it("'q' at a write prompt asks the host to quit", async () => {
    const env = setupWrite();
    const pending = env.approver({ tool: "fs.editFile", path: "a.ts", preview: ["- old", "+ new"] });
    env.input.write("q\n");
    assert.equal(await pending, false);
    assert.equal(env.quits, 1);
    assert.match(env.output, /- old/);
    assert.match(env.output, /\+ new/);
    env.reader?.close();
  });
});
