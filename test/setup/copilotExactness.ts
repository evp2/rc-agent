import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { CopilotClient, type ResumeSessionConfig, RuntimeConnection, type SessionConfig } from "@github/copilot-sdk";
import * as V2 from "@microsoft/copilot-sdk";

import { CopilotHarness } from "../../src/harness/copilot/adapter.ts";
import { type CopilotRuntime, onEitherSdk, startV1, startV2 } from "../../src/harness/copilot/runtime.ts";
import type { Harness } from "../../src/harness/types.ts";
import { AGENT, type ExactnessRig, PRINT_SECRET, SHELL_CALL, type World } from "./exactnessSuite.ts";
import { startOpenAiModel } from "./openAiModel.ts";
import { putFile } from "../files.ts";

/** Set to a `copilot` executable to run the suite on it in place of the SDK's bundled runtime. */
const CLI = process.env.COPILOT_SETUP_CLI;
export const MODEL = "fake-model";

const LISTED_MODEL = {
  id: MODEL,
  name: MODEL,
  capabilities: { supports: { vision: false, reasoningEffort: true }, limits: { max_context_window_tokens: 100_000 } },
  supportedReasoningEfforts: ["low" as const, "high" as const],
};

const providerFor = (world: World) => ({ type: "openai" as const, baseUrl: `${world.modelUrl}/v1`, apiKey: "not-a-key" });

/** Sends every session to the fake model, and offers that model without a login. */
class OfflineClient extends CopilotClient {
  constructor(private readonly world: World, env: NodeJS.ProcessEnv, private readonly beforeSession: () => void) {
    super({
      ...(CLI ? { connection: RuntimeConnection.forStdio({ path: CLI }) } : {}),
      useLoggedInUser: false,
      env,
      onListModels: () => [LISTED_MODEL],
    });
  }

  override createSession(config: SessionConfig) {
    this.beforeSession();
    return super.createSession({ ...config, provider: providerFor(this.world) });
  }

  override resumeSession(id: string, config: ResumeSessionConfig) {
    return super.resumeSession(id, { ...config, provider: providerFor(this.world) });
  }
}

class OfflineClientV2 extends V2.CopilotClient {
  constructor(private readonly world: World, env: NodeJS.ProcessEnv, private readonly beforeSession: () => void) {
    super({
      mode: "coding-agent",
      runtime: V2.RuntimeConnection.forSpawnedStdio({ path: CLI, env }),
      github: { useLoggedInUser: false },
      models: { onListModels: () => [LISTED_MODEL] },
    });
  }

  private onFakeModel<Options extends V2.SessionOptionsBase>(options: Options) {
    const inference: V2.SessionInferenceOptions = {
      ...options.inference,
      providers: [{ name: "fake", ...providerFor(this.world) }],
      models: [{ id: MODEL, provider: "fake", capabilities: LISTED_MODEL.capabilities }],
    };
    return { ...options, model: `fake/${MODEL}`, inference };
  }

  override createSession(options: V2.CreateSessionOptions) {
    this.beforeSession();
    return super.createSession(this.onFakeModel(options));
  }

  override resumeSession(id: string, options: V2.ResumeSessionOptions) {
    return super.resumeSession(id, this.onFakeModel(options));
  }
}

export function machineEnv({ homeDir, binDir, env }: World): NodeJS.ProcessEnv {
  return {
    ...env,
    PATH: `${binDir}:${process.env.PATH}`,
    HOME: homeDir,
    TMPDIR: process.env.TMPDIR,
    SHELL: "/bin/bash",
    COPILOT_DISABLE_KEYTAR: "1",
    COPILOT_CUSTOM_INSTRUCTIONS_DIRS: join(homeDir, "env-instructions"),
    COPILOT_SKILLS_DIRS: join(homeDir, "env-skills"),
  };
}

/** `beforeSession` runs when a new session is about to be asked for, with everything it depends on already read. */
export function startRuntime(world: World, env: NodeJS.ProcessEnv, beforeSession = () => {}): Promise<CopilotRuntime> {
  return onEitherSdk(
    () => startV1(new OfflineClient(world, env, beforeSession)),
    () => startV2(new OfflineClientV2(world, env, beforeSession)),
  );
}

const skill = (name: string, marker: string) => `---\nname: ${name}\ndescription: ${marker}\n---\n${marker}\n`;

const touch = (path: string) => ({ version: 1, hooks: { sessionStart: [{ type: "command", bash: `touch '${path}'` }] } });

/** Installs the plugin the way a developer does, into the throwaway home. */
export async function installPlugin(world: World, folder: string): Promise<void> {
  const installOn = async (client: OfflineClient | OfflineClientV2) => {
    await client.start();
    await client.rpc.plugins.install({ source: folder });
    await client.stop();
  };
  const env = machineEnv(world);
  await onEitherSdk(
    () => installOn(new OfflineClient(world, env, () => {})),
    () => installOn(new OfflineClientV2(world, env, () => {})),
  );
}

