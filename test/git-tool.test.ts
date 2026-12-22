import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import {
  createGitNamespace,
  parseStatusPorcelainV2,
  type GitLogEntry,
  type GitStatus,
} from "../src/tools/git.js";
import type { ToolSpec } from "../src/tools/types.js";

const gitAvailable = spawnSync("git", ["--version"], { encoding: "utf8" }).status === 0;
const missingConfig = path.join(os.tmpdir(), "freecode-test-no-gitconfig");

function testGitEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: missingConfig,
    GIT_TERMINAL_PROMPT: "0",
  };
}

function gitExec(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: testGitEnv(), windowsHide: true });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}

function pick(root: string, name: string, getSignal?: () => AbortSignal | undefined): ToolSpec {
  const ns = createGitNamespace({ workspaceRoot: root, ...(getSignal ? { getSignal } : {}) });
  const found = ns.tools.find((t) => t.name === name);
  assert.ok(found, "git tool " + name + " exists");
  return found;
}

async function writeFile(root: string, rel: string, content: string): Promise<void> {
  const abs = path.join(root, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content, "utf8");
}

describe("parseStatusPorcelainV2", () => {
  it("parses branch headers, staged, unstaged, rename, untracked and conflicted entries", () => {
    const output = [
      "# branch.oid 1111111111111111111111111111111111111111",
      "# branch.head feature/x",
      "# branch.upstream origin/feature/x",
      "# branch.ab +2 -1",
      "1 M. N... 100644 100644 100644 abc abc a.txt",
      "1 .M N... 100644 100644 100644 abc abc sub/b c.txt",
      "2 R. N... 100644 100644 100644 abc def R100 new name.txt",
      "old name.txt",
      "? untracked file.txt",
      "u UU N... 100644 100644 100644 100644 aaa bbb ccc conflict.txt",
      "",
    ].join("\0");
    const status = parseStatusPorcelainV2(output);
    assert.equal(status.branch, "feature/x");
    assert.equal(status.detached, false);
    assert.equal(status.commit, "1111111111111111111111111111111111111111");
    assert.equal(status.upstream, "origin/feature/x");
    assert.equal(status.ahead, 2);
    assert.equal(status.behind, 1);
    assert.deepEqual(status.staged, [
      { path: "a.txt", status: "M" },
      { path: "new name.txt", status: "R", origPath: "old name.txt" },
    ]);
    assert.deepEqual(status.unstaged, [{ path: "sub/b c.txt", status: "M" }]);
    assert.deepEqual(status.untracked, ["untracked file.txt"]);
    assert.deepEqual(status.conflicted, [{ path: "conflict.txt", status: "UU" }]);
    assert.equal(status.clean, false);
    assert.equal(status.truncated, false);
  });

  it("handles unborn and detached branches and a clean tree", () => {
    const unborn = parseStatusPorcelainV2("# branch.oid (initial)\0# branch.head main\0");
    assert.equal(unborn.commit, null);
    assert.equal(unborn.branch, "main");
    assert.equal(unborn.clean, true);
    assert.equal(unborn.ahead, 0);
    assert.equal(unborn.behind, 0);
    assert.equal(unborn.upstream, null);

    const detached = parseStatusPorcelainV2("# branch.oid deadbeef\0# branch.head (detached)\0");
    assert.equal(detached.detached, true);
    assert.equal(detached.branch, null);
    assert.equal(detached.commit, "deadbeef");
    assert.equal(detached.clean, true);
  });

  it("caps very large status output and flags truncation", () => {
    const lines: string[] = [];
    for (let i = 0; i < 2_100; i++) lines.push(`? f${i}.txt\0`);
    const status = parseStatusPorcelainV2(lines.join(""));
    assert.equal(status.untracked.length, 2_000);
    assert.equal(status.truncated, true);
  });
});

