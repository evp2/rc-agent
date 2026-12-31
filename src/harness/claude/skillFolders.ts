import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, normalize } from "node:path";

import { frontmatterText, splitFrontmatter } from "../../setup/items";
import type { DeclaredSkill } from "../types";

/** A command that Claude runs itself, where a relative path starts from the project, or else what may be a path. */
const COMMAND_OR_PATH = /```![^]*?```|!`[^`]*`|(?<![^\s"'`(<[|,;=*])[^\s"'`<>()[\]{}|;,:=*?#&$!\\]+/g;

export function withPluginRoot(text: string, root: string): string {
  return text.replaceAll("${CLAUDE_PLUGIN_ROOT}", () => root);
}

/** Fills `folder` with a folder per Skill, each a copy of its SKILL.md beside links to the rest, because Claude takes a Skill's name from its folder. */
export function placeSkills(skills: DeclaredSkill[], folder: string): void {
  for (const skill of skills) {
    const to = join(folder, skill.name);
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const name of readdirSync(skill.path)) {
      if (name.toLowerCase() !== "skill.md") symlinkSync(join(skill.path, name), join(to, name));
    }
    writeFileSync(join(to, "SKILL.md"), skillFile(skill));
  }
}

function skillFile({ path, plugin }: DeclaredSkill): string {
  const text = readFileSync(join(path, "SKILL.md"), "utf-8");
  const filled = plugin ? withPluginRoot(text, plugin.path) : text;
  const { body } = splitFrontmatter(filled);
  const frontmatter = filled.slice(0, filled.length - body.length);
  const ownBody = withRealPaths(body, path).replaceAll("${CLAUDE_SKILL_DIR}", () => path);
  const note = `This Skill's real folder is \`${path}\`. Relative paths to the files that come with it, here and in those files, start from there.`;
  // Claude describes a Skill that has no description by its first line, and may cut the end off a long one.
  return frontmatterText(filled, "description") ? `${frontmatter}${note}\n\n${ownBody}` : `${frontmatter}${ownBody}\n\n${note}\n`;
}

/** Makes absolute each path that leads out of `folder` to something that is there. */
function withRealPaths(text: string, folder: string): string {
  return text.replace(COMMAND_OR_PATH, (found) => {
    if (!/^(?:[\w.][^/]*\/)*\.\.\//.test(found)) return found;
    const path = [found, found.replace(/\.+$/, "")].find((path) => /^(?:\.\.\/)+(?!\.\.?\/?$)[^/]/.test(normalize(path)) && existsSync(join(folder, path)));
    return path ? join(folder, path) + found.slice(path.length) : found;
  });
}
