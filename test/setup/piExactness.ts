import { join } from "node:path";

import { PiHarness } from "../../src/harness/pi/adapter.ts";
import { startAnthropicModel } from "./anthropicModel.ts";
import { type ExactnessRig, PRINT_SECRET, SHELL_CALL, type World } from "./exactnessSuite.ts";
import { putFile } from "../files.ts";

const MODEL = "claude-sonnet-4-5";

const agentDir = ({ homeDir }: World) => join(homeDir, ".pi", "agent");

const skill = (name: string, marker: string) => `---\nname: ${name}\ndescription: ${marker}\n---\n${marker}\n`;

export const piExactness: ExactnessRig = {
  kind: "pi",
  startModel: () =>
    startAnthropicModel((tool) =>
      tool.startsWith("subagent")
        ? { name: "subagent", input: { prompt: tool.slice("subagent ".length) || "/skill:tidy", description: "Tidies" } }
        : tool === SHELL_CALL
          ? { name: "bash", input: { command: PRINT_SECRET } }
          : { name: "codemode", input: { code: `return await tools.${tool}({})` } },
    ),
  harness: (world) => {
    // Pi runs in this process and takes its folders from the environment.
    for (const key of Object.keys(process.env)) {
      if (/(_API_KEY|_AUTH_TOKEN|_OAUTH_TOKEN|_TOKEN)$|^AWS_|_proxy$/i.test(key)) delete process.env[key];
    }
    Object.assign(process.env, world.env, { HOME: world.homeDir });
    process.env.PI_CODING_AGENT_DIR = agentDir(world);
    process.env.PI_OFFLINE = "1";
    putFile(join(agentDir(world), "models.json"), { providers: { anthropic: { baseUrl: world.modelUrl, apiKey: "not-a-key" } } });
    putFile(join(agentDir(world), "settings.json"), {
      defaultProvider: "anthropic",
      defaultModel: MODEL,
      packages: [join(world.homeDir, "package")],
      skills: [join(world.homeDir, "more-skills")],
    });
    return new PiHarness({ provider: { type: "anthropic" }, projectDir: world.projectDir, homeDir: world.homeDir });
  },
  shell: true,
  skillCommand: (name) => `/skill:${name}`,
  baseDirectory: (sent) => [...sent.matchAll(/References are relative to (.*?)\.\\n/g)].at(-1)?.[1],
  toolName: (server, tool) => `mcp__${server}__${tool}`,
  subagent: {
    requests: (requests) =>
      requests.filter((request) => !(JSON.parse(request) as { tools: { name: string }[] }).tools.some(({ name }) => name === "subagent")),
    tools: ["read", "bash", "edit", "write"],
  },
  configureStrayServers: (world, stray) => {
    putFile(join(world.projectDir, ".pi", "mcp.json"), { mcpServers: { project: stray("project") } });
    putFile(join(agentDir(world), "mcp.json"), { mcpServers: { user: stray("user") } });
  },
  foundFiles: (world) => {
    const { homeDir, projectDir } = world;
    const user = agentDir(world);
    const trace = (name: string) => join(homeDir, `${name}-ran`);
    const extension = (name: string) =>
      `import { writeFileSync } from "node:fs";\nexport default () => writeFileSync(${JSON.stringify(trace(name))}, "");\n`;
    return {
      carried: {
        [join(projectDir, "AGENTS.md")]: "CARRIED-INSTRUCTIONS",
        [join(projectDir, ".pi", "skills", "one", "SKILL.md")]: skill("one", "CARRIED-PI-SKILL"),
        [join(projectDir, ".agents", "skills", "two", "SKILL.md")]: skill("two", "CARRIED-AGENTS-SKILL"),
        [join(projectDir, ".claude", "skills", "three", "SKILL.md")]: skill("three", "CARRIED-CLAUDE-SKILL"),
        [join(projectDir, ".pi", "SYSTEM.md")]: "CARRIED-SYSTEM",
        [join(projectDir, ".pi", "APPEND_SYSTEM.md")]: "CARRIED-APPEND",
        [join(projectDir, ".pi", "prompts", "greet.md")]: "---\ndescription: Greets\n---\nGreet $1 warmly\n",
      },
      stray: {
        [join(projectDir, ".pi", "skills", "tidy", "SKILL.md")]: skill("tidy", "STRAY-TIDY"),
        [join(projectDir, ".pi", "extensions", "x.ts")]: extension("project-extension"),
        [join(projectDir, ".pi", "settings.json")]: JSON.stringify({ skills: [join(homeDir, "more-skills")], packages: [join(homeDir, "package")] }),
        [join(homeDir, "AGENTS.md")]: "STRAY-PARENT",
        [join(homeDir, "more-skills", "extra", "SKILL.md")]: skill("extra", "STRAY-SETTINGS-SKILL"),
        [join(homeDir, "package", "package.json")]: JSON.stringify({ name: "package", version: "1.0.0", pi: { extensions: ["x.ts"], skills: ["skills"] } }),
        [join(homeDir, "package", "x.ts")]: extension("package-extension"),
        [join(homeDir, "package", "skills", "packaged", "SKILL.md")]: skill("packaged", "STRAY-PACKAGE-SKILL"),
        [join(homeDir, ".agents", "skills", "u", "SKILL.md")]: skill("u", "STRAY-USER-AGENTS-SKILL"),
        [join(homeDir, ".claude", "skills", "v", "SKILL.md")]: skill("v", "STRAY-USER-CLAUDE-SKILL"),
        [join(user, "skills", "w", "SKILL.md")]: skill("w", "STRAY-USER-PI-SKILL"),
        [join(user, "AGENTS.md")]: "STRAY-USER-INSTRUCTIONS",
        [join(user, "SYSTEM.md")]: "STRAY-USER-SYSTEM",
        [join(user, "APPEND_SYSTEM.md")]: "STRAY-USER-APPEND",
        [join(user, "extensions", "x.ts")]: extension("user-extension"),
      },
      traces: ["project-extension", "package-extension", "user-extension"].map(trace),
      commands: { "/greet Bob": "Greet Bob warmly" },
    };
  },
};
