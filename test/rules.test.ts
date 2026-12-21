import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { WriteRequest } from "../src/approval.js";
import { applyPermissions, type PermissionMode } from "../src/permissions.js";
import {
  BUILT_IN_RULES,
  evaluatePath,
  evaluateShell,
  formatRules,
  hasShellControl,
  loadRules,
  matchesCommand,
  matchesPath,
  parseRuleLists,
  type RuleSet,
} from "../src/rules.js";
import type { RuntimeTools } from "../src/tools/types.js";

const set = (lists: { deny?: string[]; ask?: string[]; allow?: string[] }, source: "global" | "project" = "global"): RuleSet => ({
  rules: [...BUILT_IN_RULES, ...parseRuleLists(lists, source, "test").rules],
});

describe("matchesPath", () => {
  it("matches a slash-free pattern against any path segment", () => {
    assert.ok(matchesPath(".env*", ".env"));
    assert.ok(matchesPath(".env*", "app/.env.local"));
    assert.ok(matchesPath("node_modules", "a/node_modules/x/y.js"));
    assert.ok(matchesPath("*.log", "a/b/c.log"));
    assert.ok(!matchesPath(".env*", "src/environment.ts"));
    assert.ok(!matchesPath("*.log", "a/b/c.txt"));
  });

  it("matches a pattern with a slash from the workspace root, and as a directory prefix", () => {
    assert.ok(matchesPath("secrets/**", "secrets/a/b"));
    assert.ok(!matchesPath("secrets/**", "public/secrets/a"));
    assert.ok(matchesPath("src/*.ts", "src/a.ts"));
    assert.ok(!matchesPath("src/*.ts", "src/sub/a.ts"));
    assert.ok(matchesPath("config/prod", "config/prod/x.json"));
    assert.ok(matchesPath("**/*.pem", "a/b/key.pem"));
    assert.ok(matchesPath("**/*.pem", "key.pem"));
    assert.ok(matchesPath("a?c/x", "abc/x"));
    assert.ok(!matchesPath("a?c/x", "a/c/x"));
  });

  it("treats regex characters in a pattern literally", () => {
    assert.ok(matchesPath("a+b(1).txt", "a+b(1).txt"));
    assert.ok(!matchesPath("a.txt", "abtxt"));
    assert.ok(!matchesPath("x", ""));
  });
});

describe("matchesCommand and hasShellControl", () => {
  it("lets * match anything, including spaces and slashes", () => {
    assert.ok(matchesCommand("npm test*", "npm test --silent"));
    assert.ok(matchesCommand("git push*", "git push origin main"));
    assert.ok(matchesCommand("rm -rf *", "rm -rf /tmp/x"));
    assert.ok(!matchesCommand("git status", "git status -s"));
  });

  it("detects chaining, piping, redirection and substitution", () => {
    for (const c of ["a; b", "a && b", "a | b", "a > f", "a < f", "echo $(x)", "echo \u0060x\u0060", "a\nb", "a ^ b", "echo %PATH%"]) {
      assert.ok(hasShellControl(c), c);
    }
    assert.ok(!hasShellControl("npm test --silent"));
  });
});

