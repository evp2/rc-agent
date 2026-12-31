import { existsSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  type CustomAgentConfig,
  CopilotClient,
  RuntimeConnection,
  type CommandDefinition,
  type CurrentModel as CurrentModelV1,
  type ContextTier,
  type CopilotSession,
  type ModelInfo,
  type SessionEvent as SessionEventV1,
  type SystemMessageConfig,
  type Tool,
} from "@github/copilot-sdk";
import type * as V2 from "@microsoft/copilot-sdk";

import type { CopilotProviderConfig } from "../../provider";
import type { UnavailableServer } from "../types";
import { killProcessGroupOf } from "./processGroup";
import { type ExactSession, type FoundAgent, projectAgents, strayInstructionSources } from "./setup";

/** v2 speaks protocol 4 and v1 protocol 3, so which one a session comes from depends on the Copilot CLI. */
type SdkClient = CopilotClient | V2.CopilotClient;
type SdkSession = CopilotSession | V2.CopilotSession;
export type SessionEvent = SessionEventV1 | V2.SessionEvent;
export type CurrentModel = CurrentModelV1 | V2.CurrentModel;
export type PermissionHandler = (request: object, invocation: object) => { kind: "approve-once" } | { kind: "no-result" };

/** One background task as Copilot lists it. Foreground shells are listed too. */
export interface CopilotTask {
  id: string;
  type: "shell" | "agent" | string;
  status: "running" | "idle" | "completed" | "failed" | "cancelled";
  description?: string;
  /** Shells only: the command line, as the tool call that started the shell gave it. */
  command?: string;
  /** Shells only: `detached` survives the Turn that started it, `attached` does not. */
  attachmentMode?: "attached" | "detached";
  /** Agents only: the tool call that started it. */
  toolCallId?: string;
  /** `background` for work that runs on its own; `sync` for work the Turn waits on. */
  executionMode?: "sync" | "background";
  /** Shells only: a process in the shell's process group. */
  pid?: number;
}

/** One Local command or Skill command as Copilot lists it. */
export interface CopilotCommand {
  /** Without the leading slash. */
  name: string;
  aliases?: string[];
  description: string;
  /** `builtin` runs inside Copilot; `skill` is backed by a Skill; `client` is registered by an SDK client. */
  kind: "builtin" | "skill" | "client" | string;
  input?: { hint: string };
}

/** One Skill as Copilot lists it. */
export interface CopilotSkill {
  name: string;
  /** The slash command that invokes it, without the slash, when it differs from `name`. */
  commandName?: string;
  description: string;
  /** Where Copilot found it: `project`, `inherited`, `personal-copilot`, `builtin`, ... */
  source: string;
  userInvocable: boolean;
  enabled: boolean;
  path?: string;
  argumentHint?: string;
}

/**
 * What running a slash command returned. `text` is output to show; `agent-prompt`
 * is a prompt the client is to send the agent next; the rest are outcomes a
 * terminal UI would act on.
 */
export type CopilotCommandResult =
  | { kind: "text"; text: string; markdown?: boolean }
  | { kind: "agent-prompt"; prompt: string; displayPrompt?: string; notice?: string }
  | { kind: "completed"; message?: string }
  | { kind: "add-timeline-entry"; entry: { text: string } }
  | { kind: "select-subcommand"; command: string; title: string; options: { name: string; description?: string }[] }
  | { kind: "show-dialog" | "set-model" | "set-plan-model" };

/** One model Copilot offers the account. */
export interface CopilotModel {
  id: string;
  name: string;
  /** False when the account's policy keeps it from being picked. */
  enabled: boolean;
  /** What a request costs against the plan, relative to a standard one. */
  multiplier?: number;
  /** The effort levels it takes, if any. */
  efforts: string[];
  defaultEffort?: string;
}

/** A model, and the effort it runs at when one is set. */
export interface CopilotModelChoice {
  modelId: string;
  reasoningEffort?: string;
}

/** Copilot's single question with optional choices, asked through its `ask_user` tool. */
export interface CopilotUserInputRequest {
  question: string;
  choices?: string[];
  allowFreeform?: boolean;
}

export interface CopilotUserInputResponse {
  answer: string;
  wasFreeform: boolean;
}

