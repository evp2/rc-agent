import type { SkillInfo } from "../relay/client";

/** Which agent SDK is behind an {@link Engine}. */
export const ENGINE_KINDS = ["claude", "copilot", "pi"] as const;
export type EngineKind = (typeof ENGINE_KINDS)[number];

/**
 * The SDK-neutral seam the session code drives. Everything the connector
 * itself decides -- Commands, claims, the cursor, Auto-compact, the
 * Context-window warning -- sits above this interface and is written once.
 * Everything specific to one agent SDK sits below it, inside an adapter.
 */
export interface Engine {
  readonly kind: EngineKind;
  readonly capabilities: {
    /** Whether `steer()` truncates the running Turn at its next tool-call boundary rather than merely queueing behind it. */
    steer: boolean;
    /** Whether the Engine takes the Connector's Memory (`remember`, `forget` and the startup text) rather than keeping its own. */
    memory: boolean;
  };
  /**
   * Checks the Engine can run at all -- at least that someone is signed in --
   * and throws with the Engine's own message if not. Called at startup before
   * a relay session is made, so a connector that could never answer a
   * Command fails before it prints a phone URL. A licence or policy refusal
   * may only surface later, from `open()`.
   */
  verify(): Promise<void>;
  open(options: OpenOptions): Promise<EngineSession>;
}

export interface OpenOptions {
  projectDir: string;
  /** The conversation to resume, from the state file. */
  resume?: string;
  /**
   * Called while a Turn is stalled on a Question. `signal` aborts on
   * `stop()` or `close()`, and the promise must then settle promptly
   * (rejecting is fine).
   */
  onQuestion(question: EngineQuestion, signal: AbortSignal): Promise<EngineAnswer>;
  /**
   * Called when the Engine uses its `show_image` tool. The adapter only
   * registers the tool and forwards here; everything about the file and its
   * trip to the phone is the connector's. The outcome goes back to the
   * Engine as the tool's result -- text only, never the image itself. Absent
   * means the Engine offers no `show_image` tool at all.
   */
  onShowImage?(image: EngineImage, signal: AbortSignal): Promise<ShowImageOutcome>;
  /**
   * Called when the Engine uses its `archive_file` tool, the same way as
   * `onShowImage`: the adapter only registers the tool and forwards here.
   * Absent means the Engine offers no `archive_file` tool at all.
   */
  onArchiveFile?(file: EngineFile, signal: AbortSignal): Promise<ArchiveFileOutcome>;
  /**
   * Called when the Engine uses its `list_siblings` tool, the same way as
   * `onShowImage`. Absent means the Engine offers no `list_siblings` tool at all.
   */
  onListSiblings?(signal: AbortSignal): Promise<ListSiblingsOutcome>;
  /**
   * Called when the Engine uses its `send_dispatch` tool, the same way as
   * `onListSiblings`. Absent means the Engine offers no `send_dispatch` tool at all.
   */
  onSendDispatch?(dispatch: EngineDispatch, signal: AbortSignal): Promise<SendDispatchOutcome>;
  /**
   * Called when the Engine uses its `remember` tool, the same way as
   * `onShowImage`. Absent means the Engine offers no `remember` tool at all.
   */
  onRemember?(memory: EngineMemory, signal: AbortSignal): Promise<RememberOutcome>;
  /**
   * Called when the Engine uses its `forget` tool, the same way as
   * `onRemember`. Absent means the Engine offers no `forget` tool at all.
   */
  onForget?(forget: EngineForget, signal: AbortSignal): Promise<ForgetOutcome>;
  /**
   * The Memory text -- what to do with Memories and which exist -- to give
   * the model at the start of the Session. Absent, or resolving to
   * undefined, means the Engine adds nothing.
   */
  startupText?(): Promise<string | undefined>;
}