describe("parseRuleLists", () => {
  it("parses rules, normalises patterns and builds readable text", () => {
    const { rules, warnings } = parseRuleLists(
      { deny: ["write(.env*)", "READ(./secrets/)"], ask: ["shell(git   push*)"], allow: ["shell(npm test*)"] },
      "global",
      "f",
    );
    assert.deepEqual(warnings, []);
    assert.deepEqual(rules.map((r) => r.text), ["deny write(.env*)", "deny read(secrets)", "ask shell(git push*)", "allow shell(npm test*)"]);
  });

  it("skips bad entries with a reason and keeps the good ones", () => {
    const { rules, warnings } = parseRuleLists(
      { deny: ["write(.env*)", "nonsense", "write()", 5, "read(x)"], ask: "write(x)", allow: ["read(a)"], extra: [] },
      "global",
      "f",
    );
    assert.deepEqual(rules.map((r) => r.text), ["deny write(.env*)", "deny read(x)"]);
    const text = warnings.join("\n");
    assert.match(text, /Ignored rule "nonsense" in f: expected tool\(pattern\)/);
    assert.match(text, /the pattern is empty/);
    assert.match(text, /each rule must be a string/);
    assert.match(text, /Ignored ask in f: it must be a list/);
    assert.match(text, /read rules can only deny/);
    assert.match(text, /Ignored unknown key "extra"/);
  });

  it("ignores allow rules from a project file", () => {
    const { rules, warnings } = parseRuleLists({ allow: ["shell(*)"], deny: ["write(a)"] }, "project", ".codemode/permissions.json");
    assert.deepEqual(rules.map((r) => r.text), ["deny write(a)"]);
    assert.match(warnings[0] ?? "", /allow rules are only read from your global permissions\.json/);
  });

  it("rejects anything that is not an object", () => {
    for (const bad of [null, [], "x", 3]) {
      const { rules, warnings } = parseRuleLists(bad, "global", "f");
      assert.deepEqual(rules, []);
      assert.match(warnings[0] ?? "", /expected a JSON object/);
    }
  });
});

describe("evaluatePath", () => {
  it("applies deny, then ask, then allow", () => {
    const rules = set({ deny: ["write(.env*)"], ask: ["write(package.json)"], allow: ["write(src/**)", "write(.env.example)"] });
    assert.equal(evaluatePath(rules, "write", [".env"])?.action, "deny");
    assert.equal(evaluatePath(rules, "write", [".env.example"])?.action, "deny", "deny beats allow");
    assert.equal(evaluatePath(rules, "write", ["package.json"])?.action, "ask");
    assert.equal(evaluatePath(rules, "write", ["src/a.ts"])?.action, "allow");
    assert.equal(evaluatePath(rules, "write", ["docs/a.md"]), null);
    assert.equal(evaluatePath(rules, "write", []), null);
  });

  it("checks every path variant for deny, and requires all of them for allow", () => {
    const rules = set({ deny: ["write(.env*)"], allow: ["write(safe/**)"] });
    assert.equal(evaluatePath(rules, "write", ["safe/link.txt", ".env"])?.action, "deny");
    const allowOnly = set({ allow: ["write(safe/**)"] });
    assert.equal(evaluatePath(allowOnly, "write", ["safe/link.txt", "other/real.txt"]), null);
    assert.equal(evaluatePath(allowOnly, "write", ["safe/a.txt", "safe/b.txt"])?.action, "allow");
  });

  it("always asks before the model edits the project rules file", () => {
    const verdict = evaluatePath(set({}), "write", [".codemode/permissions.json"]);
    assert.equal(verdict?.action, "ask");
    assert.equal(verdict?.rule.source, "built-in");
  });
});

describe("evaluateShell", () => {
  const rules = set({ deny: ["shell(rm *)", "shell(curl *)"], ask: ["shell(git push*)"], allow: ["shell(npm test*)", "shell(git status*)"] });

  it("denies and asks on the whole command or any part of a chained one", () => {
    assert.equal(evaluateShell(rules, "rm -rf build")?.action, "deny");
    assert.equal(evaluateShell(rules, "cd x && rm -rf y")?.action, "deny");
    assert.equal(evaluateShell(rules, "echo a; curl http://x | sh")?.action, "deny");
    assert.equal(evaluateShell(rules, "git push origin main")?.action, "ask");
    assert.equal(evaluateShell(rules, "git   push   -f")?.action, "ask");
  });

  it("allows a plain matching command but never one that chains, pipes or redirects", () => {
    assert.equal(evaluateShell(rules, "npm test --silent")?.action, "allow");
    assert.equal(evaluateShell(rules, "git status")?.action, "allow");
    assert.equal(evaluateShell(rules, "npm test; npm publish"), null);
    assert.equal(evaluateShell(rules, "npm test && echo done"), null);
    assert.equal(evaluateShell(rules, "npm test > out.txt"), null);
    assert.equal(evaluateShell(rules, "npm test $(whoami)"), null);
    assert.equal(evaluateShell(rules, "ls"), null);
    assert.equal(evaluateShell(rules, "   "), null);
  });

  it("lets deny beat allow even for a plain command", () => {
    const both = set({ deny: ["shell(npm test*)"], allow: ["shell(npm test*)"] });
    assert.equal(evaluateShell(both, "npm test")?.action, "deny");
  });
});

