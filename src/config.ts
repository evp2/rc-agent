import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { HARNESS_KINDS, type HarnessKind } from "./harness/types";
import {
  type BedrockGuardrail,
  PI_THINKING_LEVELS,
  type PiProviderConfig,
  type PiThinkingLevel,
  type ProviderConfig,
  type SubagentProfile,
  type SubagentProfiles,
} from "./provider";

/**
 * The connector always runs with permissions bypassed, and this is not
 * configurable.
 *
 * Every other mode can raise a permission prompt, and a headless connector has
 * nobody to answer one: the phone has no approval round-trip, so a prompted turn
 * would hang until the session aged out.
 *
 * Every turn therefore has unrestricted power over the project directory. That
 * exposure is bounded elsewhere instead: a turn only ever starts while the
 * developer's machine is reachable and someone is there to watch it begin.
 */
export const PERMISSION_MODE = "bypassPermissions" as const;

export interface InactivityCompactConfig {
  afterMinutes: number;
}

/** Below this, a misconfigured value would fire Auto-compact on almost every Turn instead of after a genuine idle stretch. */
export const MIN_INACTIVITY_COMPACT_MINUTES = 5;

/** Applied when `contextWarningThresholdPercent` is absent -- the warning is always on, only its value is configurable. */
export const DEFAULT_CONTEXT_WARNING_THRESHOLD_PERCENT = 70;

interface ConnectorConfigBase {
  /** Absent means the connector asks the Relay lookup endpoint where the Relay is. */
  relayBaseUrl?: string;
  /** Replaces the built-in Relay lookup endpoint. */
  relayLookupUrl?: string;
  connectorCredential: string;
  projectDir: string;
  /**
   * Absent means the feature is off. When set, the connector submits its own
   * `/compact` Command after this many minutes of no real Command completing --
   * safe to run unattended specifically because `/compact` is a Local command
   * that never reaches the model or the working tree.
   */
  inactivityCompact?: InactivityCompactConfig;
  /**
   * The percent of the model's context window in use at which a
   * Context-window warning fires. Unlike `inactivityCompact`,
   * this feature has no off switch -- only its threshold is configurable, so
   * this is a plain percent rather than a nested config object.
   */
  contextWarningThresholdPercent?: number;
  /** Absolute path of the config file, when it declares a `harnessSetup`. Absent means the Harness takes whatever it finds for itself. */
  harnessSetupIn?: string;
}

export type ConnectorConfig = ConnectorConfigBase &
  (
    | {
        harness?: Exclude<HarnessKind, "pi">;
        provider: ProviderConfig;
      }
    | { harness: "pi"; provider: PiProviderConfig }
  );

/** A config whose Relay address is known, whether it was configured or looked up. */
export type ResolvedConnectorConfig = ConnectorConfig & { relayBaseUrl: string };

export function relayProvider(config: ConnectorConfig): {
  providerType: ProviderConfig["type"];
  providerModel?: string;
  providerRegion?: string;
} {
  if (config.harness === "pi") return { providerType: config.provider.type, providerModel: config.provider.model };
  switch (config.provider.type) {
    case "anthropic":
      return { providerType: "anthropic" };
    case "bedrock":
      return { providerType: "bedrock", providerModel: config.provider.model, providerRegion: config.provider.region };
    case "copilot":
      return { providerType: "copilot", providerModel: config.provider.model };
  }
}

const HARNESS_PROVIDERS: Record<HarnessKind, readonly ProviderConfig["type"][]> = {
  claude: ["anthropic", "bedrock"],
  copilot: ["copilot"],
  pi: ["anthropic", "bedrock", "copilot"],
};

function impliedHarness(provider: ProviderConfig): HarnessKind {
  switch (provider.type) {
    case "anthropic":
    case "bedrock":
      return "claude";
    case "copilot":
      return "copilot";
  }
}

export function harnessKindFor(config: ConnectorConfig): HarnessKind {
  if (config.harness) return config.harness;
  return impliedHarness(config.provider);
}

