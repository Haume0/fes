import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ACCOUNTS } from "./agents.ts";
import type { Profile } from "./db.ts";

// The mention is how the user names it in a message, such as claude@low-poly.
export type Skill = { name: string; mention: string; description: string; from: Profile["agent"] | ".agents"; folder: string };

// Of the installed agent and its plugins. "synced" is what Claude Code gets from claude.ai.
const INSTALLED = ["skills/*/SKILL.md", "skills/synced/*/*/SKILL.md", "plugins/synced/*/*/skills/*/SKILL.md", "plugins/cache/*/*/*/skills/*/SKILL.md"];

// The skills of all agents on this computer and in this project. Read each time, so that a synced change counts at once.
export function listSkills(cwd: string): Skill[] {
  const places: [Skill["from"], string, string[]][] = [
    ["claude", ACCOUNTS.claude.installedHome, INSTALLED],
    ["codex", ACCOUNTS.codex.installedHome, [...INSTALLED, "skills/.system/*/SKILL.md"]],
    ["opencode", join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "opencode"), ["skill/*/SKILL.md", "skills/*/SKILL.md"]],
    ["antigravity", join(homedir(), ".gemini/config"), ["skills/*/SKILL.md"]],
    [".agents", join(homedir(), ".agents"), ["skills/*/SKILL.md"]],
    ["claude", join(cwd, ".claude"), ["skills/*/SKILL.md"]],
    ["codex", join(cwd, ".codex"), ["skills/*/SKILL.md"]],
    ["opencode", join(cwd, ".opencode"), ["skill/*/SKILL.md", "skills/*/SKILL.md"]],
    [".agents", join(cwd, ".agents"), ["skills/*/SKILL.md"]],
  ];
  const skills = new Map<string, Skill>();
  for (const [from, home, patterns] of places) {
    if (!existsSync(home)) continue;
    const files = patterns.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: home, absolute: true, followSymlinks: true })]).filter((file) => existsSync(file));
    // Older versions of a plugin can still be there. The newest one counts, and the one of the project before all others.
    for (const file of files.sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)) {
      const folder = dirname(file);
      const { name = basename(folder), description = "" } = readHeader(readFileSync(file, "utf8"));
      const mention = `${from}@${name}`;
      skills.set(mention, { name, mention, description, from, folder });
    }
  }
  return [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function readHeader(text: string): { name?: string; description?: string } {
  const header = text.match(/^\uFEFF?---\r?\n([^]*?)\r?\n---/)?.[1] ?? "";
  try {
    const { name, description } = (Bun.YAML.parse(header) ?? {}) as Record<string, unknown>;
    return { name: name ? String(name) : undefined, description: description ? String(description) : undefined };
  } catch {
    // Many descriptions have a colon, which YAML does not allow without quotes but the agents do.
    const field = (key: string) => header.match(new RegExp(`^${key}:[ \\t]*(.+)$`, "m"))?.[1]?.trim();
    return { name: field("name"), description: field("description") };
  }
}

// What the agent does not have itself. All but Claude Code also read the .agents folders.
export function skillsOfOthers(cwd: string, agent: Profile["agent"]) {
  const skills = listSkills(cwd);
  const own = skills.filter(({ from }) => from === agent || (from === ".agents" && agent !== "claude")).map(({ name }) => name);
  // The ones Codex comes with, such as imagegen, need its own tools, so only the user can choose them for another agent.
  return skills.filter(({ name, folder }) => !own.includes(name) && !folder.includes(".system"));
}

// Agents write the skill of a plugin as plugin:skill.
export const findSkill = (cwd: string, name: string) => listSkills(cwd).find((skill) => [skill.mention, skill.name].includes(name) || skill.name === name.split(":").at(-1));

// "claude@low-poly", without the punctuation after it
export const MENTION = /(?<![^\s("'])((?:claude|codex|opencode|antigravity|\.agents)@[^\s,;:!?()"'’]*[^\s,;:!?()"'’.])/g;

export function mentionedSkills(cwd: string, text: string) {
  const mentions = text.match(MENTION);
  return mentions ? listSkills(cwd).filter(({ mention }) => mentions.includes(mention)) : [];
}

// They come after the message, because agents only recognize a command at its very start.
export const withSkills = (text: string, skills: Skill[]) => (skills.length > 0 ? [text, "Use these skills for it:", ...skills.map(readSkill)].join("\n\n") : text);

export const readSkill = ({ name, folder }: Skill) =>
  `This is the full text of the skill ${name}, which the user gives you to follow. Its other files are in the folder ${folder}: open the ones you need there by their full path, also when that is outside the project.\n\n${readFileSync(join(folder, "SKILL.md"), "utf8")}`;