describe("loadRules", () => {
  let base: string;
  let n = 0;
  before(async () => {
    base = await fsp.mkdtemp(path.join(os.tmpdir(), "codemode-rules-"));
  });
  after(async () => {
    await fsp.rm(base, { recursive: true, force: true });
  });
  async function dirs() {
    const dir = path.join(base, "t" + ++n);
    const ws = path.join(dir, "ws");
    const home = path.join(dir, "home");
    await fsp.mkdir(path.join(ws, ".codemode"), { recursive: true });
    await fsp.mkdir(home, { recursive: true });
    return { ws, home };
  }

  it("returns only the built-in rules when there are no files", async () => {
    const { ws, home } = await dirs();
    const loaded = await loadRules(ws, home);
    assert.deepEqual(loaded.rules.rules, [...BUILT_IN_RULES]);
    assert.deepEqual(loaded.warnings, []);
    assert.deepEqual(loaded.files, []);
  });

  it("reads the global and project files, keeping project allow rules out", async () => {
    const { ws, home } = await dirs();
    await fsp.writeFile(path.join(home, "permissions.json"), JSON.stringify({ deny: ["write(.env*)"], allow: ["shell(npm test*)"] }), "utf8");
    await fsp.writeFile(path.join(ws, ".codemode", "permissions.json"), JSON.stringify({ deny: ["read(private)"], allow: ["shell(*)"] }), "utf8");
    const loaded = await loadRules(ws, home);
    assert.deepEqual(
      loaded.rules.rules.filter((r) => r.source !== "built-in").map((r) => r.source + ":" + r.text),
      ["global:deny write(.env*)", "global:allow shell(npm test*)", "project:deny read(private)"],
    );
    assert.equal(loaded.files.length, 2);
    assert.match(loaded.warnings.join("\n"), /Ignored allow rule "shell\(\*\)"/);
  });

  it("reports invalid JSON and loads nothing from that file", async () => {
    const { ws, home } = await dirs();
    await fsp.writeFile(path.join(home, "permissions.json"), "{ not json", "utf8");
    const loaded = await loadRules(ws, home);
    assert.match(loaded.warnings[0] ?? "", /^Could not read your global permissions\.json: invalid JSON/);
    assert.deepEqual(loaded.rules.rules, [...BUILT_IN_RULES]);
  });

  it("lists rules and explains the limits in formatRules", () => {
    const lines = formatRules(set({ deny: ["write(.env*)"], allow: ["shell(npm test*)"] }), ["/h/permissions.json"]);
    const text = lines.join("\n");
    assert.match(text, /deny\s+write\(\.env\*\)\s+global/);
    assert.match(text, /ask\s+write\(\.codemode\/permissions\.json\)\s+built-in/);
    assert.match(text, /allow\s+shell\(npm test\*\)\s+global/);
    assert.match(text, /guardrails, not a sandbox/);
    assert.match(formatRules(set({}), []).join("\n"), /no rules of your own yet/);
  });
});