describe("git tools", () => {
  let base: string;
  let counter = 0;

  before(async () => {
    if (!gitAvailable) return;
    base = await fsp.mkdtemp(path.join(os.tmpdir(), "freecode-git-"));
  });
  after(async () => {
    if (base !== undefined) await fsp.rm(base, { recursive: true, force: true });
  });

  async function initRepo(): Promise<string> {
    const root = path.join(base, "repo" + ++counter);
    await fsp.mkdir(root, { recursive: true });
    gitExec(root, ["init", "-q", "-b", "main"]);
    gitExec(root, ["config", "user.name", "Test Author"]);
    gitExec(root, ["config", "user.email", "test@example.com"]);
    gitExec(root, ["config", "commit.gpgsign", "false"]);
    gitExec(root, ["config", "core.autocrlf", "false"]);
    return root;
  }

  async function commitAll(root: string, message: string): Promise<string> {
    gitExec(root, ["add", "-A"]);
    gitExec(root, ["commit", "-q", "-m", message]);
    return gitExec(root, ["rev-parse", "HEAD"]).trim();
  }

  it("reports a clean status and an unborn repository", async (t) => {
    if (!gitAvailable) return t.skip("git is not available");
    const root = await initRepo();
    const statusTool = pick(root, "status");
    const unborn = (await statusTool.run()) as GitStatus;
    assert.equal(unborn.branch, "main");
    assert.equal(unborn.commit, null);
    assert.equal(unborn.clean, true);
    assert.equal(unborn.detached, false);

    await writeFile(root, "a.txt", "one\n");
    const sha = await commitAll(root, "initial");
    const clean = (await statusTool.run()) as GitStatus;
    assert.equal(clean.branch, "main");
    assert.equal(clean.commit, sha);
    assert.equal(clean.clean, true);
    assert.deepEqual(clean.staged, []);
    assert.deepEqual(clean.unstaged, []);
    assert.deepEqual(clean.untracked, []);
    assert.equal(clean.ahead, 0);
    assert.equal(clean.behind, 0);
  });

  it("lists staged, unstaged, untracked and renamed changes", async (t) => {
    if (!gitAvailable) return t.skip("git is not available");
    const root = await initRepo();
    await writeFile(root, "a.txt", "one\ntwo\n");
    await writeFile(root, "old.txt", "old\n");
    await commitAll(root, "initial");

    await writeFile(root, "a.txt", "one\nTWO\n");
    await writeFile(root, "staged.txt", "new staged\n");
    await writeFile(root, "untracked file.txt", "u\n");
    gitExec(root, ["add", "staged.txt"]);
    gitExec(root, ["mv", "old.txt", "renamed.txt"]);

    const status = (await pick(root, "status").run({})) as GitStatus;
    assert.equal(status.clean, false);
    assert.deepEqual(
      [...status.staged].sort((a, b) => a.path.localeCompare(b.path)).map((e) => ({
        path: e.path,
        status: e.status,
        origPath: e.origPath,
      })),
      [
        { path: "renamed.txt", status: "R", origPath: "old.txt" },
        { path: "staged.txt", status: "A", origPath: undefined },
      ],
    );
    assert.deepEqual(status.unstaged, [{ path: "a.txt", status: "M" }]);
    assert.deepEqual(status.untracked, ["untracked file.txt"]);
    assert.deepEqual(status.conflicted, []);
  });

  it("diffs unstaged, staged, ref-relative and path-filtered changes", async (t) => {
    if (!gitAvailable) return t.skip("git is not available");
    const root = await initRepo();
    await writeFile(root, "a.txt", "one\ntwo\nthree\nfour\nfive\n");
    await writeFile(root, "b.txt", "bee\n");
    await commitAll(root, "initial");

    await writeFile(root, "a.txt", "one\nTWO\nthree\nfour\nfive\n");
    await writeFile(root, "staged.txt", "staged line\n");
    gitExec(root, ["add", "staged.txt"]);

    const unstaged = (await pick(root, "diff").run({})) as { diff: string; truncated: boolean };
    assert.equal(unstaged.truncated, false);
    assert.match(unstaged.diff, /-two\n\+TWO/);
    assert.ok(!unstaged.diff.includes("staged line"), "staged changes are not in the unstaged diff");

    const staged = (await pick(root, "diff").run({ staged: true })) as { diff: string };
    assert.match(staged.diff, /\+staged line/);
    assert.ok(!staged.diff.includes("TWO"), "unstaged changes are not in the staged diff");

    const onlyA = (await pick(root, "diff").run({ path: "a.txt" })) as { diff: string };
    assert.match(onlyA.diff, /-two\n\+TWO/);
    assert.ok(!onlyA.diff.includes("staged.txt"));

    const context0 = (await pick(root, "diff").run({ path: "a.txt", contextLines: 0 })) as { diff: string };
    assert.match(context0.diff, /@@ -2 \+2 @@/);

    await commitAll(root, "second");
    await writeFile(root, "a.txt", "one\nTWO\nthree\nfour\nFIVE\n");
    const fromRef = (await pick(root, "diff").run({ ref: "HEAD~1" })) as { diff: string };
    assert.match(fromRef.diff, /diff --git a\/staged\.txt b\/staged\.txt/);
    assert.match(fromRef.diff, /\+staged line/);
    assert.match(fromRef.diff, /\+FIVE/);
  });

  it("validates diff and log arguments and treats hostile names literally", async (t) => {
    if (!gitAvailable) return t.skip("git is not available");
    const root = await initRepo();
    await writeFile(root, "a.txt", "one\n");
    await commitAll(root, "initial");

    const diff = pick(root, "diff");
    const log = pick(root, "log");
    await assert.rejects(() => diff.run({ path: "../outside.txt" }), /outside the workspace/);
    await assert.rejects(() => diff.run({ path: "." }), /must name a file or directory/);
    await assert.rejects(() => diff.run({ ref: "--output=oops.diff" }), /must not start with "-"/);
    await assert.rejects(() => diff.run({ ref: "HEAD\nsomething" }), /invalid characters/);
    await assert.rejects(() => diff.run({ contextLines: -1 }), /contextLines/);
    await assert.rejects(() => diff.run({ contextLines: 21 }), /contextLines/);
    await assert.rejects(() => diff.run({ contextLines: "2" }), /contextLines/);
    await assert.rejects(() => diff.run({ path: 5 }), /"path"/);
    await assert.rejects(() => diff.run({ staged: "yes" }), /"staged"/);

    assert.deepEqual(await diff.run({ path: "--output=oops.diff" }), { diff: "", truncated: false });
    await assert.rejects(() => fsp.access(path.join(root, "oops.diff")), "a diff path is never treated as a git option");

    await assert.rejects(() => log.run({ ref: "--output=oops" }), /must not start with "-"/);
    await assert.rejects(() => log.run({ limit: 0 }), /"limit"/);
    await assert.rejects(() => log.run({ limit: 1.5 }), /"limit"/);
    const capped = (await log.run({ limit: 500 })) as { commits: GitLogEntry[] };
    assert.equal(capped.commits.length, 1, "limit is capped but still returns the commit");
  });

  it("returns commits newest first and filters by limit, path and ref", async (t) => {
    if (!gitAvailable) return t.skip("git is not available");
    const root = await initRepo();
    await writeFile(root, "a.txt", "one\n");
    const first = await commitAll(root, "first commit");
    await writeFile(root, "b.txt", "bee\n");
    const second = await commitAll(root, "second commit");
    await writeFile(root, "a.txt", "one changed\n");
    const third = await commitAll(root, "third commit");

    const log = pick(root, "log");
    const all = (await log.run({})) as { commits: GitLogEntry[] };
    assert.deepEqual(
      all.commits.map((c) => c.subject),
      ["third commit", "second commit", "first commit"],
    );
    assert.deepEqual(
      all.commits.map((c) => c.hash),
      [third, second, first],
    );
    assert.equal(all.commits[0]!.author, "Test Author");
    assert.match(all.commits[0]!.date, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(all.commits[0]!.hash.length, 40);

    const one = (await log.run({ limit: 1 })) as { commits: GitLogEntry[] };
    assert.deepEqual(one.commits.map((c) => c.subject), ["third commit"]);

    const onlyB = (await log.run({ path: "b.txt" })) as { commits: GitLogEntry[] };
    assert.deepEqual(onlyB.commits.map((c) => c.subject), ["second commit"]);

    const fromFirst = (await log.run({ ref: first })) as { commits: GitLogEntry[] };
    assert.deepEqual(fromFirst.commits.map((c) => c.subject), ["first commit"]);

    const missingPath = (await log.run({ path: "nope.txt" })) as { commits: GitLogEntry[] };
    assert.deepEqual(missingPath.commits, []);
  });

  it("returns no commits for a repository with no commits yet", async (t) => {
    if (!gitAvailable) return t.skip("git is not available");
    const root = await initRepo();
    const result = (await pick(root, "log").run({ limit: 5 })) as { commits: GitLogEntry[] };
    assert.deepEqual(result.commits, []);
  });

  it("throws a clear error outside a git repository and when interrupted", async (t) => {
    if (!gitAvailable) return t.skip("git is not available");
    const plain = path.join(base, "not-a-repo" + ++counter);
    await fsp.mkdir(plain, { recursive: true });
    await assert.rejects(() => pick(plain, "status").run(), /git\.status: .*not a git repository/i);
    await assert.rejects(() => pick(plain, "diff").run({}), /git\.diff: .*not a git repository/i);

    const root = await initRepo();
    await writeFile(root, "a.txt", "one\n");
    await commitAll(root, "initial");
    const aborted = pick(root, "status", () => AbortSignal.abort());
    await assert.rejects(() => aborted.run(), /git\.status: interrupted/);
  });

  it("caps very large diffs and reports truncation", async (t) => {
    if (!gitAvailable) return t.skip("git is not available");
    const root = await initRepo();
    const before = Array.from({ length: 6_000 }, (_, i) => `line-${i}-aaaaaaaaaaaa`).join("\n") + "\n";
    await writeFile(root, "big.txt", before);
    await commitAll(root, "big file");
    const after = Array.from({ length: 6_000 }, (_, i) => `line-${i}-bbbbbbbbbbbb`).join("\n") + "\n";
    await writeFile(root, "big.txt", after);

    const result = (await pick(root, "diff").run({ path: "big.txt" })) as { diff: string; truncated: boolean };
    assert.equal(result.truncated, true);
    assert.equal(result.diff.length, 60_000);
  });
});