/** What the adapter hands Copilot when it opens or resumes a session. */
export interface CopilotSessionOptions {
  model: string;
  workingDirectory: string;
  onPermissionRequest: PermissionHandler;
  /** Holds the Turn until the human answers. Rejecting fails the question tool. */
  onUserInputRequest: (request: CopilotUserInputRequest) => Promise<CopilotUserInputResponse>;
  /** The connector's own tools, run in this process when the model calls them. */
  tools?: Tool[];
  systemMessage?: SystemMessageConfig;
  /** Effort and context tier from the developer's own Copilot settings. */
  reasoningEffort?: ReasoningEffort;
  contextTier?: ContextTier;
  /** Present when a Harness setup is declared: Copilot then discovers nothing by itself. */
  exact?: ExactSession;
}

/**
 * The slice of a Copilot session the adapter drives. The real one wraps the
 * SDK's `CopilotSession`; tests replay recorded session events through a fake.
 */
export interface CopilotSessionHandle {
  readonly sessionId: string;
  /** Subscribes to every session event. Returns an unsubscribe function. */
  on(handler: (event: SessionEvent) => void): () => void;
  /** Called once if the runtime goes away underneath the session. */
  onDisconnected(handler: () => void): void;
  /** Hands Copilot a prompt; while a Turn runs, it waits in Copilot's own queue. */
  send(prompt: string): Promise<void>;
  abort(): Promise<void>;
  /**
   * Ends the running Turn and starts the next queued prompt in its place.
   * Resolves false when there was no Turn to interrupt.
   */
  interruptMainTurn(): Promise<boolean>;
  listCommands(): Promise<CopilotCommand[]>;
  listSkills(): Promise<CopilotSkill[]>;
  /** For a declared setup: turns Copilot's built-in Skills off unless the setup keeps them, waits for the MCP servers named, and returns those that failed. */
  finishSetup(names: string[], builtInSkills: boolean): Promise<UnavailableServer[]>;
  /** Runs a slash command. Rejects with Copilot's message, such as a usage line, when it refuses. */
  invokeCommand(name: string, input?: string): Promise<CopilotCommandResult>;
  /** The model and effort the session is on now. */
  currentModel(): Promise<Partial<CopilotModelChoice>>;
  /** Moves the session onto a model and effort. Rejects with Copilot's reason when it refuses. */
  switchModel(choice: CopilotModelChoice): Promise<void>;
  listTasks(): Promise<CopilotTask[]>;
  cancelTask(id: string): Promise<void>;
  /** The ids of the scheduled prompts still registered. */
  listSchedules(): Promise<number[]>;
  /** Removes a scheduled prompt, so it fires no more. */
  stopSchedule(id: number): Promise<void>;
  disconnect(): Promise<void>;
}

/** The slice of a Copilot runtime (one `CopilotClient`) the adapter drives. */
export interface CopilotRuntime {
  authStatus(): Promise<{ isAuthenticated: boolean; statusMessage?: string; login?: string }>;
  createSession(options: CopilotSessionOptions): Promise<CopilotSessionHandle>;
  /** Rejects when Copilot has no conversation with this id. */
  resumeSession(id: string, options: CopilotSessionOptions): Promise<CopilotSessionHandle>;
  /** The models Copilot offers the account, in the order it lists them. */
  listModels(): Promise<CopilotModel[]>;
  /** The SKILL.md files Copilot can load from a project's own Skill folders. */
  projectSkillFiles(projectDir: string): Promise<string[]>;
  /** The custom agents Copilot can load from a project's own folders, keeping one of any that share a name. */
  projectAgentFiles(projectDir: string): Promise<FoundAgent[]>;
  stop(): Promise<void>;
}

/**
 * Which Copilot runtime a connector drives.
 *
 * By default that is the installed `copilot` CLI, because it is the one that
 * sees the developer's own `copilot login`: the SDK's bundled runtime was
 * observed reporting itself unauthenticated right after a successful login.
 * With `COPILOT_GITHUB_TOKEN` set, the bundled runtime runs on that token
 * instead, for machines where nobody can log in interactively.
 */
