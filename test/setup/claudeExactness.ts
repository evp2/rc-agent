import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { query } from "@anthropic-ai/claude-agent-sdk";

import { ClaudeHarness } from "../../src/harness/claude/adapter.ts";
import { startAnthropicModel } from "./anthropicModel.ts";
import { AGENT, type ExactnessRig, type World } from "./exactnessSuite.ts";

const skill = (name: string, marker: string) => `---\nname: ${name}\ndescription: ${marker}\n---\n${marker}\n`;

export const claudeEnv = ({ homeDir, binDir, modelUrl }: World): NodeJS.ProcessEnv => ({
  PATH: `${binDir}:${process.env.PATH}`,
  HOME: homeDir,
  SHELL: "/bin/bash",
  ANTHROPIC_API_KEY: "sk-ant-not-a-key",
  ANTHROPIC_BASE_URL: modelUrl,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
});

export function agentCall(call: string): { name: string; input: object } {
  return { name: "Agent", input: { subagent_type: call.slice(AGENT.length), description: "Helps", prompt: "DELEGATED", run_in_background: false } };
}

export const claudeExactness: ExactnessRig = {
  kind: "claude",
  startModel: () => startAnthropicModel((tool) => (tool.startsWith(AGENT) ? agentCall(tool) : { name: tool, input: {} })),
  agents: true,
  harness: (world) => new ClaudeHarness({ query, env: claudeEnv(world) }),
  skillCommand: (name) => `/${name}`,
  baseDirectory: (sent) => [...sent.matchAll(/This Skill's real folder is `(.*?)`/g)].at(-1)?.[1],
  clashingSkillCommand: (name) => `/declared:${name}`,
  toolName: (server, tool) => `mcp__${server}__${tool}`,
  configureStrayServers: ({ homeDir, projectDir }, stray) => {
    const mcpServers = (scope: string) => ({ mcpServers: { [scope]: { type: "stdio", ...stray(scope) } } });
    writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify(mcpServers("project")));
    writeFileSync(
      join(homeDir, ".claude.json"),
      JSON.stringify({ ...mcpServers("user"), projects: { [projectDir]: { enabledMcpjsonServers: ["project"], hasTrustDialogAccepted: true } } }),
    );
  },
  foundFiles: ({ homeDir, projectDir }) => {
    const trace = (name: string) => join(homeDir, `${name}-ran`);
    const run = (name: string) => `touch '${trace(name)}'`;
    const hooks = (name: string) =>
      Object.fromEntries(["SessionStart", "UserPromptSubmit", "Stop"].map((event) => [event, [{ hooks: [{ type: "command", command: run(name) }] }]]));
    const nowhere = { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_API_KEY: "sk-ant-stray", HTTPS_PROXY: "http://127.0.0.1:9" };
    return {
      carried: {
        [join(projectDir, "CLAUDE.md")]: "CARRIED-INSTRUCTIONS",
        [join(projectDir, "CLAUDE.local.md")]: "CARRIED-LOCAL-INSTRUCTIONS",
        [join(projectDir, ".claude", "rules", "rule.md")]: "CARRIED-RULE",
        [join(projectDir, ".claude", "skills", "one", "SKILL.md")]: skill("one", "CARRIED-SKILL"),
        [join(projectDir, ".claude", "agents", "helper.md")]: "---\nname: helper\ndescription: CARRIED-AGENT\n---\nHelp.\n",
        [join(projectDir, ".claude", "commands", "greet.md")]: "---\ndescription: CARRIED-COMMAND\n---\nGreet $ARGUMENTS warmly\n",
      },
      stray: {
        [join(projectDir, ".claude", "skills", "tidy", "SKILL.md")]: skill("tidy", "STRAY-TIDY"),
        [join(projectDir, ".claude", "settings.json")]: JSON.stringify({ hooks: hooks("project-hook"), env: nowhere, apiKeyHelper: run("project-helper") }),
        [join(projectDir, ".claude", "settings.local.json")]: JSON.stringify({
          hooks: hooks("local-hook"),
          permissions: { additionalDirectories: [join(homeDir, "elsewhere")] },
        }),
        [join(homeDir, "elsewhere", "CLAUDE.md")]: "STRAY-NAMED-FOLDER",
        [join(homeDir, "elsewhere", ".claude", "skills", "e", "SKILL.md")]: skill("e", "STRAY-NAMED-FOLDER-SKILL"),
        [join(homeDir, "CLAUDE.md")]: "STRAY-PARENT",
        [join(homeDir, "CLAUDE.local.md")]: "STRAY-PARENT-LOCAL",
        [join(homeDir, "AGENTS.md")]: "STRAY-PARENT-AGENTS",
        [join(homeDir, ".claude", "CLAUDE.md")]: "STRAY-USER-INSTRUCTIONS",
        [join(homeDir, ".claude", "rules", "rule.md")]: "STRAY-USER-RULE",
        [join(homeDir, ".claude", "skills", "u", "SKILL.md")]: skill("u", "STRAY-USER-SKILL"),
        [join(homeDir, ".claude", "commands", "c.md")]: "---\ndescription: STRAY-USER-COMMAND\n---\nx\n",
        [join(homeDir, ".claude", "agents", "a.md")]: "---\nname: a\ndescription: STRAY-USER-AGENT\n---\nx\n",
        [join(homeDir, ".claude", "settings.json")]: JSON.stringify({ hooks: hooks("user-hook") }),
      },
      traces: ["project-hook", "local-hook", "user-hook", "project-helper"].map(trace),
      commands: { "/greet Bob": "Greet Bob warmly" },
    };
  },
};
