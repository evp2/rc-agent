import type { SkillInfo } from "../relay/client";

/** Which agent SDK is behind a {@link Harness}. */
export const HARNESS_KINDS = ["claude", "copilot", "pi"] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];

/**
 * The SDK-neutral seam the session code drives. Everything the connector
 * itself decides -- Commands, claims, the cursor, Auto-compact, the
 * Context-window warning -- sits above this interface and is written once.
 * Everything specific to one agent SDK sits below it, inside an adapter.
 */
export interface Harness {
  readonly kind: HarnessKind;
  readonly capabilities: {
    /** Whether `steer()` truncates the running Turn at its next tool-call boundary rather than merely queueing behind it. */
    steer: boolean;
    /** Whether the Harness takes the Connector's Memory rather than keeping its own. */
    memory: boolean;
  };
  /**
   * Checks the Harness can run at all -- at least that someone is signed in --
   * and throws with the Harness's own message if not. Called at startup before
   * a relay session is made, so a connector that could never answer a
   * Command fails before it prints a phone URL. A licence or policy refusal
   * may only surface later, from `open()`. With a setup, it runs nothing that
   * a session opened with that setup would leave out.
   */
  verify(setup?: HarnessSetup): Promise<void>;
  /** The declared items this Harness can't honour. Starts no process and calls no model. */
  checkSetup(setup: HarnessSetup): Promise<SetupProblem[]>;
  /** Refuses a setup that `checkSetup()` finds a problem with. */
  open(options: OpenOptions): Promise<HarnessSession>;
}

/** What a declaration comes to for one Harness, with every source found on this machine. */
export interface HarnessSetup {
  skills: DeclaredSkill[];
  /** Subagent definitions, which only a plugin brings. Empty for a Harness that has none. */
  agents: DeclaredAgent[];
  instructions: { path: string }[];
  /** With programs found and secrets already expanded. */
  mcpServers: DeclaredMcpServer[];
  /** Every secret expanded into `mcpServers`, so that it can be kept out of anything shown. */
  secrets: string[];
  /** On unless `false`. */
  builtInSkills?: boolean;
  /** Off unless `true`. */
  builtInMcpServers?: boolean;
  /** The Harness's own folder for this Worktree, to fill afresh on each `open()`. */
  generatedDir: string;
}

export interface DeclaredSkill {
  name: string;
  path: string;
  /** Absent for a Skill declared by itself. */
  plugin?: DeclaredPlugin;
}

export function skillItem({ name, plugin }: DeclaredSkill): string {
  return `Skill '${name}'${plugin ? ` of plugin '${plugin.name}'` : ""}`;
}

export interface DeclaredAgent {
  /** After any folders it is in, as in `review:security`. */
  name: string;
  path: string;
  plugin: DeclaredPlugin;
}

export interface DeclaredPlugin {
  name: string;
  /** Its own folder, or the shared download of it, so never to be written to. */
  path: string;
}

export function agentName({ name, plugin }: DeclaredAgent): string {
  return `${plugin.name}:${name}`;
}

export type DeclaredMcpServer = { name: string } & (
  | { type: "stdio"; command: string; args: string[]; env: Record<string, string> }
  | { type: "http" | "sse"; url: string; headers: Record<string, string> }
);

export interface UnavailableServer {
  name: string;
  reason: string;
}

export interface SetupProblem {
  item: string;
  reason: string;
}

export interface OpenOptions {
  projectDir: string;
  /** Absent means nothing is declared, and the Harness takes whatever it finds for itself. */
  setup?: HarnessSetup;
  /** The conversation to resume, from the state file. */
  resume?: string;
  /**
   * Called while a Turn is stalled on a Question. `signal` aborts on
   * `stop()` or `close()`, and the promise must then settle promptly
   * (rejecting is fine).
   */
  onQuestion(question: HarnessQuestion, signal: AbortSignal): Promise<HarnessAnswer>;
  /**
   * Called when the Harness uses its `show_image` tool. The adapter only
   * registers the tool and forwards here; everything about the file and its
   * trip to the phone is the connector's. The outcome goes back to the
   * Harness as the tool's result -- text only, never the image itself. Absent
   * means the Harness offers no `show_image` tool at all.
   */
  onShowImage?(image: HarnessImage, signal: AbortSignal): Promise<ShowImageOutcome>;
  /**
   * Called when the Harness uses its `archive_file` tool, the same way as
   * `onShowImage`: the adapter only registers the tool and forwards here.
   * Absent means the Harness offers no `archive_file` tool at all.
   */
  onArchiveFile?(file: HarnessFile, signal: AbortSignal): Promise<ArchiveFileOutcome>;
  /**
   * Called when the Harness uses its `list_siblings` tool, the same way as
   * `onShowImage`. Absent means the Harness offers no `list_siblings` tool at all.
   */
  onListSiblings?(signal: AbortSignal): Promise<ListSiblingsOutcome>;
  /**
   * Called when the Harness uses its `send_dispatch` tool, the same way as
   * `onListSiblings`. Absent means the Harness offers no `send_dispatch` tool at all.
   */
  onSendDispatch?(dispatch: HarnessDispatch, signal: AbortSignal): Promise<SendDispatchOutcome>;
  /**
   * Called when the Harness uses its `remember` tool, the same way as
   * `onShowImage`. Absent means the Harness offers no `remember` tool at all.
   */
  onRemember?(memory: HarnessMemory, signal: AbortSignal): Promise<RememberOutcome>;
  /**
   * Called when the Harness uses its `forget` tool, the same way as
   * `onRemember`. Absent means the Harness offers no `forget` tool at all.
   */
  onForget?(forget: HarnessForget, signal: AbortSignal): Promise<ForgetOutcome>;
  /**
   * The Memory text -- what to do with Memories and which exist -- to give
   * the model at the start of the Session. Absent, or resolving to
   * undefined, means the Harness adds nothing.
   */
  startupText?(): Promise<string | undefined>;
}