export type RuntimeChoice = { kind: "installed"; path: string } | { kind: "bundled"; token: string };

export function chooseRuntime(provider: CopilotProviderConfig, env: NodeJS.ProcessEnv = process.env): RuntimeChoice {
  const token = env.COPILOT_GITHUB_TOKEN;
  if (token) return { kind: "bundled", token };
  return { kind: "installed", path: resolveCliPath(provider.cliPath, env) };
}

/** Starts the runtime {@link chooseRuntime} picks. */
export async function startCopilotRuntime(
  provider: CopilotProviderConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CopilotRuntime> {
  const choice = chooseRuntime(provider, env);
  if (choice.kind === "bundled") {
    return startV1(new CopilotClient({ gitHubToken: choice.token, useLoggedInUser: false, env }));
  }
  const { path } = choice;
  return onEitherSdk(
    () => startV1(new CopilotClient({ connection: RuntimeConnection.forStdio({ path }), env })),
    (sdk) => startV2(new sdk.CopilotClient({ mode: "coding-agent", runtime: sdk.RuntimeConnection.forSpawnedStdio({ path, env }) })),
  );
}

/** Runs `v1`, and `v2` in its place when the Copilot CLI turns out to speak a newer protocol than v1 does. */
export async function onEitherSdk<T>(v1: () => Promise<T>, v2: (sdk: typeof V2) => Promise<T>): Promise<T> {
  try {
    return await v1();
  } catch (e) {
    if (!needsNewerSdk(e)) throw e;
    return v2(await import("@microsoft/copilot-sdk"));
  }
}

function needsNewerSdk(e: unknown): boolean {
  const mismatch = /^SDK protocol version mismatch: SDK supports versions \d+-(\d+), but server reports version (\d+)\./.exec((e as Error).message);
  return mismatch !== null && Number(mismatch[2]) > Number(mismatch[1]);
}

export async function startV1(client: CopilotClient): Promise<CopilotRuntime> {
  await client.start();
  return new CopilotRuntimeV1(client);
}

export async function startV2(client: V2.CopilotClient): Promise<CopilotRuntime> {
  await client.start();
  return new CopilotRuntimeV2(client);
}

/**
 * The SDK checks that a runtime path exists rather than searching the PATH
 * for it, so a bare command name is resolved here, the way a shell would.
 */
export function resolveCliPath(cliPath: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  const command = cliPath ?? "copilot";
  if (isAbsolute(command) || command.includes("/")) return resolve(command);
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, command);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Can't find the '${command}' executable on the PATH. Install the GitHub Copilot CLI, ` +
      `or set 'provider.cliPath' in the connector config.`,
  );
}

abstract class SdkCopilotRuntime<Client extends SdkClient> implements CopilotRuntime {
  constructor(protected readonly client: Client) {}

  protected abstract create(config: OpenConfig): Promise<OpenedSession>;
  protected abstract resume(id: string, config: OpenConfig): Promise<OpenedSession>;

  async authStatus() {
    return this.client.getAuthStatus();
  }

  async createSession(options: CopilotSessionOptions): Promise<CopilotSessionHandle> {
    const withSettings = { ...options, ...(await this.modelSettings(options.model)) };
    return this.openWithClear((config) => this.create(config), withSettings);
  }

  async resumeSession(id: string, options: CopilotSessionOptions): Promise<CopilotSessionHandle> {
    const withSettings = { ...options, ...(await this.modelSettings(options.model)) };
    return this.openWithClear((config) => this.resume(id, config), withSettings);
  }

  /**
   * Opens a session that has the connector's own `/clear` registered.
   * Copilot runs the command's handler inside the command call, so by then
   * the session it clears is there.
   */
  private async openWithClear(
    open: (config: OpenConfig) => Promise<OpenedSession>,
    options: CopilotSessionOptions,
  ): Promise<CopilotSessionHandle> {
    let opened: OpenedSession | undefined;
    const clear: CommandDefinition = {
      name: "clear",
      description: "Clear conversation history",
      handler: () => opened!.clear(),
    };
    const { exact } = options;
    opened = await open({
      ...sdkSessionConfig(options),
      ...(exact ? await this.withoutDiscovery(exact, options.workingDirectory) : {}),
      commands: [clear],
    });
    if (exact) await dropStrayInstructions(opened);
    return new SdkCopilotSession(opened);
  }