export function loadConfig(path: string): ConnectorConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf-8"));
  } catch (e) {
    throw new Error(`Failed to read config at ${path}: ${(e as Error).message}`);
  }
  if (typeof raw !== "object" || raw === null) {
    throw new Error(`Config at ${path} must be a JSON object`);
  }
  const c = raw as Record<string, unknown>;

  const relayBaseUrl = optionalUrl(c, "relayBaseUrl");
  const relayLookupUrl = optionalUrl(c, "relayLookupUrl");
  const connectorCredential = requireConnectorCredential(c, path);
  if (c.engine !== undefined) throw new Error("'engine' has been renamed to 'harness': update the config file");

  const projectDir = typeof c.projectDir === "string" && c.projectDir.length > 0
    ? c.projectDir
    : process.cwd();
  // Accepted for backwards compatibility with existing config files, but it no
  // longer selects anything -- say so rather than letting someone believe a
  // stricter mode is in force.
  if (typeof c.permissionMode === "string" && c.permissionMode !== PERMISSION_MODE) {
    console.warn(
      `Ignoring 'permissionMode': "${c.permissionMode}" -- the connector always runs ` +
        `with ${PERMISSION_MODE}. Remove the field from your config to silence this.`,
    );
  }

  const providerRaw = c.provider;
  if (typeof providerRaw !== "object" || providerRaw === null) {
    throw new Error("'provider' is required and must be an object");
  }
  const p = providerRaw as Record<string, unknown>;
  const providerType = requireString(p, "type");
  if (!(PROVIDER_TYPES as readonly string[]).includes(providerType)) {
    throw new Error("'provider.type' must be 'anthropic', 'bedrock' or 'copilot'");
  }

  const harness = optionalHarness(c, providerType as ProviderConfig["type"]);

  if (harness !== "pi" && p.subagents !== undefined) {
    throw new Error("'provider.subagents' is only supported by the pi harness");
  }
  const claudeExecutable = optionalClaudeExecutable(p, harness ?? impliedHarness({ type: providerType } as ProviderConfig));
  for (const key of ["guardrail", "awsAuthRefresh"]) {
    if (p[key] !== undefined && (harness !== "pi" || providerType !== "bedrock")) {
      throw new Error(`'provider.${key}' is only supported by the pi harness with provider.type 'bedrock'`);
    }
  }

  let provider: ProviderConfig | PiProviderConfig;
  if (harness === "pi") {
    const model = optionalString(p, "model");
    const thinkingLevel = optionalThinkingLevel(p);
    const subagents = optionalSubagents(p);
    const guardrail = optionalGuardrail(p);
    const awsAuthRefresh = optionalArgv(p, "awsAuthRefresh");
    provider = {
      type: providerType as ProviderConfig["type"],
      ...(model ? { model } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
      ...(subagents ? { subagents } : {}),
      ...(guardrail ? { guardrail } : {}),
      ...(awsAuthRefresh ? { awsAuthRefresh } : {}),
    };
  } else if (providerType === "anthropic") {
    provider = {
      type: "anthropic",
      apiKeyEnv: typeof p.apiKeyEnv === "string" ? p.apiKeyEnv : undefined,
      ...(claudeExecutable ? { claudeExecutable } : {}),
    };
  } else if (providerType === "bedrock") {
    // Both optional -- the Claude adapter's provider environment falls back to the ambient AWS_REGION /
    // ANTHROPIC_MODEL, so `{"type":"bedrock"}` alone is a valid config.
    provider = {
      type: "bedrock",
      region: optionalString(p, "region"),
      model: optionalString(p, "model"),
      ...(claudeExecutable ? { claudeExecutable } : {}),
    };
  } else {
    provider = {
      type: "copilot",
      model: optionalString(p, "model") ?? "auto",
      cliPath: optionalString(p, "cliPath"),
    };
  }

  let inactivityCompact: InactivityCompactConfig | undefined;
  if (c.inactivityCompact !== undefined) {
    if (typeof c.inactivityCompact !== "object" || c.inactivityCompact === null) {
      throw new Error("'inactivityCompact' must be an object if present");
    }
    const ic = c.inactivityCompact as Record<string, unknown>;
    const afterMinutes = ic.afterMinutes;
    if (
      typeof afterMinutes !== "number" ||
      !Number.isFinite(afterMinutes) ||
      afterMinutes < MIN_INACTIVITY_COMPACT_MINUTES
    ) {
      throw new Error(
        `'inactivityCompact.afterMinutes' must be a number >= ${MIN_INACTIVITY_COMPACT_MINUTES} if present`,
      );
    }
    inactivityCompact = { afterMinutes };
  }

  let contextWarningThresholdPercent: number | undefined;
  if (c.contextWarningThresholdPercent !== undefined) {
    const pct = c.contextWarningThresholdPercent;
    if (typeof pct !== "number" || !Number.isFinite(pct) || pct <= 0 || pct > 100) {
      throw new Error("'contextWarningThresholdPercent' must be a number between 1 and 100 if present");
    }
    contextWarningThresholdPercent = pct;
  }

  const harnessSetup = c.harnessSetup;
  if (harnessSetup !== undefined && (typeof harnessSetup !== "object" || harnessSetup === null || Array.isArray(harnessSetup))) {
    throw new Error("'harnessSetup' must be an object if present");
  }

  return {
    ...(relayBaseUrl ? { relayBaseUrl } : {}),
    ...(relayLookupUrl ? { relayLookupUrl } : {}),
    connectorCredential,
    projectDir: resolve(projectDir),
    ...(harness ? { harness } : {}),
    provider,
    ...(inactivityCompact ? { inactivityCompact } : {}),
    ...(contextWarningThresholdPercent !== undefined ? { contextWarningThresholdPercent } : {}),
    ...(harnessSetup ? { harnessSetupIn: resolve(path) } : {}),
  } as ConnectorConfig;
}

