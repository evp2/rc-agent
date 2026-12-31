import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";

import type { CustomAgentConfig, MCPServerConfig } from "@github/copilot-sdk";

import { frontmatterName, splitFrontmatter, withFrontmatterName } from "../../setup/items";
import { layOutSkills } from "../generatedFolder";
import { agentName, type DeclaredMcpServer, type HarnessSetup, type SetupProblem, skillItem } from "../types";
import { foldersToWorktreeRoot, foldersUp, inRepository } from "../worktree";
import { agentFileProblem, skillFileProblem } from "./skillFile";

const DECLARED = "declared";
const PROJECT_PREFIX = "project-";
const DECLARED_INSTRUCTIONS = "rc-agent-declared.instructions.md";
const SKILL_FOLDERS = [".github", ".claude", ".agents"];

export interface CopilotSetupPlace {
  projectDir: string;
  /** The environment the Copilot runtime starts with. */
  env: NodeJS.ProcessEnv;
}

/** What a session gets in place of Copilot's own discovery. */
export interface ExactSession {
  /** Holds the declared Skills and instructions the way a project would. */
  declaredDir: string;
  /** The declared Skills first: Copilot keeps the first Skill of a name. */
  skillDirectories: string[];
  mcpServers: Record<string, MCPServerConfig>;
  builtInSkills: boolean;
  builtInMcpServers: boolean;
  declaredAgents: CustomAgentConfig[];
  /** The Worktree's folders that custom agents may come from. */
  projectFolders: string[];
}

export function copilotSetupProblems(setup: HarnessSetup, { projectDir, env }: CopilotSetupPlace): SetupProblem[] {
  const configDir = env.COPILOT_HOME || join(homeOf(env), ".copilot");
  return [
    ...userHookProblems(configDir),
    ...instructionsAboveProject(projectDir),
    ...setup.skills.flatMap((skill) => {
      const problem = skillFileProblem(skill);
      return problem ? [{ item: skillItem(skill), reason: `Copilot won't load it, because ${problem}` }] : [];
    }),
    ...setup.agents.flatMap((agent) => {
      const problem = agentFileProblem(agent.path);
      return problem ? [{ item: `subagent '${agentName(agent)}'`, reason: `Copilot won't load it, because ${problem}` }] : [];
    }),
  ];
}

/** `enableFileHooks: false` stops only the project's hooks. */
function userHookProblems(configDir: string): SetupProblem[] {
  const reason = "Copilot would run this user hook, and the connector can't turn it off; move it away to use a Harness setup";
  const hooksDir = join(configDir, "hooks");
  const files = existsSync(hooksDir) ? readdirSync(hooksDir, { recursive: true, encoding: "utf-8" }) : [];
  return [
    ...files.filter((file) => /^[^.].*\.json$/i.test(basename(file))).map((file) => ({ item: join(hooksDir, file), reason })),
    ...["settings.json", "config.json"].flatMap((name) => {
      const path = join(configDir, name);
      if (!existsSync(path)) return [];
      try {
        const { hooks } = parseJsonc(readFileSync(path, "utf-8")) as { hooks?: object };
        const events = Object.entries(hooks ?? {}).filter(([, actions]) => !Array.isArray(actions) || actions.length > 0);
        return events.map(([event]) => ({ item: `${path}: hooks.${event}`, reason }));
      } catch (e) {
        return [{ item: path, reason: `can't be checked for user hooks: ${(e as Error).message}` }];
      }
    }),
  ];
}

function parseJsonc(text: string): unknown {
  const json = text
    .replace(/^\uFEFF/, "")
    .replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (token) => (token.startsWith('"') ? token : ""))
    .replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, (token) => (token === "," ? "" : token));
  return json.trim() === "" ? {} : JSON.parse(json);
}

/** Outside a repository Copilot reads every folder above, and lists none of what it read among the sources it can turn off. */
function instructionsAboveProject(projectDir: string): SetupProblem[] {
  if (inRepository(projectDir)) return [];
  return foldersUp(projectDir)
    .slice(1)
    .flatMap((folder) =>
      ["AGENTS.md", "CLAUDE.md", "GEMINI.md", join(".claude", "CLAUDE.md"), join(".github", "copilot-instructions.md")].map((name) => join(folder, name)),
    )
    .filter((path) => existsSync(path))
    .map((path) => ({
      item: path,
      reason: `Copilot would load it, because ${projectDir} isn't in a git repository; run 'git init' there, or move the file`,
    }));
}

function declaredDirOf(setup: HarnessSetup): string {
  return join(setup.generatedDir, DECLARED);
}

/** A session option names instruction folders too, but Copilot's subagents don't get what it adds. */
export function runtimeEnv(env: NodeJS.ProcessEnv, setup: HarnessSetup): NodeJS.ProcessEnv {
  return { ...env, COPILOT_CUSTOM_INSTRUCTIONS_DIRS: declaredDirOf(setup) };
}

