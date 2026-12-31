import { type ConnectorConfig, harnessKindFor } from "../config";
import { createHarness as harnessFor } from "../harness/create";
import { agentName, type DeclaredMcpServer, type Harness, type HarnessKind, type HarnessSetup, type SetupProblem } from "../harness/types";
import { buildHarnessSetup, type BuildResult, HarnessSetupError, refuseUnsupported } from "../harnessSetup";
import { checkMcpServer, type McpCheck } from "../mcpCheck";
import { withoutCredentials } from "../repositoryCache";
import { generatedSetupDir, repositoryCacheDir } from "../state";
import { HARNESS_LABEL } from "./commands";

const MCP_TIMEOUT_MS = 30_000;

const HAS_BUILT_IN: Record<HarnessKind, { skills: boolean; mcpServers: boolean }> = {
  claude: { skills: true, mcpServers: false },
  copilot: { skills: true, mcpServers: true },
  pi: { skills: false, mcpServers: false },
};

export interface CheckOptions {
  createHarness?: () => Harness;
  mcpTimeoutMs?: number;
  print?: (text: string) => void;
}

/** Returns whether the config's Harness could be started. An MCP server that fails doesn't count against it. */
export async function check(config: ConnectorConfig, options: CheckOptions = {}): Promise<boolean> {
  const { print = console.log, mcpTimeoutMs = MCP_TIMEOUT_MS, createHarness = () => harnessFor(config) } = options;
  const path = config.harnessSetupIn;
  if (!path) {
    print("Nothing is declared: the config has no 'harnessSetup', so the Harness takes whatever it finds for itself.");
    return true;
  }

  const kind = harnessKindFor(config);
  const outcome = await tryStart();
  const connect = (server: DeclaredMcpServer, secrets: string[]): Promise<McpCheck> =>
    checkMcpServer(server, { cwd: config.projectDir, secrets, timeoutMs: mcpTimeoutMs });
  const body = "problems" in outcome ? `  can't be used:\n${problemLines(outcome.problems)}` : await describe(kind, outcome.setup, outcome.origins, connect);
  print(`${HARNESS_LABEL[kind]}\n${body}`);
  return "setup" in outcome;

  async function tryStart(): Promise<BuildResult> {
    try {
      const built = await buildHarnessSetup({
        path: path!,
        harness: kind,
        generatedDir: generatedSetupDir(config.projectDir, kind),
        cacheDir: repositoryCacheDir(),
        onFetch: (repository, sha) => print(`Fetching ${repository} at ${sha.slice(0, 12)}...`),
      });
      if ("setup" in built) await refuseUnsupported(createHarness(), built.setup);
      return built;
    } catch (e) {
      return { problems: e instanceof HarnessSetupError ? e.problems : [{ item: path!, reason: (e as Error).message }] };
    }
  }
}

function problemLines(problems: SetupProblem[]): string {
  return problems.map(({ item, reason }) => `  - ${item}: ${reason}`).join("\n");
}

/** Leaves out the query, which is where some servers take a key. */
function shownUrl(url: string): string {
  return withoutCredentials(url).replace(/[?#].*$/, "");
}

async function describe(
  kind: HarnessKind,
  setup: HarnessSetup,
  origins: Map<string, string>,
  connect: (server: DeclaredMcpServer, secrets: string[]) => Promise<McpCheck>,
): Promise<string> {
  const from = (at: string) => origins.get(at) ?? at;
  const servers = await Promise.all(
    setup.mcpServers.map(async (server) => {
      const result = await connect(server, setup.secrets);
      const status = "failed" in result ? `failed: ${result.failed}` : `connected, ${result.tools} ${result.tools === 1 ? "tool" : "tools"}`;
      return `${server.name}: ${server.type === "stdio" ? server.command : shownUrl(server.url)}\n      ${status}`;
    }),
  );
  const sections: [string, string[]][] = [
    ["Skills", setup.skills.map(({ name, path, plugin }) => `${name}${plugin ? ` (plugin ${plugin.name})` : ""}: ${from(path)}`)],
    ["Subagents", setup.agents.map((agent) => `${agentName(agent)}: ${from(agent.path)}`)],
    ["Instruction files", setup.instructions.map(({ path }) => from(path))],
    ["MCP servers", servers],
  ];
  const declared = sections.filter(([, items]) => items.length > 0);
  const lines = declared.map(([title, items]) => `  ${title}\n${items.map((item) => `    ${item}`).join("\n")}`);
  if (declared.length === 0) lines.push("  nothing declared");
  if (HAS_BUILT_IN[kind].skills) lines.push(`  Built-in Skills: ${setup.builtInSkills === false ? "left out" : "included"}`);
  if (HAS_BUILT_IN[kind].mcpServers) lines.push(`  Built-in MCP servers: ${setup.builtInMcpServers === true ? "included" : "left out"}`);
  return lines.join("\n");
}