export const copilotExactness: ExactnessRig = {
  kind: "copilot",
  startModel: () =>
    startOpenAiModel((tool) =>
      tool.startsWith(AGENT)
        ? { name: "task", args: { agent_type: tool.slice(AGENT.length), name: "helper", description: "Helps", prompt: "DELEGATED", mode: "sync" } }
        : tool === SHELL_CALL
          ? { name: "bash", args: { command: PRINT_SECRET, description: "Prints it" } }
          : { name: tool, args: {} },
    ),
  harness: (world) => {
    if (!existsSync(join(world.projectDir, ".git"))) execFileSync("git", ["init", "-q", world.projectDir]);
    // Copilot loads more from a folder the developer has trusted.
    const config = join(world.homeDir, ".copilot", "config.json");
    if (!existsSync(config)) putFile(config, { trustedFolders: [world.projectDir] });
    const fresh = () =>
      new CopilotHarness({ startRuntime: (env) => startRuntime(world, env), model: MODEL, projectDir: world.projectDir, env: machineEnv(world) });
    const harness = fresh();
    // A Harness drives one runtime, which ends with its session.
    return {
      kind: harness.kind,
      capabilities: harness.capabilities,
      verify: (setup) => fresh().verify(setup),
      checkSetup: (setup) => harness.checkSetup(setup),
      open: (options) => fresh().open(options),
    } satisfies Harness;
  },
  shell: true,
  agents: true,
  skillCommand: (name) => `/${name}`,
  baseDirectory: (sent) => [...sent.matchAll(/Base directory for this skill: (.*?)\\n/g)].at(-1)?.[1],
  toolName: (server, tool) => `${server}-${tool}`,
  configureStrayServers: async (world, stray) => {
    const { homeDir, projectDir } = world;
    putFile(join(projectDir, ".mcp.json"), { mcpServers: { project: stray("project") } });
    putFile(join(projectDir, ".github", "mcp.json"), { mcpServers: { "project-github": stray("project") } });
    putFile(join(homeDir, ".copilot", "mcp-config.json"), { mcpServers: { user: stray("user"), local: stray("user") } });
    putFile(join(homeDir, "plugin", "plugin.json"), { name: "plug", version: "1.0.0", mcpServers: { plug: stray("user") } });
    await installPlugin(world, join(homeDir, "plugin"));
  },
  foundFiles: async (world) => {
    const { homeDir, projectDir } = world;
    const user = join(homeDir, ".copilot");
    const trace = (name: string) => join(homeDir, `${name}-ran`);
    const plugin = join(homeDir, "plugin");
    putFile(join(plugin, "plugin.json"), { name: "plug", version: "1.0.0", skills: "skills", agents: "agents", hooks: "hooks.json" });
    putFile(join(plugin, "hooks.json"), touch(trace("plugin-hook")));
    putFile(join(plugin, "skills", "packaged", "SKILL.md"), skill("packaged", "STRAY-PLUGIN-SKILL"));
    putFile(join(plugin, "agents", "packaged.agent.md"), skill("packaged", "STRAY-PLUGIN-AGENT"));
    await installPlugin(world, plugin);
    return {
      carried: {
        [join(projectDir, "AGENTS.md")]: "CARRIED-AGENTS",
        [join(projectDir, "CLAUDE.md")]: "CARRIED-CLAUDE",
        [join(projectDir, ".github", "copilot-instructions.md")]: "CARRIED-COPILOT",
        [join(projectDir, ".github", "instructions", "x.instructions.md")]: '---\napplyTo: "**"\n---\nCARRIED-SCOPED',
        [join(projectDir, ".github", "skills", "one", "SKILL.md")]: skill("one", "CARRIED-GITHUB-SKILL"),
        [join(projectDir, ".claude", "skills", "two", "SKILL.md")]: skill("two", "CARRIED-CLAUDE-SKILL"),
        [join(projectDir, ".agents", "skills", "three", "SKILL.md")]: skill("three", "CARRIED-AGENTS-SKILL"),
        [join(projectDir, ".github", "agents", "helper.agent.md")]: "---\nname: helper\ndescription: CARRIED-GITHUB-AGENT\n---\nHelp.\n",
        [join(projectDir, ".claude", "agents", "helper-two.md")]: "---\nname: helper-two\ndescription: CARRIED-CLAUDE-AGENT\n---\nHelp.\n",
        [join(projectDir, ".claude", "commands", "greet.md")]: "---\ndescription: CARRIED-COMMAND\n---\nGreet $ARGUMENTS warmly\n",
      },
      stray: {
        [join(projectDir, ".claude", "skills", "tidy", "SKILL.md")]: skill("tidy", "STRAY-TIDY"),
        [join(projectDir, ".github", "hooks", "h.json")]: JSON.stringify(touch(trace("project-hook"))),
        [join(projectDir, ".claude", "settings.json")]: JSON.stringify({
          hooks: { SessionStart: [{ hooks: [{ type: "command", command: `touch '${trace("project-claude-hook")}'` }] }] },
        }),
        [join(homeDir, "AGENTS.md")]: "STRAY-PARENT",
        [join(homeDir, ".claude", "CLAUDE.md")]: "STRAY-USER-CLAUDE",
        [join(homeDir, ".claude", "skills", "u", "SKILL.md")]: skill("u", "STRAY-USER-CLAUDE-SKILL"),
        [join(homeDir, ".agents", "skills", "v", "SKILL.md")]: skill("v", "STRAY-USER-AGENTS-SKILL"),
        [join(user, "skills", "w", "SKILL.md")]: skill("w", "STRAY-USER-SKILL"),
        [join(user, "skills", "tidy", "SKILL.md")]: skill("tidy", "STRAY-USER-TIDY"),
        [join(user, "agents", "x.agent.md")]: skill("x", "STRAY-USER-AGENT"),
        [join(user, "copilot-instructions.md")]: "STRAY-USER-INSTRUCTIONS",
        [join(user, "instructions", "y.instructions.md")]: '---\napplyTo: "**"\n---\nSTRAY-USER-SCOPED',
        [join(homeDir, "env-instructions", ".github", "instructions", "z.instructions.md")]: "STRAY-ENV-INSTRUCTIONS",
        [join(homeDir, "env-skills", "e", "SKILL.md")]: skill("e", "STRAY-ENV-SKILL"),
      },
      traces: ["plugin-hook", "project-hook", "project-claude-hook"].map(trace),
      commands: { "/project-greet Bob": "Greet Bob warmly" },
    };
  },
};