  private async withoutDiscovery(exact: ExactSession, projectDir: string) {
    const [agents, { servers }] = await Promise.all([
      this.projectAgentFiles(projectDir),
      this.client.rpc.mcp.discover({ workingDirectory: projectDir }),
    ]);
    return {
      ...exactSessionConfig(exact, [...exact.declaredAgents, ...projectAgents(agents, exact.projectFolders)]),
      disabledMcpServers: serversToDisable(servers.map(({ name }) => name), exact),
    };
  }

  async projectSkillFiles(projectDir: string): Promise<string[]> {
    const { skills } = await this.client.rpc.skills.discover({ projectPaths: [projectDir], excludeHostSkills: true });
    return skills.flatMap(({ path }) => path ?? []);
  }

  async projectAgentFiles(projectDir: string): Promise<FoundAgent[]> {
    const { agents } = await this.client.rpc.agents.discover({ projectPaths: [projectDir], excludeHostAgents: true });
    return agents;
  }

  /**
   * A session made through the SDK does not pick up `effortLevel` and
   * `contextTier` from the developer's settings.json, so they are read from
   * the runtime and passed in. The settings RPC is experimental and the model
   * list needs a login, so a failure of either just means no settings apply.
   */
  private async modelSettings(model: string): Promise<Pick<CopilotSessionOptions, "reasoningEffort" | "contextTier">> {
    try {
      const { settings } = await this.client.rpc.user.settings.get();
      const chosen = { effortLevel: settings.effortLevel?.value, contextTier: settings.contextTier?.value };
      const info = chosen.effortLevel == null ? undefined : (await this.client.listModels()).find((m) => m.id === model);
      return resolveModelSettings(chosen, info);
    } catch (e) {
      console.log(`Couldn't read Copilot's model settings: ${(e as Error).message}`);
      return {};
    }
  }

  async listModels(): Promise<CopilotModel[]> {
    return (await this.client.listModels()).map((m) => ({
      id: m.id,
      name: m.name,
      // Copilot lists `auto` with no policy at all.
      enabled: !m.policy || m.policy.state === "enabled",
      ...(m.billing?.multiplier !== undefined ? { multiplier: m.billing.multiplier } : {}),
      efforts: m.supportedReasoningEfforts ?? [],
      ...(m.defaultReasoningEffort ? { defaultEffort: m.defaultReasoningEffort } : {}),
    }));
  }

  async stop(): Promise<void> {
    await this.client.stop();
  }
}

type SdkSessionConfig = ReturnType<typeof sdkSessionConfig>;
type ExactSessionConfig = ReturnType<typeof exactSessionConfig> & { disabledMcpServers: string[] };
export type OpenConfig = SdkSessionConfig & Partial<ExactSessionConfig> & { commands: CommandDefinition[] };

/** An SDK session, with the calls the two SDKs take in different forms. */
interface OpenedSession {
  session: SdkSession;
  on(handler: (event: SessionEvent) => void): () => void;
  send(prompt: string): Promise<unknown>;
  clear(): Promise<void>;
  disableInstructions(sources: string[]): Promise<unknown>;
  disableBuiltInSkills(): Promise<unknown>;
}

class CopilotRuntimeV1 extends SdkCopilotRuntime<CopilotClient> {
  protected async create(config: OpenConfig) {
    return openedV1(await this.client.createSession(config));
  }

  protected async resume(id: string, config: OpenConfig) {
    return openedV1(await this.client.resumeSession(id, config));
  }
}

function openedV1(session: CopilotSession): OpenedSession {
  return {
    session,
    on: (handler) => session.on(handler),
    send: (prompt) => session.send({ prompt }),
    clear: () => clearConversation(session),
    disableInstructions: (disabledInstructionSources) => session.rpc.options.update({ disabledInstructionSources }),
    disableBuiltInSkills: () => session.rpc.options.update({ includedBuiltinSkills: [] }),
  };
}

class CopilotRuntimeV2 extends SdkCopilotRuntime<V2.CopilotClient> {
  protected async create(config: OpenConfig) {
    return openedV2(await this.client.createSession(v2SessionOptions(config)));
  }