const PROVIDER_TYPES = ["anthropic", "bedrock", "copilot"] as const satisfies readonly ProviderConfig["type"][];

function optionalThinkingLevel(obj: Record<string, unknown>, path = "provider.thinkingLevel"): PiThinkingLevel | undefined {
  const value = obj.thinkingLevel;
  if (value === undefined) return undefined;
  if (!(PI_THINKING_LEVELS as readonly unknown[]).includes(value)) {
    throw new Error(
      `'${path}' must be one of: ${PI_THINKING_LEVELS.join(", ")} (got ${JSON.stringify(value)})`,
    );
  }
  return value as PiThinkingLevel;
}

function optionalArgv(provider: Record<string, unknown>, key: string): string[] | undefined {
  const value = provider[key];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || !value.every((arg) => typeof arg === "string")) {
    throw new Error(
      `'provider.${key}' must be a non-empty list of strings: the command and its arguments, run without a shell`,
    );
  }
  const empty = value.findIndex((arg) => arg.length === 0);
  if (empty >= 0) throw new Error(`'provider.${key}[${empty}]' must be a non-empty string`);
  return value;
}

function optionalSubagents(provider: Record<string, unknown>): SubagentProfiles | undefined {
  const raw = provider.subagents;
  if (raw === undefined) return undefined;
  const subagents = requireObject(raw, "provider.subagents");
  rejectUnknownKeys(subagents, ["default", "profiles"], "provider.subagents");
  const result: SubagentProfiles = {};
  if (subagents.default !== undefined) {
    result.default = parseProfile(subagents.default, "provider.subagents.default");
  }
  if (subagents.profiles !== undefined) {
    const profiles = requireObject(subagents.profiles, "provider.subagents.profiles");
    if ("default" in profiles) {
      throw new Error(
        "'provider.subagents.profiles' can't have a profile named 'default'; set 'provider.subagents.default' instead",
      );
    }
    result.profiles = Object.fromEntries(
      Object.entries(profiles).map(([name, value]) => [
        name,
        parseProfile(value, `provider.subagents.profiles.${name}`),
      ]),
    );
  }
  return result;
}

