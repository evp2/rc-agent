import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import type { McpServerConfig, Options, Settings } from "@anthropic-ai/claude-agent-sdk";

import { expandHome } from "../../setup/home";
import { frontmatterName, splitFrontmatter, withFrontmatterName } from "../../setup/items";
import { emptyGenerated } from "../generatedFolder";
import type { DeclaredAgent, HarnessSetup, SetupProblem } from "../types";
import { foldersToWorktreeRoot, foldersUp } from "../worktree";
import { developersOwn, mainClone, NO_HELPERS, userConfigDir } from "./routing";
import { placeSkills, withPluginRoot } from "./skillFolders";

/** The name in front of a declared Skill whose own name a project Skill has. */
export const DECLARED_PREFIX = "declared";

export type SetupOptions = Pick<Options, "additionalDirectories" | "env" | "plugins" | "settingSources" | "strictMcpConfig"> & { settings: Settings };

/** An empty value beats one from the project's own `env`. */
const switches = (builtInSkills: boolean) => ({
  CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1",
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: builtInSkills ? "" : "1",
  DISABLE_DOCTOR_COMMAND: builtInSkills ? "" : "1",
});

/** What a session gets in place of Claude's own discovery. `projectDir` has its links resolved, as Claude does. */
export function layOutSetup(setup: HarnessSetup, projectDir: string, connectorEnv: NodeJS.ProcessEnv): SetupOptions {
  const taken = projectSkills(projectDir);
  const clashing = setup.skills.filter(({ name }) => taken.some((skill) => same(skill.folder, name)));
  const hidden = taken.filter((skill) => setup.skills.some(({ name }) => same(skill.folder, name) || same(skill.name, name)));

  const dir = join(setup.generatedDir, "declared");
  emptyGenerated(setup);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  placeSkills(setup.skills.filter((skill) => !clashing.includes(skill)), join(dir, ".claude", "skills"));
  // Not `.claude/rules`: a file there with `paths` frontmatter would load only for matching files.
  if (setup.instructions.length > 0) {
    writeFileSync(join(dir, "CLAUDE.md"), setup.instructions.map(({ path }) => readFileSync(path, "utf-8")).join("\n\n"));
  }
  const pluginsDir = join(setup.generatedDir, "plugins");
  const plugins = [...new Set(setup.agents.map(({ plugin }) => plugin.name))].map((name) => {
    const plugin = putPlugin(pluginsDir, name);
    copyAgents(setup.agents.filter((agent) => agent.plugin.name === name), join(plugin, "agents"));
    return plugin;
  });
  if (clashing.length > 0) {
    const plugin = putPlugin(pluginsDir, DECLARED_PREFIX);
    placeSkills(clashing, join(plugin, "skills"));
    plugins.push(plugin);
  }

  const { env, settings } = developersOwn(connectorEnv);
  const builtInSkills = setup.builtInSkills ?? true;
  return {
    settingSources: ["project", "local"],
    strictMcpConfig: true,
    // The one route that keeps a Skill's bare name and gives subagents the instructions too.
    additionalDirectories: [dir],
    ...(plugins.length > 0 ? { plugins: plugins.map((path) => ({ type: "local" as const, path })) } : {}),
    env: { ...env, ...switches(builtInSkills) },
    settings: {
      ...settings,
      ...NO_HELPERS,
      // A project's own `env` beats the one above, but not this one.
      env: switches(builtInSkills),
      disableAllHooks: true,
      disableBundledSkills: !builtInSkills,
      claudeMdExcludes: instructionsOutsideWorktree(projectDir, connectorEnv),
      // The other built-in plugin loads `AGENTS.md`, so it stays.
      enabledPlugins: { "cc-plugin-plugin-authoring@builtin": builtInSkills },
      skillOverrides: Object.fromEntries(hidden.map(({ folder }) => [folder, "off"])),
    },
  };
}