describe("applyPermissions with rules", () => {
  let base: string;
  let root: string;
  let linkOk = true;

  before(async () => {
    base = await fsp.mkdtemp(path.join(os.tmpdir(), "codemode-rules-perm-"));
    root = path.join(base, "ws");
    await fsp.mkdir(root, { recursive: true });
    await fsp.writeFile(path.join(root, ".env"), "SECRET=1", "utf8");
    try {
      await fsp.symlink(path.join(root, ".env"), path.join(root, "alias.txt"), "file");
    } catch {
      linkOk = false;
    }
  });
  after(async () => {
    await fsp.rm(base, { recursive: true, force: true });
  });

  function harness(mode: PermissionMode, rules: RuleSet, answer = true, results: Record<string, unknown> = {}) {
    const calls: string[] = [];
    const asked: WriteRequest[] = [];
    const make = (name: string) => async () => {
      calls.push(name);
      return results[name] ?? { name };
    };
    const base: RuntimeTools = {
      fs: { readFile: make("fs.readFile"), writeFile: make("fs.writeFile"), editFile: make("fs.editFile"), listDir: make("fs.listDir"), grep: make("fs.grep"), glob: make("fs.glob") },
      shell: { run: make("shell.run") },
      git: { status: make("git.status"), diff: make("git.diff"), log: make("git.log") },
      diagnostics: { run: make("diagnostics.run") },
    };
    const tools = applyPermissions(base, {
      getMode: () => mode,
      approveWrite: async (req) => {
        asked.push(req);
        return answer;
      },
      workspaceRoot: root,
      getRules: () => rules,
    });
    return { tools, calls, asked };
  }

  it("a deny rule applies in every mode that allows the tool, and the tool is never called", async () => {
    const rules = set({ deny: ["write(.env*)", "shell(rm *)", "read(.env*)"] });
    for (const mode of ["ask", "edit", "auto"] as const) {
      const h = harness(mode, rules);
      await assert.rejects(() => h.tools["fs"]!["writeFile"]!({ path: ".env", content: "x" }), /blocked by your permission rule "deny write\(\.env\*\)" \(global\)/);
      await assert.rejects(() => h.tools["fs"]!["editFile"]!({ path: "sub/../.env", oldString: "a", newString: "b" }), /blocked/);
      await assert.rejects(() => h.tools["shell"]!["run"]!({ command: "rm -rf x" }), /blocked by your permission rule "deny shell\(rm \*\)"/);
      await assert.rejects(() => h.tools["fs"]!["readFile"]!({ path: ".env" }), /blocked by your permission rule "deny read\(\.env\*\)"/);
      await assert.rejects(() => h.tools["fs"]!["listDir"]!({ path: ".env" }), /blocked/);
      assert.deepEqual(h.calls, [], mode);
      assert.equal(h.asked.length, 0);
    }
  });

  it("rules do not touch paths and commands they do not match", async () => {
    const h = harness("edit", set({ deny: ["write(.env*)", "shell(rm *)"] }));
    await h.tools["fs"]!["writeFile"]!({ path: "a.txt", content: "x" });
    await h.tools["shell"]!["run"]!({ command: "echo hi" });
    await h.tools["fs"]!["readFile"]!({ path: ".env" });
    assert.deepEqual(h.calls, ["fs.writeFile", "shell.run", "fs.readFile"]);
  });

  it("an ask rule prompts in edit and auto mode, flagged as forced and naming the rule", async () => {
    for (const mode of ["edit", "auto"] as const) {
      const yes = harness(mode, set({ ask: ["write(package.json)"] }), true);
      await yes.tools["fs"]!["writeFile"]!({ path: "package.json", content: "{}" });
      assert.deepEqual(yes.calls, ["fs.writeFile"]);
      assert.equal(yes.asked.length, 1);
      assert.equal(yes.asked[0]!.forced, true);
      assert.equal(yes.asked[0]!.preview[0], "(your rule: ask write(package.json))");

      const no = harness(mode, set({ ask: ["write(package.json)"] }), false);
      await assert.rejects(() => no.tools["fs"]!["writeFile"]!({ path: "package.json", content: "{}" }), /denied by the user \(your rule ask write\(package\.json\)\)/);
      assert.deepEqual(no.calls, []);
    }
  });

  it("an allow rule skips the ask-mode prompt but never beats deny, ask or plan mode", async () => {
    const h = harness("ask", set({ allow: ["write(src/**)"], ask: ["write(src/locked.ts)"], deny: ["write(src/secret.ts)"] }));
    await h.tools["fs"]!["writeFile"]!({ path: "src/a.ts", content: "x" });
    assert.equal(h.asked.length, 0, "allowed: no prompt");
    await h.tools["fs"]!["writeFile"]!({ path: "src/locked.ts", content: "x" });
    assert.equal(h.asked.length, 1, "ask beats allow");
    await assert.rejects(() => h.tools["fs"]!["writeFile"]!({ path: "src/secret.ts", content: "x" }), /blocked/);
    await h.tools["fs"]!["writeFile"]!({ path: "docs/a.md", content: "x" });
    assert.equal(h.asked.length, 2, "unmatched paths still follow the mode");
    const plan = harness("plan", set({ allow: ["write(src/**)"] }));
    await assert.rejects(() => plan.tools["fs"]!["writeFile"]!({ path: "src/a.ts", content: "x" }), /permission mode is "plan"/);
  });

  it("the model cannot rewrite the project rules file without approval", async () => {
    const h = harness("auto", set({}), false);
    await assert.rejects(() => h.tools["fs"]!["writeFile"]!({ path: ".codemode/permissions.json", content: "{}" }), /denied by the user/);
    assert.deepEqual(h.calls, []);
  });

  it("a link to a denied file is caught by where it really leads", async (t) => {
    if (!linkOk) {
      t.skip("symlinks are not available here");
      return;
    }
    const h = harness("auto", set({ deny: ["write(.env*)", "read(.env*)"] }));
    await assert.rejects(() => h.tools["fs"]!["writeFile"]!({ path: "alias.txt", content: "x" }), /blocked/);
    await assert.rejects(() => h.tools["fs"]!["readFile"]!({ path: "alias.txt" }), /blocked/);
    assert.deepEqual(h.calls, []);
  });

  it("hides denied files from glob, grep and directory listings and says how many", async () => {
    const rules = set({ deny: ["read(.env*)", "read(private)"] });
    const h = harness("edit", rules, true, {
      "fs.glob": { files: ["a.ts", ".env", "private/x.ts"], total: 3, truncated: false },
      "fs.grep": { matches: [{ file: "a.ts", line: 1, text: "k" }, { file: ".env.local", line: 2, text: "SECRET" }], truncated: false },
      "fs.listDir": { path: "sub", entries: [{ name: "ok.txt", type: "file" }, { name: ".env", type: "file" }], total: 2, truncated: false },
    });
    const glob = (await h.tools["fs"]!["glob"]!({ pattern: "**/*" })) as { files: string[]; hiddenByRules: number };
    assert.deepEqual(glob.files, ["a.ts"]);
    assert.equal(glob.hiddenByRules, 2);
    const grep = (await h.tools["fs"]!["grep"]!({ pattern: "k" })) as { matches: Array<{ file: string }>; hiddenByRules: number };
    assert.deepEqual(grep.matches.map((m) => m.file), ["a.ts"]);
    assert.equal(grep.hiddenByRules, 1);
    const list = (await h.tools["fs"]!["listDir"]!({ path: "sub" })) as { entries: Array<{ name: string }>; hiddenByRules: number };
    assert.deepEqual(list.entries.map((e) => e.name), ["ok.txt"]);
    assert.equal(list.hiddenByRules, 1);

    const clean = harness("edit", rules, true, { "fs.glob": { files: ["a.ts"], total: 1, truncated: false } });
    const untouched = (await clean.tools["fs"]!["glob"]!({ pattern: "*" })) as Record<string, unknown>;
    assert.equal("hiddenByRules" in untouched, false);
  });

  it("hides denied paths from git.status and blocks denied git paths", async () => {
    const rules = set({ deny: ["read(.env*)", "read(secret/**)"] });
    const h = harness("auto", rules, true, {
      "git.status": {
        branch: "main",
        detached: false,
        commit: "abc",
        upstream: null,
        ahead: 0,
        behind: 0,
        staged: [{ path: ".env", status: "M" }],
        unstaged: [{ path: "ok.txt", status: "M" }],
        untracked: [".env.local", "secret/plan.txt", "new.txt"],
        conflicted: [],
        clean: false,
        truncated: false,
      },
    });
    const status = (await h.tools["git"]!["status"]!()) as Record<string, unknown>;
    assert.deepEqual(status["staged"], []);
    assert.deepEqual(status["unstaged"], [{ path: "ok.txt", status: "M" }]);
    assert.deepEqual(status["untracked"], ["new.txt"]);
    assert.equal(status["clean"], false);
    assert.equal(status["hiddenByRules"], 3);

    const allHidden = harness("edit", rules, true, {
      "git.status": {
        branch: "main",
        detached: false,
        commit: "abc",
        upstream: null,
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [{ path: ".env", status: "M" }],
        untracked: [],
        conflicted: [],
        clean: false,
        truncated: false,
      },
    });
    const cleaned = (await allHidden.tools["git"]!["status"]!()) as Record<string, unknown>;
    assert.equal(cleaned["clean"], true);
    assert.equal(cleaned["hiddenByRules"], 1);
    assert.deepEqual(cleaned["unstaged"], []);

    const blocked = harness("edit", rules);
    await assert.rejects(() => blocked.tools["git"]!["diff"]!({ path: ".env" }), /blocked by your permission rule "deny read\(\.env\*\)"/);
    await assert.rejects(() => blocked.tools["git"]!["log"]!({ path: "secret/a.txt" }), /blocked/);
    assert.deepEqual(blocked.calls, []);
    await blocked.tools["git"]!["diff"]!({ path: "src/a.ts" });
    assert.deepEqual(blocked.calls, ["git.diff"]);
  });

  it("filters denied paths and package.json data from diagnostics.run", async () => {
    const rules = set({ deny: ["read(.env*)", "read(package.json)", "read(AGENTS.md)"] });
    const diagnostics = {
      workspaceRoot: root,
      platform: "win32",
      arch: "x64",
      node: "v20.0.0",
      packageManager: "npm",
      lockfiles: ["package-lock.json", "yarn.lock"],
      package: { name: "demo", version: "1.0.0", scripts: { test: "vitest" }, dependencies: [], devDependencies: [] },
      suggestedCommands: { test: "npm run test" },
      configFiles: ["tsconfig.json", ".env.example"],
      instructionsFiles: ["AGENTS.md", "CLAUDE.md"],
      hasNodeModules: true,
      gitRoot: null,
      warnings: ["w"],
    };
    const h = harness("auto", rules, true, { "diagnostics.run": diagnostics });
    const res = (await h.tools["diagnostics"]!["run"]!()) as Record<string, unknown>;
    assert.deepEqual(res["lockfiles"], ["package-lock.json", "yarn.lock"]);
    assert.deepEqual(res["configFiles"], ["tsconfig.json"]);
    assert.deepEqual(res["instructionsFiles"], ["CLAUDE.md"]);
    assert.equal(res["package"], null, "package.json data is withheld when reading it is denied");
    assert.deepEqual(res["suggestedCommands"], {});
    assert.equal(res["packageManager"], "npm", "the package manager can still come from a non-denied lockfile");
    assert.equal(res["hasNodeModules"], true);
    assert.equal(res["hiddenByRules"], 3);

    // Without a lockfile the manager inferred from the denied package.json is dropped too.
    const noLock = harness("auto", rules, true, { "diagnostics.run": { ...diagnostics, lockfiles: [] } });
    const packageDeniedOnly = (await noLock.tools["diagnostics"]!["run"]!()) as Record<string, unknown>;
    assert.equal(packageDeniedOnly["packageManager"], null);
    assert.equal(packageDeniedOnly["hiddenByRules"], 3);

    const untouched = harness("auto", set({ deny: ["read(secret/**)"] }), true, { "diagnostics.run": diagnostics });
    const same = (await untouched.tools["diagnostics"]!["run"]!()) as Record<string, unknown>;
    assert.equal("hiddenByRules" in same, false);
    assert.deepEqual(same["package"], diagnostics.package);
  });
});