  protected async resume(id: string, config: OpenConfig) {
    return openedV2(await this.client.resumeSession(id, v2SessionOptions(config)));
  }
}

function openedV2(session: V2.CopilotSession): OpenedSession {
  return {
    session,
    on: (handler) => session.on(handler),
    send: (prompt) => session.send({ prompt }),
    clear: () => clearConversation(session),
    disableInstructions: (disabledSources) => session.rpc.options.update({ instructions: { disabledSources } }),
    disableBuiltInSkills: () => session.rpc.options.update({ skills: { includedBuiltinSkills: [] } }),
  };
}

/** The same session configuration in the groups v2 takes it in. */
export function v2SessionOptions(config: OpenConfig) {
  const {
    onPermissionRequest,
    askUserVariant,
    onUserInputRequest,
    onElicitationRequest,
    commands,
    tools,
    reasoningEffort,
    contextTier,
    enableFileHooks,
    enableSkills,
    skillDirectories,
    memory,
    customAgents,
    mcpServers,
    disabledMcpServers,
    ...root
  } = config;
  return {
    ...root,
    permissions: { onRequest: onPermissionRequest },
    interaction: { askUserVariant, onUserInputRequest, onElicitationRequest, commands },
    ...(tools ? { tools: { definitions: tools } } : {}),
    inference: { ...(reasoningEffort ? { reasoningEffort } : {}), ...(contextTier ? { contextTier } : {}) },
    ...(enableFileHooks === undefined ? {} : { hooks: { enableRepositoryHooks: enableFileHooks } }),
    ...(enableSkills === undefined ? {} : { skills: { enabled: enableSkills, directories: skillDirectories } }),
    ...(memory ? { state: { memory } } : {}),
    ...(customAgents ? { agents: { definitions: customAgents } } : {}),
    ...(mcpServers ? { mcp: { servers: mcpServers, disabledServers: disabledMcpServers } } : {}),
  } satisfies V2.SessionOptionsBase;
}

type ReasoningEffort = NonNullable<ModelInfo["supportedReasoningEfforts"]>[number];

const SERVER_POLL_MS = 100;

const CONTEXT_TIERS: readonly unknown[] = ["default", "long_context"];

/**
 * Narrows the developer's saved `effortLevel` and `contextTier` to what a
 * session can be given. Effort is dropped unless the model lists that level:
 * Copilot refuses to create a session that asks a model, `auto` included, for
 * an effort it doesn't support.
 */
export function resolveModelSettings(
  saved: { effortLevel?: unknown; contextTier?: unknown },
  model: { supportedReasoningEfforts?: string[] } | undefined,
): Pick<CopilotSessionOptions, "reasoningEffort" | "contextTier"> {
  const effort = model?.supportedReasoningEfforts?.find((level) => level === saved.effortLevel);
  return {
    ...(effort ? { reasoningEffort: effort as ReasoningEffort } : {}),
    ...(CONTEXT_TIERS.includes(saved.contextTier) ? { contextTier: saved.contextTier as ContextTier } : {}),
  };
}

export function sdkSessionConfig(options: CopilotSessionOptions) {
  return {
    clientName: "rc-agent",
    model: options.model,
    workingDirectory: options.workingDirectory,
    onPermissionRequest: options.onPermissionRequest,
    // Loads the project's own Copilot configuration, its Skills included.
    // Measured on CLI 1.0.88: that brings in the project's `.claude/skills`
    // and `.github/skills`, and `~/.copilot/skills`, but not `~/.claude/skills`.
    enableConfigDiscovery: true,
    // The single question with choices, which the phone's picker shows.
    askUserVariant: "legacy" as const,
    onUserInputRequest: options.onUserInputRequest,
    // JSON-schema forms have no picker on the phone. Declined, so whatever
    // asked can carry on without an answer rather than wait for one.
    onElicitationRequest: () => ({ action: "decline" as const }),
    ...(options.tools ? { tools: options.tools } : {}),
    ...(options.systemMessage ? { systemMessage: options.systemMessage } : {}),
    ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
    ...(options.contextTier ? { contextTier: options.contextTier } : {}),
  };
}

