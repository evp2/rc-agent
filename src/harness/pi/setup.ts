import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { dirname, join, resolve } from "node:path";

import {
  CONFIG_DIR_NAME,
  createMcpExtension,
  type DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  getAgentDir,
  loadSkills,
  type McpExtensionOptions,
  type McpServerEntry,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import { layOutSkills } from "../generatedFolder";
import { type DeclaredMcpServer, type HarnessSetup, type SetupProblem, skillItem, type UnavailableServer } from "../types";
import { foldersToWorktreeRoot } from "../worktree";

type ContextFile = { path: string; content: string };

export interface ExactResources {
  settingsManager: SettingsManager;
  mcpExtension: ExtensionFactory;
  loaderOptions: Partial<ConstructorParameters<typeof DefaultResourceLoader>[0]>;
  /** The declared instruction files, then those of `found` that are inside the Worktree. */
  instructions(found: ContextFile[]): ContextFile[];
  /** Flags that give a `pi` process the Skills and instructions the session last loaded, and none of its own finding. */
  subagentArgs(): string[];
  /** Settles only if a declared server didn't connect. */
  unavailable: Promise<UnavailableServer[]>;
}

export function piSetupProblems(setup: HarnessSetup): SetupProblem[] {
  const problems: SetupProblem[] = [];
  const namespaces = new Map<string, string>();
  for (const { name, type } of setup.mcpServers) {
    const item = `MCP server '${name}'`;
    if (type === "sse") {
      problems.push({ item, reason: "Pi can't use an 'sse' server; if it also speaks streamable HTTP, declare it as 'http'" });
    }
    const namespace = name.toLowerCase().replaceAll("-", "_");
    const other = namespaces.get(namespace);
    if (other) problems.push({ item, reason: `Pi can't tell it from '${other}', because it treats '-' and '_' alike` });
    else namespaces.set(namespace, name);
  }
  for (const skill of setup.skills) {
    const { path } = skill;
    const { skills, diagnostics } = loadPiSkills(path, [join(path, "SKILL.md")]);
    if (skills.length === 0) {
      problems.push({ item: skillItem(skill), reason: `Pi won't load it: ${diagnostics.map((d) => d.message).join("; ")}` });
    }
  }
  return problems;
}

export function exactResources(
  setup: HarnessSetup,
  { cwd, agentDir, homeDir }: { cwd: string; agentDir: string; homeDir: string },
): ExactResources {
  const links = layOutSkills(setup, "skills");
  // A Skill's own folder, so that a path leading out of it works, unless Pi would take the wrong name from that folder.
  const declaredSkills = setup.skills.map(({ name, path }) => {
    const file = join(path, "SKILL.md");
    return loadPiSkills(path, [file]).skills[0]?.name === name ? file : join(links, name, "SKILL.md");
  });
  const declaredInstructions = setup.instructions.map(({ path }) => ({ path, content: readFileSync(path, "utf-8") }));

  const inWorktree = foldersToWorktreeRoot(cwd);
  const projectPrompt = (name: string): string | undefined => {
    const path = join(cwd, CONFIG_DIR_NAME, name);
    return existsSync(path) ? readFileSync(path, "utf-8").replace(/^\uFEFF/, "") : undefined;
  };
  const skillPaths = () => [...declaredSkills, ...projectSkills(cwd, inWorktree, homeDir)];
  const subagentSystem = join(setup.generatedDir, "subagent-system.md");
  const subagentAppend = join(setup.generatedDir, "subagent-append.md");
  return {
    ...declaredServers(setup),
    settingsManager: settingsWithoutResources(cwd, agentDir),
    loaderOptions: {
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      // Looked up on each load, so that /reload picks up a project's new Skills. The first Skill of a name wins.
      skillsOverride: () => loadPiSkills(cwd, skillPaths()),
      additionalPromptTemplatePaths: [join(cwd, CONFIG_DIR_NAME, "prompts")],
      systemPromptOverride: () => projectPrompt("SYSTEM.md"),
      appendSystemPromptOverride: () => {
        const text = projectPrompt("APPEND_SYSTEM.md");
        return text === undefined ? [] : [text];
      },
    },
    instructions: (found) => {
      const files = [...declaredInstructions, ...found.filter(({ path }) => inWorktree.includes(dirname(path)))];
      writeFileSync(subagentSystem, projectPrompt("SYSTEM.md") ?? "", { mode: 0o600 });
      writeFileSync(subagentAppend, [projectPrompt("APPEND_SYSTEM.md") ?? "", ...files.map(asInstructions)].join("\n\n"), { mode: 0o600 });
      return files;
    },
    subagentArgs: () => [
      "--no-skills",
      "--no-prompt-templates",
      "--no-themes",
      "--no-context-files",
      "--no-approve",
      // Pi installs the packages missing from the developer's settings otherwise.
      "--offline",
      ...skillPaths().flatMap((path) => ["--skill", path]),
      // Named even when empty, because Pi falls back to the user's own.
      "--system-prompt",
      subagentSystem,
      "--append-system-prompt",
      subagentAppend,
    ],
  };
}

function asInstructions({ path, content }: ContextFile): string {
  return `<project_instructions path="${path}">\n${content}\n</project_instructions>`;
}

function loadPiSkills(cwd: string, skillPaths: string[]) {
  return loadSkills({ cwd, agentDir: getAgentDir(), skillPaths, includeDefaults: false });
}

function projectSkills(cwd: string, inWorktree: string[], homeDir: string): string[] {
  const isProjects = (folder: string) => folder !== resolve(homeDir);
  return [
    join(cwd, CONFIG_DIR_NAME, "skills"),
    // Pi takes a Markdown file at the top of a folder it is given for a Skill, but not at the top of `.agents/skills`.
    ...inWorktree.filter(isProjects).flatMap((folder) => foldersIn(join(folder, ".agents", "skills"))),
    ...(isProjects(resolve(cwd)) ? [join(cwd, ".claude", "skills")] : []),
  ].filter((path) => existsSync(path));
}

function foldersIn(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => !name.startsWith(".") && name !== "node_modules")
    .map((name) => join(folder, name))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isDirectory());
}