export function layOutCopilotSetup(setup: HarnessSetup, { projectDir, env }: CopilotSetupPlace): Omit<ExactSession, "declaredAgents"> {
  const links = layOutSkills(setup, DECLARED, ".github", "skills");
  // A Skill's own folder, so that a path leading out of it works, unless Copilot would take the wrong name from that folder.
  const skills = setup.skills.map(({ name, path }) =>
    basename(path) === name || frontmatterName(readFileSync(join(path, "SKILL.md"), "utf-8")) === name ? path : join(links, name),
  );
  const declaredDir = declaredDirOf(setup);
  writeInstructions(setup, declaredDir);

  const projectFolders = foldersToWorktreeRoot(projectDir).filter((folder) => folder !== resolve(homeOf(env)));
  const projectSkills = projectFolders.flatMap((folder) => SKILL_FOLDERS.map((name) => join(folder, name, "skills")));
  return {
    declaredDir,
    skillDirectories: [...skills, ...projectSkills.filter((path) => existsSync(path)), commandsAsSkills(projectFolders, join(setup.generatedDir, "commands"))],
    mcpServers: Object.fromEntries(setup.mcpServers.map((server) => [server.name, serverConfig(server, projectDir)])),
    builtInSkills: setup.builtInSkills ?? true,
    builtInMcpServers: setup.builtInMcpServers ?? false,
    projectFolders,
  };
}

/** One file under a frontmatter of its own, so that a declared file's `applyTo` or `paths` can't narrow it. */
function writeInstructions(setup: HarnessSetup, declaredDir: string): void {
  if (setup.instructions.length === 0) return;
  const folder = join(declaredDir, ".github", "instructions");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const texts = setup.instructions.map(({ path }) => readFileSync(path, "utf-8"));
  writeFileSync(join(folder, DECLARED_INSTRUCTIONS), ['---\napplyTo: "**"\n---', ...texts].join("\n\n"));
}

/** Given as a plugin, commands would bring back the project's hooks on a resume (CLI 1.0.88). */
function commandsAsSkills(projectFolders: string[], directory: string): string {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const folder of projectFolders) {
    const from = join(folder, ".claude", "commands");
    if (!statSync(from, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const file of readdirSync(from).filter((name) => name.endsWith(".md"))) {
      const name = PROJECT_PREFIX + basename(file, ".md").replace(/[^\w.-]+/g, "-");
      if (existsSync(join(directory, name))) continue;
      const { frontmatter, body } = splitFrontmatter(readFileSync(join(from, file), "utf-8"));
      mkdirSync(join(directory, name));
      writeFileSync(join(directory, name, "SKILL.md"), `---\n${withFrontmatterName(frontmatter, name)}\n---\n${body}`);
    }
  }
  return directory;
}

function serverConfig(server: DeclaredMcpServer, projectDir: string): MCPServerConfig {
  return server.type === "stdio"
    ? {
        type: "stdio",
        command: literal(server.command),
        args: server.args.map(literal),
        env: literals(server.env),
        workingDirectory: projectDir,
        tools: ["*"],
      }
    : { type: server.type, url: literal(server.url), headers: literals(server.headers), tools: ["*"] };
}

/** Copilot expands `$NAME` and `${NAME}` in a server's configuration, and has no escape for a plain `$`. */
function literal(value: string): string {
  return value.replaceAll("$", () => "${RC_AGENT_NEVER_SET:-$}");
}

function literals(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, literal(value)]));
}

/** An agent as Copilot's own discovery reads it. */
export interface FoundAgent {
  name: string;
  displayName?: string;
  description: string;
  path?: string;
  tools?: string[];
  model?: string;
  skills?: string[];
  disableModelInvocation?: boolean;
}

/** The project's custom agents, without the MCP servers they name. */
export function projectAgents(found: FoundAgent[], projectFolders: string[]): CustomAgentConfig[] {
  // Copilot may give the path with links resolved.
  const folders = projectFolders.flatMap((folder) => [folder, realpathSync(folder)]);
  const owned = found.filter(({ path }) =>
    folders.some((folder) => path !== undefined && /^\.(github|claude)[\\/]agents[\\/]/.test(relative(folder, path))),
  );
  return owned.map((agent) => customAgent(agent, `${PROJECT_PREFIX}${agent.name}`));
}

function customAgent({ displayName, description, path, tools, model, skills, disableModelInvocation }: FoundAgent, name: string): CustomAgentConfig {
  return {
    name,
    ...(displayName ? { displayName } : {}),
    description,
    prompt: splitFrontmatter(readFileSync(path!, "utf-8")).body.trim(),
    tools: !tools || tools.includes("*") ? null : tools,
    ...(model ? { model } : {}),
    ...(skills ? { skills } : {}),
    ...(disableModelInvocation ? { infer: false } : {}),
  };
}

/** Has `discover` read each declared subagent as it would a project's, and names those it drops in `missing`. */
export async function declaredAgents(
  setup: HarnessSetup,
  discover: (projectDir: string) => Promise<FoundAgent[]>,
): Promise<{ agents: CustomAgentConfig[]; missing: string[] }> {
  const read = await Promise.all(
    setup.agents.map(async (agent, index) => {
      const { name: ownName, path } = agent;
      // A folder for each, because Copilot keeps only one of any that give themselves the same name.
      const projectDir = join(setup.generatedDir, "agents", String(index));
      const folder = join(projectDir, ".github", "agents");
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      symlinkSync(path, join(folder, `${ownName.split(":").at(-1)}.agent.md`));
      const [found] = await discover(projectDir);
      const name = agentName(agent);
      return { name, config: found && customAgent({ ...found, path }, name) };
    }),
  );
  return {
    agents: read.flatMap(({ config }) => config ?? []),
    missing: read.filter(({ config }) => !config).map(({ name }) => name),
  };
}

export function strayInstructionSources(sources: { id: string; location: string }[]): string[] {
  return sources.filter(({ location }) => location === "user" || location === "plugin").map(({ id }) => id);
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}
