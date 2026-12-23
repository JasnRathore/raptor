/**
 * Skills: folders holding a SKILL.md (frontmatter `name`, `description`, then instructions).
 * Claude is told the names and descriptions and loads a body with tools.skills.load only
 * when a task calls for it. `/name args` loads one by hand.
 */
import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseCommandFile } from "./commands.js";
import { ToolError, type ToolNamespace } from "./tools/types.js";
import { asObject, getString } from "./tools/validate.js";

const MAX_SKILL_BYTES = 64 * 1024;
const MAX_SKILLS = 200;
/** Room for the list in the instructions; descriptions are shortened to share it. */
const CATALOG_CHARS = 12_000;
const NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

export interface Skill {
  name: string;
  description: string;
  /** The instructions, frontmatter stripped. */
  body: string;
  /** Folder of the skill, for files it refers to. */
  dir: string;
}

function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** Global skills first; a workspace skill replaces one with the same name. Never throws. */
export async function loadSkills(
  workspaceRoot: string,
  home: string,
  userHome: string = os.homedir(),
): Promise<{ skills: Skill[]; warnings: string[] }> {
  const byName = new Map<string, Skill>();
  const warnings: string[] = [];
  const realRoot = await fsp.realpath(workspaceRoot).catch(() => workspaceRoot);
  const sources = [
    // Later folders replace earlier ones by name: the shared .agents folder, then Claude Code's, then raptor's own.
    { dir: path.join(userHome, ".agents", "skills"), root: null },
    { dir: path.join(userHome, ".claude", "skills"), root: null },
    { dir: path.join(home, "skills"), root: null },
    { dir: path.join(workspaceRoot, ".agents", "skills"), root: realRoot },
    { dir: path.join(workspaceRoot, ".claude", "skills"), root: realRoot },
    { dir: path.join(workspaceRoot, ".codemode", "skills"), root: realRoot },
    { dir: path.join(workspaceRoot, ".raptor", "skills"), root: realRoot },
  ];
  for (const { dir, root } of sources) {
    const entries = await fsp.readdir(dir).catch(() => [] as string[]);
    for (const entry of entries.sort()) {
      const name = entry.toLowerCase();
      const folder = path.join(dir, entry);
      const file = path.join(folder, "SKILL.md");
      const real = await fsp.realpath(file).catch(() => null);
      if (real === null) continue;
      if (!NAME_RE.test(name)) {
        warnings.push('Ignored skill "' + entry + '": use only letters, digits, "-" and "_" in its folder name.');
        continue;
      }
      if (root !== null && !inside(root, real)) {
        warnings.push('Ignored skill "' + entry + '": it links outside the workspace.');
        continue;
      }
      try {
        if ((await fsp.stat(real)).size > MAX_SKILL_BYTES) {
          warnings.push('Ignored skill "' + entry + '": SKILL.md is larger than 64 KB.');
          continue;
        }
        const parsed = parseCommandFile(await fsp.readFile(real, "utf8"));
        byName.set(name, { name, description: parsed.description, body: parsed.template, dir: folder });
      } catch {
        warnings.push('Ignored skill "' + entry + '": it could not be read.');
      }
    }
  }
  // Workspace skills come first, so they are the last to be cut when there are many.
  const ordered = [...byName.values()].sort((a, b) => Number(inside(workspaceRoot, b.dir)) - Number(inside(workspaceRoot, a.dir)));
  return { skills: ordered.slice(0, MAX_SKILLS), warnings };
}

/** The list that goes into the instructions; empty when there are no skills. */
export function skillCatalog(skills: readonly Skill[]): string {
  if (skills.length === 0) return "";
  const share = Math.floor(CATALOG_CHARS / skills.length);
  const line = (s: Skill): string => {
    const room = Math.max(40, share - s.name.length - 5);
    return "- " + s.name + ": " + (s.description.length > room ? s.description.slice(0, room - 1) + "…" : s.description);
  };
  return (
    "Skills are instructions for particular kinds of work. When a task matches one, load it with tools.skills.load({ name }) before starting.\n" +
    skills.map(line).join("\n")
  );
}

export function createSkillsNamespace(skills: () => readonly Skill[]): ToolNamespace {
  return {
    name: "skills",
    tools: [
      {
        name: "load",
        signature: "function load(args: { name: string }): Promise<{ name: string; directory: string; instructions: string }>;",
        description: "Load the instructions of one of the listed skills.",
        run: async (args: unknown) => {
          const name = getString(asObject(args, "skills.load"), "name", "skills.load").toLowerCase();
          const skill = skills().find((s) => s.name === name);
          if (skill === undefined) throw new ToolError('skills.load: no skill named "' + name + '"');
          return { name: skill.name, directory: skill.dir, instructions: skill.body };
        },
      },
    ],
  };
}