export interface EngineSession {
  /** One stream for the whole session. It ends only after `close()`. */
  readonly events: AsyncIterable<EngineEvent>;
  /** Starts a Turn, or queues it behind the Turn already running (see invariants below). */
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

export interface EngineQuestion {
  toolUseId: string;
  questions: {
    question: string;
    header?: string;
    options: { label: string; description?: string }[];
    multiSelect: boolean;
  }[];
}

/** One `show_image` call: a file on this machine the Engine chose to show the human. */
export interface EngineImage {
  /** The call's own tool-use id, so the phone can put the picture where the call was. */
  toolUseId: string;
  path: string;
  caption?: string;
}

/** Either the Image reached the phone, or the reason it didn't, for the Engine to act on. */
export type ShowImageOutcome = { shown: true } | { shown: false; reason: string };

/** One `archive_file` call: a file on this machine the Engine chose to hand the human. */
export interface EngineFile {
  /** The call's own tool-use id, so the phone can put the file's card where the call was. */
  toolUseId: string;
  path: string;
}

/** Either the Archived file reached the phone, under that name and size, or the reason it didn't. */
export type ArchiveFileOutcome =
  | { archived: true; filename: string; byteLength: number }
  | { archived: false; reason: string };

/** One session the Engine can address a Dispatch to. Never carries a Control code or secret. */
export interface EngineSibling {
  sessionId: string;
  projectDir: string;
  engine: EngineKind;
  name: string;
}

/** Either the sessions the Engine can reach, or the reason it could not find out. */
export type ListSiblingsOutcome = { siblings: EngineSibling[] } | { reason: string };

/** One `send_dispatch` call: plain text addressed to one sibling by session id. */
export interface EngineDispatch {
  to: string;
  text: string;
}

/** Either the relay is holding the Dispatch for a human to promote, or the reason it is not, for the Engine to act on. */
export type SendDispatchOutcome = { sent: true } | { sent: false; reason: string };

/** Where a Memory lives: for every project, or for this repository only. */
export type RememberScope = "global" | "project";

/** One `remember` call: a Memory the Engine was asked to save. */
export interface EngineMemory {
  toolUseId: string;
  scope: RememberScope;
  name: string;
  description: string;
  content: string;
}

/** Either the Memory is written, with the index of the scope it was saved into as it now stands, or the reason it is not. */
export type RememberOutcome = { saved: true; index: string; replaced?: boolean } | { saved: false; reason: string };

/** One `forget` call: the scope and name of the Memory the Engine was asked to forget. */
export interface EngineForget {
  toolUseId: string;
  scope: RememberScope;
  name: string;
}

/** Either the Memory is moved aside, with that scope's index as it now stands, or the reason it is not. */
export type ForgetOutcome = { forgotten: true; index: string } | { forgotten: false; reason: string };

export interface EngineAnswer {
  answers: Record<string, string>;
  response?: string;
}

export interface EngineUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Only when the Engine reports money in dollars. Not every Engine does. */
  costUsd?: number;
}

/**
 * Guarantees every adapter meets, checked once by the shared guarantee suite
 * and relied on everywhere above the seam:
 *
 * 1. **Turn pairing.** Every `turn_started` is followed by exactly one
 *    `turn_ended`, including after `stop()`, an SDK error, or the
 *    underlying process dying.
 * 2. **Queueing, and Turns the Engine starts itself.** `send()` is legal at
 *    any time. If a Turn is already running, the text queues and starts
 *    after it, in FIFO order. An Engine may also start a Turn with no
 *    `send()` at all (`cause: "engine"`) -- the connector holds no Command
 *    claim for such a Turn, but a Stop still reaches it.
 * 3. **Steering.** `steer()` is legal only between a `turn_started` and its
 *    `turn_ended`, and only when `capabilities.steer` is true. A delivered
 *    Steer shows up as `turn_ended` followed by `turn_started { cause:
 *    "steer" }`. If `steer()` throws, the Steer never reached the Engine.
 * 4. **Conversation.** `open({ resume })` never throws because a
 *    conversation is missing -- it opens a fresh one and emits `conversation
 *    { resumed: false, lostPrevious: true }`. It does throw for auth,
 *    licence, or managed-settings failures.
 * 5. **Questions.** `onQuestion` is called only inside a Turn, at most once
 *    at a time. The Engine emits no `tool_use` for its own question tool.
 * 6. **Context percentage.** It is computed inside the adapter and attached
 *    to `turn_ended` and `compacted`, each against the Engine's own limit.
 * 7. **Local commands.** A Local command sent as text runs through `send()`
 *    on every Engine and produces a normal `turn_started` … `turn_ended`.
 *    The `menu` event lists only commands the Engine can actually run.
 */
export type EngineEvent =
  | { type: "conversation"; id: string; resumed: boolean; lostPrevious?: boolean }
  | { type: "announce"; model: string; permissionMode: string }
  | { type: "menu"; skills: SkillInfo[]; localCommands: SkillInfo[] }
  | { type: "turn_started"; cause: "command" | "steer" | "engine" }
  | { type: "assistant_text"; text: string }
  | { type: "tool_use"; toolUseId: string; name: string; input: unknown }
  | { type: "tool_result"; toolUseId: string; text?: string; isError: boolean }
  | { type: "status"; text: string }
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
      usage?: EngineUsage;
      contextPercentage?: number;
    };
