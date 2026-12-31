import { harnessKindFor, type ConnectorConfig } from "../config";
import type { PiProviderConfig, ProviderConfig } from "../provider";
import { createClaudeHarness } from "./claude/adapter";
import { createCopilotHarness } from "./copilot/adapter";
import { createPiHarness } from "./pi/adapter";
import type { Harness } from "./types";

export function createHarness(config: ConnectorConfig): Harness {
  switch (harnessKindFor(config)) {
    case "claude":
      return createClaudeHarness(providerFor(config.provider, "anthropic", "bedrock"));
    case "copilot":
      return createCopilotHarness(providerFor(config.provider, "copilot"), config.projectDir);
    case "pi":
      return createPiHarness(config.provider, config.projectDir);
  }
}

function providerFor<T extends ProviderConfig["type"]>(
  provider: ProviderConfig | PiProviderConfig,
  ...types: T[]
): Extract<ProviderConfig, { type: T }> {
  if (!(types as string[]).includes(provider.type)) {
    throw new Error(`provider.type '${provider.type}' cannot run this Harness`);
  }
  return provider as Extract<ProviderConfig, { type: T }>;
}