/** The developer's own settings, less those that name resources: Pi installs a missing package even with extensions off. */
function settingsWithoutResources(cwd: string, agentDir: string): SettingsManager {
  const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
  const everything = manager.getGlobalSettings.bind(manager);
  manager.getGlobalSettings = () => ({ ...everything(), packages: [], extensions: [], skills: [], prompts: [], themes: [] });
  return manager;
}

function declaredServers(setup: HarnessSetup): Pick<ExactResources, "mcpExtension" | "unavailable"> {
  const names = setup.mcpServers.map(({ name }) => name);
  let settle!: (servers: UnavailableServer[]) => void;
  const unavailable = new Promise<UnavailableServer[]>((resolve) => (settle = resolve));
  const connect = createMcpExtension({
    loadConfig: () => ({ servers: setup.mcpServers.map(serverEntry), errors: [] }),
    credentials: unsavedCredentials(),
    // Pi writes what a server logs as it is, secrets included.
    logPath: devNull,
    updateConfig: () => {
      throw new Error("the server comes from the declared Harness setup");
    },
  });
  const hear = (message: string) => {
    const failed = failedServers(message, names);
    if (failed.length > 0) settle(failed);
  };
  return { unavailable, mcpExtension: (pi) => connect(hearingStartup(pi, hear)) };
}

type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

/** Pi's MCP extension tells only the user interface which servers failed, so this listens there. */
function hearingStartup(pi: ExtensionAPI, hear: (message: string) => void): ExtensionAPI {
  const listen = pi.on as (event: string, handler: Handler) => void;
  const on = (event: string, handler: Handler) =>
    listen(event, event === "session_start" ? (e, ctx) => handler(e, withNotify(ctx, hear)) : handler);
  return Object.create(pi, { on: { value: on } }) as ExtensionAPI;
}

function withNotify(ctx: ExtensionContext, notify: (message: string) => void): ExtensionContext {
  return Object.create(ctx, { ui: { value: Object.create(ctx.ui, { notify: { value: notify } }) } }) as ExtensionContext;
}

function serverEntry(server: DeclaredMcpServer): McpServerEntry {
  const config =
    server.type === "stdio"
      ? { command: server.command, args: server.args, env: literals(server.env) }
      : { url: server.url, headers: literals(server.headers) };
  return { name: server.name, config, source: "the declared Harness setup" };
}

/** Pi runs a value that starts with `!` as a command, and expands `$NAME` in any other. */
function literals(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => [key, value.replaceAll("$", () => "$$").replace(/^!/, () => "$!")]),
  );
}

function failedServers(message: string, names: string[]): UnavailableServer[] {
  if (message.startsWith("MCP failed to load")) return names.map((name) => ({ name, reason: message }));
  if (!message.startsWith("MCP servers need attention")) return [];
  return message.split("\n").flatMap((line) => {
    const [, name, reason] = /^ {2}([\w-]+): (?:failed: )?(.*)$/.exec(line) ?? [];
    return name && names.includes(name) ? [{ name, reason }] : [];
  });
}

type Credentials = NonNullable<McpExtensionOptions["credentials"]>;
type ServerState = Parameters<ReturnType<Credentials["forServer"]>["save"]>[0];

/** Pi's own store creates and rewrites a file in the developer's Pi folder. */
function unsavedCredentials(): Credentials {
  const states = new Map<string, ServerState>();
  const store: Pick<Credentials, "forServer" | "tokens" | "remove"> = {
    forServer: (name, url) => ({
      load: () => states.get(`${name} ${url}`),
      save: (state) => void states.set(`${name} ${url}`, state),
      withRefreshLock: (refresh) => refresh(),
    }),
    tokens: (name, url) => states.get(`${name} ${url}`)?.tokens,
    remove: (name, url) => states.delete(`${name} ${url}`),
  };
  return store as Credentials;
}
