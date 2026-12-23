import assert from "node:assert/strict";
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCompleter } from "../src/completion.js";
import { createSkillsNamespace, loadSkills, skillCatalog } from "../src/skills.js";

test("skills load from home and workspace, and the workspace wins", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cm-skills-"));
  const home = path.join(root, "home");
  const ws = path.join(root, "ws");
  const add = async (base: string, name: string, description: string): Promise<void> => {
    await fsp.mkdir(path.join(base, name), { recursive: true });
    await fsp.writeFile(path.join(base, name, "SKILL.md"), "---\nname: " + name + "\ndescription: " + description + "\n---\nDo " + description + ".\n");
  };
  try {
    await add(path.join(home, "skills"), "review", "global review");
    await add(path.join(ws, ".codemode", "skills"), "review", "project review");
    await add(path.join(ws, ".claude", "skills"), "release", "cut a release");
    await add(path.join(ws, ".agents", "skills"), "release", "replaced by .claude");
    await add(path.join(ws, ".agents", "skills"), "from-agents", "workspace .agents");
    const user = path.join(root, "user");
    await add(path.join(user, ".agents", "skills"), "global-agents", "user .agents");
    await add(path.join(user, ".claude", "skills"), "shared", "from claude code");
    await add(path.join(user, ".claude", "skills"), "review", "claude review");
    const { skills, warnings } = await loadSkills(ws, home, user);
    assert.deepEqual(warnings, []);
    assert.deepEqual(skills.map((s) => s.name).sort(), ["from-agents", "global-agents", "release", "review", "shared"]);
    assert.match(skillCatalog(skills), /- review: project review/);
    const load = createSkillsNamespace(() => skills).tools[0]!;
    const loaded = (await load.run({ name: "review" })) as { instructions: string };
    assert.equal(loaded.instructions, "Do project review.");
    await assert.rejects(async () => load.run({ name: "nope" }), /no skill named/);

    await fsp.writeFile(path.join(ws, "deep-notes.md"), "");
    await fsp.mkdir(path.join(ws, "src"));
    await fsp.writeFile(path.join(ws, "src", "completion.ts"), "");
    const complete = createCompleter({ workspaceRoot: ws, commands: () => [] });
    assert.equal(complete("@complet")?.line, "@src/completion.ts ");
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});
