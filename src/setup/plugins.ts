import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

import type { DeclaredAgent, DeclaredSkill } from "../harness/types";
import { findSkill, frontmatterHas, frontmatterName, ITEM_NAME, requireFolder } from "./items";
import { reasonFor, Refusal, unreadable } from "./refusal";
import type { Located } from "./sources";

const MANIFESTS = [join(".claude-plugin", "plugin.json"), "plugin.json"];

export interface FoundPlugin {
  name: string;
  skills: DeclaredSkill[];
  agents: DeclaredAgent[];
  problems: string[];
}

/** Without `withAgents`, nothing about subagents is read, for a Harness that has none. */
export function findPlugin(located: Located, { withAgents }: { withAgents: boolean }): FoundPlugin {
  const folder = located.at;
  requireFolder(folder);
  const manifest = readManifest(folder);

  const plugin = { name: manifest.name, path: folder };

  const problems: string[] = [];
  /** Calls `find` on each one, keeping what is wrong with any of them. */
  const each = <T, R>(from: T[], find: (one: T) => R[]): R[] =>
    from.flatMap((one) => {
      try {
        return find(one);
      } catch (e) {
        problems.push(reasonFor(e));
        return [];
      }
    });

  const skillFolders = each(pathsIn(manifest, "skills", folder, problems), skillFoldersAt);
  const agentFiles = withAgents ? each(pathsIn(manifest, "agents", folder, problems), agentFilesAt) : [];
  const leftOut = !withAgents && (manifest.agents !== undefined || existsSync(join(folder, "agents")));
  if (skillFolders.length + agentFiles.length + problems.length === 0 && !leftOut) {
    throw new Refusal(`no Skills or subagents in ${folder}; Skills go in 'skills', or where the 'skills' of its manifest says`);
  }
  const skills = each([...new Set(skillFolders)], (at) => {
    const name = at === folder ? located.name : basename(at);
    return [{ ...findSkill({ at, name }), plugin }];
  });
  const byPath = new Map(agentFiles.map((file) => [file.path, file]));
  const agents = each([...byPath.values()], (file) => [{ ...findAgent(file), plugin }]);
  return { name: manifest.name, skills, agents, problems };
}

interface Manifest {
  at: string;
  name: string;
  skills?: unknown;
  agents?: unknown;
}

function readManifest(folder: string): Manifest {
  const at = MANIFESTS.map((name) => join(folder, name)).find((path) => existsSync(path));
  if (!at) throw new Refusal(`no plugin manifest, ${MANIFESTS.join(" or ")}, in ${folder}`);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(at, "utf-8").replace(/^\uFEFF/, ""));
  } catch (e) {
    throw new Refusal(`${at} ${unreadable(e)}`);
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) throw new Refusal(`${at} must be a JSON object`);
  const { name, skills, agents } = json as Record<string, unknown>;
  if (typeof name !== "string" || name === "") throw new Refusal(`${at} has no 'name'`);
  if (!ITEM_NAME.test(name)) throw new Refusal(`a plugin can't be named '${name}'; use letters, digits, '-', '_' and '.'`);
  return { at, name, skills, agents };
}

/** The paths a manifest lists under `key`, or the usual folder of that name if it lists none and there is one. */
function pathsIn(manifest: Manifest, key: "skills" | "agents", folder: string, problems: string[]): string[] {
  const value = manifest[key];
  if (value === undefined) return existsSync(join(folder, key)) ? [join(folder, key)] : [];
  const listed: unknown[] = Array.isArray(value) ? value : [value];
  if (!listed.every((path): path is string => typeof path === "string" && path !== "")) {
    problems.push(`'${key}' in ${manifest.at} must be a path or a list of paths`);
    return [];
  }
  return listed.flatMap((path) => {
    const at = resolve(folder, path);
    const fromFolder = relative(folder, at);
    const leaves = isAbsolute(path) || fromFolder === ".." || fromFolder.startsWith(`..${sep}`);
    if (!leaves && existsSync(at)) return [at];
    problems.push(`'${key}' in ${manifest.at} names '${path}', which ${leaves ? "is outside the plugin's folder" : "isn't there"}`);
    return [];
  });
}

/** `at` itself if it is a Skill, or else the Skills directly inside it. */
function skillFoldersAt(at: string): string[] {
  const isSkill = (folder: string) => existsSync(join(folder, "SKILL.md"));
  requireFolder(at);
  if (isSkill(at)) return [at];
  const inside = readdirSync(at)
    .sort()
    .map((name) => join(at, name))
    .filter(isSkill);
  if (inside.length === 0) throw new Refusal(`no SKILL.md in ${at} or in a folder inside it`);
  return inside;
}

interface AgentFile {
  path: string;
  /** The folders between the one listed and the file, which Claude makes part of a subagent's name. */
  folders: string[];
}

function agentFilesAt(at: string): AgentFile[] {
  if (!statSync(at).isDirectory()) return [{ path: at, folders: [] }];
  // A file with no frontmatter at all is taken for a note about the others.
  return markdownIn(at).filter(({ path }) => /^\uFEFF?---\r?\n/.test(readFileSync(path, "utf-8")));
}

function markdownIn(folder: string, folders: string[] = [], seen: string[] = []): AgentFile[] {
  const real = realpathSync(folder);
  if (seen.includes(real)) return [];
  return readdirSync(folder)
    .sort()
    .flatMap((name) => {
      const path = join(folder, name);
      const stats = statSync(path, { throwIfNoEntry: false });
      if (stats?.isDirectory()) return markdownIn(path, [...folders, name], [...seen, real]);
      return stats?.isFile() && name.endsWith(".md") ? [{ path, folders }] : [];
    });
}

function findAgent({ path, folders }: AgentFile): Pick<DeclaredAgent, "name" | "path"> {
  const text = readFileSync(path, "utf-8");
  if (!frontmatterHas(text, "description")) throw new Refusal(`${path} is no subagent definition, because it has no description in its frontmatter`);
  const own = frontmatterName(text)?.trim();
  const name = own && canNameFile(own) ? own : basename(path).replace(/(\.agent)?\.md$/, "");
  if (name === "") throw new Refusal(`${path} gives its subagent no name`);
  return { name: [...folders, name].join(":"), path };
}

/** Harnesses take any name, but it becomes a file's here. */
function canNameFile(name: string): boolean {
  return !/[/\\:\p{Cc}]|^\.+$/u.test(name) && Buffer.byteLength(name) <= 200;
}