function optionalGuardrail(provider: Record<string, unknown>): BedrockGuardrail | undefined {
  if (provider.guardrail === undefined) return undefined;
  const guardrail = requireObject(provider.guardrail, "provider.guardrail");
  rejectUnknownKeys(guardrail, ["identifier", "version"], "provider.guardrail");
  return {
    identifier: requireString(guardrail, "identifier", "provider.guardrail.identifier"),
    version: requireString(guardrail, "version", "provider.guardrail.version"),
  };
}

function parseProfile(raw: unknown, path: string): SubagentProfile {
  const obj = requireObject(raw, path);
  rejectUnknownKeys(obj, ["model", "thinkingLevel", "description"], path);
  const model = optionalString(obj, "model");
  const description = optionalString(obj, "description");
  const thinkingLevel = optionalThinkingLevel(obj, `${path}.thinkingLevel`);
  return {
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(description ? { description } : {}),
  };
}

function requireObject(value: unknown, path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`'${path}' must be an object`);
  }
  return value as Record<string, unknown>;
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: string[], path: string): void {
  const unknown = Object.keys(obj).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new Error(`'${path}' has unknown ${unknown.length > 1 ? "keys" : "key"}: ${unknown.join(", ")}`);
  }
}

function optionalClaudeExecutable(provider: Record<string, unknown>, harness: HarnessKind): string | undefined {
  const value = provider.claudeExecutable;
  if (value === undefined) return undefined;
  if (harness !== "claude") {
    throw new Error("'provider.claudeExecutable' is only supported by the claude harness");
  }
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("'provider.claudeExecutable' must be a non-empty string");
  }
  return value;
}

function optionalHarness(obj: Record<string, unknown>, providerType: ProviderConfig["type"]): HarnessKind | undefined {
  const value = obj.harness;
  if (value === undefined) return undefined;
  if (!(HARNESS_KINDS as readonly unknown[]).includes(value)) {
    throw new Error(`'harness' must be one of: ${HARNESS_KINDS.join(", ")} (got ${JSON.stringify(value)})`);
  }
  const harness = value as HarnessKind;
  const providers = HARNESS_PROVIDERS[harness];
  if (!providers.includes(providerType)) {
    throw new Error(
      `'harness' is "${harness}", which cannot run on provider.type '${providerType}'; ` +
        `use provider.type ${providers.map((p) => `'${p}'`).join(" or ")}`,
    );
  }
  return harness;
}

/** Reads an optional string field. An empty string is treated as absent. */
function optionalString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`'${key}' must be a string if present`);
  }
  return value.length > 0 ? value : undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function validateRelayUrl(value: string, label: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`'${label}' is not a valid URL: ${value}`);
  }
  const isLoopbackHttp = url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol !== "https:" && !isLoopbackHttp) {
    throw new Error(
      `'${label}' must start with https:// (got ${value}); plain http:// is only accepted for localhost.`,
    );
  }
  return value.replace(/\/+$/, "");
}

function optionalUrl(obj: Record<string, unknown>, key: string): string | undefined {
  const value = optionalString(obj, key);
  return value === undefined ? undefined : validateRelayUrl(value, key);
}

/** Mirrors the relay's `generateCredential`; a value of any other shape can never verify, so it is rejected before any request is made. */
const CONNECTOR_CREDENTIAL_FORMAT = /^[0-9A-Za-z]{12}$/;

function requireConnectorCredential(obj: Record<string, unknown>, path: string): string {
  const value = obj.connectorCredential;
  if (value === undefined || value === null || value === "") {
    throw new Error(
      `'connectorCredential' is missing from ${path}. The connector will not start without one: ` +
        "ask whoever runs your relay to mint a Connector credential " +
        "(`npm run mint-credential -- <label> connector <environment>` in the relay repo) " +
        "and set it as 'connectorCredential'.",
    );
  }
  if (typeof value !== "string" || !CONNECTOR_CREDENTIAL_FORMAT.test(value)) {
    throw new Error(
      `'connectorCredential' in ${path} is not a valid Connector credential: ` +
        "a minted credential is exactly 12 letters and digits, with no spaces or quotes.",
    );
  }
  return value;
}

function requireString(obj: Record<string, unknown>, key: string, path = key): string {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`'${path}' is required and must be a non-empty string`);
  }
  return value;
}