export interface HarnessSession {
  /** One stream for the whole session. It ends only after `close()`. */
  readonly events: AsyncIterable<HarnessEvent>;
  /** Starts a Turn, or queues it behind the Turn already running. */
  send(text: string): void;
  /** Streams a Command into the running Turn. Throws if it cannot be delivered. */
  steer(text: string): void;
  /**
   * Interrupts the running Turn, if any, and ends every Command still queued
   * behind it -- each is reported as a `turn_started` followed by a
   * `turn_ended { outcome: "stopped" }`, so whoever sent it hears how it
   * ended. Idempotent.
   */
  stop(): void;
  /** Kills one Background task. Idempotent; a no-op for an unknown or settled id. */
  killTask(taskId: string): Promise<void>;
  close(): Promise<void>;
}

/**
 * The neutral Question shape: it is the one the relay and phone already
 * carry. Claude's `AskUserQuestion` input is this shape natively. Copilot's
 * single-question `ask_user` becomes a one-element `questions` array.
 */
/** The `toolUseId` prefix of a Question the connector asks itself, while running a Local command. */
export const CONNECTOR_QUESTION_ID_PREFIX = "connector-question-";

export interface HarnessQuestion {
  toolUseId: string;
  questions: {
    question: string;
    header?: string;
    options: { label: string; description?: string }[];
    multiSelect: boolean;
  }[];
}

/** One `show_image` call: a file on this machine the Harness chose to show the human. */
export interface HarnessImage {
  /** The call's own tool-use id, so the phone can put the picture where the call was. */
  toolUseId: string;
  path: string;
  caption?: string;
}

/** Either the Image reached the phone, or the reason it didn't, for the Harness to act on. */
export type ShowImageOutcome = { shown: true } | { shown: false; reason: string };

/** One `archive_file` call: a file on this machine the Harness chose to hand the human. */
export interface HarnessFile {
  /** The call's own tool-use id, so the phone can put the file's card where the call was. */
  toolUseId: string;
  path: string;
}

/** Either the Archived file reached the phone, under that name and size, or the reason it didn't. */
export type ArchiveFileOutcome =
  | { archived: true; filename: string; byteLength: number }
  | { archived: false; reason: string };

/** One session the Harness can address a Dispatch to. Never carries a Control code or secret. */
export interface HarnessSibling {
  sessionId: string;
  projectDir: string;
  harness: HarnessKind;
  name: string;
}

/** Either the sessions the Harness can reach, or the reason it could not find out. */
export type ListSiblingsOutcome = { siblings: HarnessSibling[] } | { reason: string };

/** One `send_dispatch` call: plain text addressed to one sibling by session id. */
export interface HarnessDispatch {
  to: string;
  text: string;
}

/** Either the relay is holding the Dispatch for a human to promote, or the reason it is not, for the Harness to act on. */
export type SendDispatchOutcome = { sent: true } | { sent: false; reason: string };

/** Where a Memory lives: for every project, or for this repository only. */
export type RememberScope = "global" | "project";

/** One `remember` call: a Memory the Harness was asked to save. */
export interface HarnessMemory {
  toolUseId: string;
  scope: RememberScope;
  name: string;
  description: string;
  content: string;
}

/** Either the Memory is written, with the index of the scope it was saved into as it now stands, or the reason it is not. */
export type RememberOutcome = { saved: true; index: string; replaced?: boolean } | { saved: false; reason: string };

/** One `forget` call: the scope and name of the Memory the Harness was asked to forget. */
export interface HarnessForget {
  toolUseId: string;
  scope: RememberScope;
  name: string;
}

/** Either the Memory is moved aside, with that scope's index as it now stands, or the reason it is not. */
export type ForgetOutcome = { forgotten: true; index: string } | { forgotten: false; reason: string };

export interface HarnessAnswer {
  answers: Record<string, string>;
  response?: string;
}

export interface HarnessUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Only when the Harness reports money in dollars. Not every Harness does. */
  costUsd?: number;
}

/** The Harness contract states the guarantees every Adapter meets. */
export type HarnessEvent =
  | { type: "conversation"; id: string; resumed: boolean; lostPrevious?: boolean }
  | { type: "announce"; model: string; permissionMode: string }
  | { type: "menu"; skills: SkillInfo[]; localCommands: SkillInfo[] }
  | { type: "turn_started"; cause: "command" | "steer" | "harness" }
  | { type: "assistant_text"; text: string }
  | { type: "tool_use"; toolUseId: string; name: string; input: unknown }
  | { type: "tool_result"; toolUseId: string; text?: string; isError: boolean }
  | { type: "status"; text: string }
  /** The declared MCP servers the session started without. `reason` may quote the server or a secret. */
  | { type: "mcp_servers_unavailable"; servers: UnavailableServer[] }
  | { type: "compacting"; trigger: "auto" | "manual" }
  | { type: "compacted"; preTokens?: number; postTokens?: number; contextPercentage?: number }
  | {
      type: "task_started";
      taskId: string;
      toolUseId?: string;
      description?: string;
      taskType?: string;
      ambient: boolean;
    }
  | {
      type: "task_settled";
      taskId: string;
      toolUseId?: string;
      status: "completed" | "failed" | "stopped";
      summary?: string;
      durationMs?: number;
      ambient: boolean;
    }
  | { type: "tasks_changed"; tasks: { taskId: string; taskType?: string; description?: string }[] }
  | {
      type: "turn_ended";
      outcome: "success" | "error" | "stopped";
      errors?: string[];
      durationMs: number;
      usage?: HarnessUsage;
      contextPercentage?: number;
    };