export function exactSessionConfig(exact: ExactSession, customAgents: CustomAgentConfig[]) {
  const { skillDirectories, mcpServers } = exact;
  return {
    enableConfigDiscovery: false,
    enableFileHooks: false,
    // Off unless asked for once discovery is off.
    enableSkills: true,
    memory: { enabled: false },
    skillDirectories,
    customAgents,
    mcpServers,
  };
}

/** Copilot doesn't list its own GitHub server among those it finds, and starts it with the first Turn even with discovery off. */
const BUILT_IN_SERVER = "github-mcp-server";

/** A declared server replaces another of the same name, which disabling would take down too. */
export function serversToDisable(found: string[], { mcpServers, builtInMcpServers }: Pick<ExactSession, "mcpServers" | "builtInMcpServers">): string[] {
  return [...found, ...(builtInMcpServers ? [] : [BUILT_IN_SERVER])].filter((name) => !(name in mcpServers));
}

/** Copilot ignores the same list in a session's configuration, and forgets this one on a resume. */
async function dropStrayInstructions(opened: OpenedSession): Promise<void> {
  const { sources } = await opened.session.rpc.instructions.getSources();
  await opened.disableInstructions(strayInstructionSources(sources));
}

/** The slice of an SDK session that clearing its Conversation needs. */
type Rewindable<Model extends CurrentModel> = {
  getEvents(): Promise<{ id: string; type: string }[]>;
  rpc: {
    history: { rewind(params: { eventId: string; mode: "conversation" }): Promise<RewindResult> };
    model: {
      getCurrent(): Promise<Model>;
      switchTo(params: { modelId: string } & Omit<CurrentModel, "modelId" | "autoTier"> & Pick<Model, "autoTier">): Promise<unknown>;
    };
  };
};

type RewindResult = { outcome: string; eventsRemoved?: number; error?: string };

/**
 * Empties the Conversation, which is what `/clear` means on the phone, by
 * rewinding it to before its first message. Copilot offers SDK clients no
 * `/clear` of its own. Its documented way to clear, `history.clearContext`,
 * runs only from inside a tool call and seeds the cleared window with a
 * prompt, so reaching it would take a model call and the model choosing to
 * make it; a rewind takes neither, and keeps the session id.
 *
 * A rewind also undoes every model change made after the point it rewinds
 * to, so the session is put back on the model it was on: a Conversation
 * that was moved onto another model shouldn't silently drop back to the one
 * it started with.
 */
export async function clearConversation<Model extends CurrentModel>(session: Rewindable<Model>): Promise<void> {
  const first = (await session.getEvents()).find((e) => e.type === "user.message");
  if (!first) return;
  const before = await session.rpc.model.getCurrent();
  const result = await session.rpc.history.rewind({ eventId: first.id, mode: "conversation" });
  // Copilot counts the events removed only once the Conversation itself is
  // cut; a later cleanup step can still report failing, harmlessly.
  if (result.eventsRemoved === undefined) throw new Error(result.error ?? result.outcome);
  await restoreModel(session, before);
}

async function restoreModel<Model extends CurrentModel>(session: Rewindable<Model>, model: Model): Promise<void> {
  const { modelId, reasoningEffort, contextTier, autoTier } = model;
  if (!modelId) return;
  const now = await session.rpc.model.getCurrent();
  const same =
    now.modelId === modelId &&
    now.reasoningEffort === reasoningEffort &&
    now.contextTier === contextTier &&
    now.autoTier === autoTier;
  if (same) return;
  try {
    await session.rpc.model.switchTo({
      modelId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(contextTier ? { contextTier } : {}),
      // Copilot takes an Auto preference only alongside `auto` itself.
      ...(modelId === "auto" && autoTier ? { autoTier } : {}),
    });
  } catch (e) {
    throw new Error(`Conversation cleared, but couldn't put it back on ${modelId}: ${(e as Error).message}`);
  }
}

class SdkCopilotSession implements CopilotSessionHandle {
  private readonly session: SdkSession;

  constructor(private readonly opened: OpenedSession) {
    this.session = opened.session;
  }

  get sessionId(): string {
    return this.session.sessionId;
  }