/** One of the connector's own, because a declared plugin's folder would bring its hooks, its MCP servers and every Skill a second time. */
function putPlugin(folder: string, name: string): string {
  const plugin = join(folder, name);
  mkdirSync(join(plugin, ".claude-plugin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version: "0.0.0" }));
  return plugin;
}

/** Claude names a subagent after the folders it is in, and skips a file that is a link. */
function copyAgents(agents: DeclaredAgent[], folder: string): void {
  for (const { name, path, plugin } of agents) {
    const copy = join(folder, ...`${name}.md`.split(":"));
    mkdirSync(dirname(copy), { recursive: true });
    const { frontmatter, body } = splitFrontmatter(readFileSync(path, "utf-8"));
    // Named even if it names itself, because Claude drops one whose name isn't text.
    const text = `---\n${withFrontmatterName(frontmatter, name.split(":").at(-1)!)}\n---\n${body}`;
    writeFileSync(copy, withPluginRoot(text, plugin.path));
  }
}

const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The project's Skills by folder, which is what Claude calls them, and by the name they give themselves. */
function projectSkills(projectDir: string): { folder: string; name: string }[] {
  const folders = foldersToWorktreeRoot(projectDir);
  const main = mainClone(folders.at(-1)!);
  return [...folders, ...(main ? [main] : [])].flatMap((root) => {
    const skills = join(root, ".claude", "skills");
    if (!statSync(skills, { throwIfNoEntry: false })?.isDirectory()) return [];
    return readdirSync(skills).flatMap((folder) => {
      const file = join(skills, folder, "SKILL.md");
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return [];
      return [{ folder, name: frontmatterName(readFileSync(file, "utf-8")) ?? folder }];
    });
  });
}

/** Claude walks up from the project to the file system's root, and matches these as glob patterns. */
function instructionsOutsideWorktree(projectDir: string, env: NodeJS.ProcessEnv): string[] {
  const inside = foldersToWorktreeRoot(projectDir);
  const outside = [...foldersUp(projectDir), dirname(userConfigDir(env))].filter((folder) => !inside.includes(folder));
  return [...new Set(outside)].flatMap((folder) =>
    ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/CLAUDE.md", ".claude/AGENTS.md", ".claude/rules/**"].map(
      (name) => `${folder === "/" ? "" : literally(folder)}/${name}`,
    ),
  );
}

/** For a path that is matched as a glob pattern. */
function literally(path: string): string {
  return path.replace(/[\\*?[\]{}()!+@|]/g, "\\$&");
}

/** Claude keeps these names for servers of its own, and drops a declared one's tools without a word. */
const CLAUDE_SERVER_NAMES = ["ide", "computer-use", "claude-in-chrome"];

export function serverNameProblems(setup: HarnessSetup): SetupProblem[] {
  return setup.mcpServers
    .filter(({ name }) => CLAUDE_SERVER_NAMES.includes(name.toLowerCase()))
    .map(({ name }) => ({ item: `MCP server '${name}'`, reason: "Claude keeps this name for a server of its own; declare it under another" }));
}

export function pluginNameProblems(setup: HarnessSetup): SetupProblem[] {
  const taken = setup.agents.find(({ plugin }) => same(plugin.name, DECLARED_PREFIX));
  return taken ? [{ item: `plugin '${taken.plugin.name}'`, reason: "the connector gives this name to a plugin of its own on Claude, so its subagents can't be told apart" }] : [];
}

export function claudeServers(setup: HarnessSetup): Record<string, McpServerConfig> {
  return Object.fromEntries(setup.mcpServers.map(({ name, ...config }) => [name, config]));
}

/** Claude drops an import from outside the project without a word, so each one is refused instead. */
export function importProblems(setup: HarnessSetup): SetupProblem[] {
  return setup.instructions.flatMap(({ path }) =>
    importsIn(readFileSync(path, "utf-8"), dirname(path)).map((name) => ({
      item: path,
      reason: `Claude wouldn't load '@${name}' from a declared instruction file; declare that file under 'instructions' too, and remove the '@'`,
    })),
  );
}

function importsIn(text: string, folder: string): string[] {
  const prose = text.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").replace(/`[^`\n]*`/g, "");
  return [...prose.matchAll(/(?:^|\s)@([^\s@]+)/g)]
    .map(([, name]) => name.replace(/[.,;:!?)]+$/, ""))
    .filter((name) => name && existsSync(resolve(folder, expandHome(name))));
}
