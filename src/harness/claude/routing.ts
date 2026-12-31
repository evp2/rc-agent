import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { Settings } from "@anthropic-ai/claude-agent-sdk";

import type { SetupProblem } from "../types";
import { foldersToWorktreeRoot } from "../worktree";

/** Every variable Claude itself ignores in settings files when its host manages the provider. An exactness test compares the two. */
const ROUTING_VARIABLES = [
  /^_?(ANTHROPIC|CLAUDE_CODE_ASSUME_FIRST_PARTY)_/,
  /^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|BEARER_TOKEN_BEDROCK|PROFILE|ROLE_ARN|(DEFAULT_)?REGION|CA_BUNDLE)$/,
  /^AWS_(CONFIG_FILE|SHARED_CREDENTIALS_FILE|WEB_IDENTITY_TOKEN_FILE|(CONTAINER|EC2_METADATA|ENDPOINT_URL).*)$/,
  /^CLAUDE_CODE_(USE_(BEDROCK|VERTEX|FOUNDRY|MANTLE|GATEWAY|ANTHROPIC_.*)|SKIP_.*_AUTH|CLIENT_(CERT|KEY.*)|CERT_STORE)$/,
  /^CLAUDE_CODE_(OAUTH_.*|HOST_.*|SDK_HAS_HOST_AUTH_REFRESH|MEMORY_API_.*|ARTIFACTS_API_.*|ARTIFACT_.*_BASE_URL)$/,
  /^CLAUDE_CODE_(SUBAGENT_MODEL(_FORCE)?|AUTO_MODE_MODEL|BG_CLASSIFIER_MODEL)$/,
  /^(GCLOUD_PROJECT|GOOGLE_(APPLICATION_CREDENTIALS|CLOUD_(QUOTA_)?PROJECT)|GCE_METADATA_.*|METADATA_SERVER_DETECTION|CLOUD_ML_REGION|VERTEX_REGION_.*)$/,
  /(^|_)(NO)?PROXY$/,
  /^(CLOUDSDK_(PROXY_.*|CORE_CUSTOM_CA_CERTS_FILE)|FSSPEC_GCS|GIT_(CONFIG|SSL|PROXY)(_.*)?|DISABLE_GROWTHBOOK)$/,
  /^((NIX_)?SSL_CERT_(FILE|DIR)|NODE_(EXTRA_CA_CERTS|TLS_REJECT_UNAUTHORIZED)|(CURL|REQUESTS)_CA_BUNDLE|PIP_CERT|DENO_(CERT|TLS_CA_STORE))$/,
  /^(CARGO_HTTP_CAINFO|HEX_CACERTS_PATH|HTTPLIB2_CA_CERTS|GRPC_DEFAULT_SSL_ROOTS_FILE_PATH|UV_NATIVE_TLS)$/,
];

const MAY_HOLD_A_SECRET = /KEY|TOKEN|SECRET|HEADERS|PASS|PROXY|URL/i;

const CREDENTIAL_HELPERS = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh", "proxyAuthHelper"];

/** An empty string beats the project's own setting and runs nothing. */
export const NO_HELPERS: Settings = Object.fromEntries([...CREDENTIAL_HELPERS, "otelHeadersHelper", "processWrapper"].map((name) => [name, ""]));

const DEVELOPERS_SETTINGS = [
  "model",
  "fallbackModel",
  "availableModels",
  "modelOverrides",
  "modelSettings",
  "advisorModel",
  "effortLevel",
  "maxEffortLevel",
  "ultracode",
  "alwaysThinkingEnabled",
  "fastMode",
  "autoMemoryEnabled",
  "autoMemoryDirectory",
  "cleanupPeriodDays",
  "attribution",
  "includeCoAuthoredBy",
] as const satisfies (keyof Settings)[];

type SettingsFile = Record<string, unknown> & { env?: Record<string, string> };

export function isRoutingVariable(name: string): boolean {
  return ROUTING_VARIABLES.some((pattern) => pattern.test(name.toUpperCase()));
}

export function userConfigDir(env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), ".claude");
}

const userSettingsPath = (env: NodeJS.ProcessEnv): string => join(userConfigDir(env), "settings.json");

/** The user's settings file isn't loaded, so what it says about the model, memory, transcripts and attribution is passed on. */
export function developersOwn(env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; settings: Settings } {
  const user = readSettings(userSettingsPath(env));
  return {
    env: { ...env, ...user.env },
    settings: Object.fromEntries(DEVELOPERS_SETTINGS.filter((name) => user[name] !== undefined).map((name) => [name, user[name]])),
  };
}

export function userSettingsProblems(env: NodeJS.ProcessEnv): SetupProblem[] {
  const path = userSettingsPath(env);
  let user: SettingsFile;
  try {
    user = readSettings(path);
  } catch (e) {
    return [{ item: path, reason: `can't be read for your provider and model settings: ${(e as Error).message}` }];
  }
  return CREDENTIAL_HELPERS.filter((name) => user[name]).map((name) => ({
    item: `${path}: ${name}`,
    reason:
      "a declared Harness setup turns credential helpers off, so that a project can't run one, and that includes yours; " +
      "sign in or set the credential in the environment instead",
  }));
}

/** The routing variables that the project's settings files set. */
export function projectRoutingVariables(projectDir: string): string[] {
  const names = projectSettingsPaths(projectDir).flatMap((path) => {
    try {
      return Object.keys(readSettings(path).env ?? {});
    } catch {
      // Claude may still make sense of it, so every name in it counts.
      return existsSync(path) ? (readFileSync(path, "utf-8").match(/\w+/g) ?? []) : [];
    }
  });
  return [...new Set(names)].filter(isRoutingVariable);
}

/**
 * The developer's value for each variable, or an empty one. The SDK puts the
 * settings it starts with on the command line, so a value that may hold a
 * secret is left for `later`, once the query is open.
 */
export function pinned(names: string[], env: NodeJS.ProcessEnv): { atStart: Record<string, string>; later?: Record<string, string> } {
  const pins = Object.fromEntries(names.map((name) => [name, env[name] ?? ""]));
  const held = names.filter((name) => pins[name] && MAY_HOLD_A_SECRET.test(name));
  const atStart = { ...pins, ...Object.fromEntries(held.map((name) => [name, ""])) };
  return { atStart, ...(held.length > 0 ? { later: pins } : {}) };
}

function projectSettingsPaths(projectDir: string): string[] {
  const folders = foldersToWorktreeRoot(projectDir);
  const main = mainClone(folders.at(-1)!);
  return [...folders, ...(main ? [main] : [])].flatMap((folder) =>
    ["settings.json", "settings.local.json"].map((name) => join(folder, ".claude", name)),
  );
}

/** The clone a linked Worktree belongs to. Claude reads some of its files as the Worktree's own. */
export function mainClone(worktreeRoot: string): string | undefined {
  const dotGit = join(worktreeRoot, ".git");
  if (!statSync(dotGit, { throwIfNoEntry: false })?.isFile()) return undefined;
  const gitDir = /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf-8"))?.[1];
  const commonDir = gitDir && join(resolve(worktreeRoot, gitDir.trim()), "commondir");
  if (!commonDir || !existsSync(commonDir)) return undefined;
  return dirname(resolve(dirname(commonDir), readFileSync(commonDir, "utf-8").trim()));
}

function readSettings(path: string): SettingsFile {
  if (!existsSync(path)) return {};
  const text = readFileSync(path, "utf-8").replace(/^\uFEFF/, "");
  if (text.trim() === "") return {};
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("not a JSON object");
  return parsed as SettingsFile;
}