  on(handler: (event: SessionEvent) => void): () => void {
    return this.opened.on(handler);
  }

  onDisconnected(handler: () => void): void {
    // Internal to the SDK, and the only signal that the runtime process has
    // gone: a dead runtime otherwise just stops sending events. Both SDKs
    // have it, and are pinned exactly.
    const internal = this.session as unknown as { _setOnDisconnected?: (cb: () => void) => void };
    internal._setOnDisconnected?.(handler);
  }

  async send(prompt: string): Promise<void> {
    await this.opened.send(prompt);
  }

  async abort(): Promise<void> {
    await this.session.abort();
  }

  async interruptMainTurn(): Promise<boolean> {
    // Flushing keeps the prompt queued behind the Turn, which then runs next.
    const { interrupted } = await this.session.rpc.interruptMainTurn({ flushQueued: true });
    return interrupted;
  }

  async listCommands(): Promise<CopilotCommand[]> {
    const { commands } = await this.session.rpc.commands.list();
    return commands;
  }

  async listSkills(): Promise<CopilotSkill[]> {
    const { skills } = await this.session.rpc.skills.list();
    return skills;
  }

  async finishSetup(names: string[], builtInSkills: boolean): Promise<UnavailableServer[]> {
    // Not in the session's configuration, because Copilot answers this only once every server has connected or failed.
    if (!builtInSkills) await this.opened.disableBuiltInSkills();
    const declared = async () => {
      const { servers } = await this.session.rpc.mcp.list();
      return names.map((name) => servers.find((s) => s.name === name) ?? { name, status: "not started", error: undefined });
    };
    // The developer may have turned off a server of the same name in their own settings.
    for (const { name, status } of await declared()) {
      if (status === "disabled") await this.session.rpc.mcp.enable({ serverName: name });
    }
    let servers = await declared();
    while (servers.some(({ status }) => status === "pending")) {
      await sleep(SERVER_POLL_MS);
      servers = await declared();
    }
    return servers
      .filter(({ status }) => status !== "connected")
      .map(({ name, status, error }) => ({ name, reason: status === "needs-auth" ? "needs sign-in" : (error ?? status) }));
  }

  async invokeCommand(name: string, input?: string): Promise<CopilotCommandResult> {
    return (await this.session.rpc.commands.invoke({ name, ...(input ? { input } : {}) })) as CopilotCommandResult;
  }

  async currentModel(): Promise<Partial<CopilotModelChoice>> {
    const { modelId, reasoningEffort } = await this.session.rpc.model.getCurrent();
    return { ...(modelId ? { modelId } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) };
  }

  async switchModel({ modelId, reasoningEffort }: CopilotModelChoice): Promise<void> {
    // The context tier is passed back as it is, so a switch leaves it alone.
    const { contextTier } = await this.session.rpc.model.getCurrent();
    const result = await this.session.rpc.model.switchTo({
      modelId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(contextTier ? { contextTier } : {}),
    });
    // A switch Copilot queues behind other work still happens, just later.
    if (result.status && result.status !== "applied" && !result.deferred) throw new Error(result.message ?? result.status);
  }

  async listTasks(): Promise<CopilotTask[]> {
    const { tasks } = await this.session.rpc.tasks.list();
    return tasks as CopilotTask[];
  }

  async cancelTask(id: string): Promise<void> {
    const { cancelled } = await this.session.rpc.tasks.cancel({ id });
    if (cancelled) return;
    // Copilot declines to cancel a detached shell (measured on CLI 1.0.88):
    // it reports `cancelled: false` and the shell runs to completion. Its
    // process group is signalled directly instead.
    const task = (await this.listTasks()).find((t) => t.id === id);
    if (task?.type === "shell" && task.attachmentMode === "detached" && task.status === "running" && task.pid) {
      killProcessGroupOf(task.pid);
    }
  }

  async listSchedules(): Promise<number[]> {
    const { entries } = await this.session.rpc.schedule.list();
    return entries.map((e) => e.id);
  }

  async stopSchedule(id: number): Promise<void> {
    await this.session.rpc.schedule.stop({ id });
  }

  async disconnect(): Promise<void> {
    await this.session.disconnect();
  }
}
