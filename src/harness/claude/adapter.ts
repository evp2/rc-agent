import { realpathSync } from "node:fs";

import {
  createSdkMcpServer,
  tool,
  type CanUseTool,
  type HookInput,
  type HookJSONOutput,
  type McpSdkServerConfigWithInstance,
  type ModelUsage,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type query as realQuery,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { AsyncQueue } from "../../asyncQueue";
import { PERMISSION_MODE } from "../../config";
import { refuseUnsupported } from "../../harnessSetup";
import type { ClaudeProviderConfig } from "../../provider";
import type { SkillInfo } from "../../relay/client";
import { ARCHIVE_FILE_DESCRIPTION, ARCHIVE_FILE_PATH_DESCRIPTION, archivedText, forwardArchiveFile } from "../archiveFileTool";
import {
  DISPATCH_HELD,
  forwardListSiblings,
  forwardSendDispatch,
  LIST_SIBLINGS_DESCRIPTION,
  SEND_DISPATCH_DESCRIPTION,
  SEND_DISPATCH_TEXT_DESCRIPTION,
  SEND_DISPATCH_TO_DESCRIPTION,
  siblingsText,
} from "../dispatchTools";
import {
  forwardShowImage,
  IMAGE_SHOWN,
  SHOW_IMAGE_CAPTION_DESCRIPTION,
  SHOW_IMAGE_DESCRIPTION,
  SHOW_IMAGE_PATH_DESCRIPTION,
} from "../showImageTool";
import type {
  Harness,
  HarnessEvent,
  HarnessQuestion,
  HarnessSession,
  HarnessSetup,
  HarnessUsage,
  OpenOptions,
  SetupProblem,
} from "../types";
import { buildProviderEnv } from "./providerEnv";
import { query as defaultSdkQuery, sessionExists } from "./sdk";
import { pinned, projectRoutingVariables, userSettingsProblems } from "./routing";
import { claudeServers, importProblems, layOutSetup, pluginNameProblems, type SetupOptions, serverNameProblems } from "./setup";
import { probeSkills, selectLocalCommands, selectSkills } from "./skills";

type Menu = { skills: SkillInfo[]; localCommands: SkillInfo[] };

export interface ClaudeHarnessDeps {
  query: typeof realQuery;
  env: NodeJS.ProcessEnv;
  claudeExecutable?: string;
  /**
   * Reads the menu once when a session opens, so the phone has one before the
   * first Turn. Absent means no startup menu: the first Turn's `init` fills it.
   */
  probeMenu?: (projectDir: string, setupOptions?: SetupOptions) => Promise<Menu>;
  /** Absent means trust the id; a dead one then costs the first Turn before the session opens fresh. */
  sessionExists?: (sessionId: string, projectDir: string) => Promise<boolean>;
}

/** Builds a Claude adapter wired to the real SDK's `query()`, in the provider's environment. */
export function createClaudeHarness(provider: ClaudeProviderConfig, query: typeof realQuery = defaultSdkQuery): Harness {
  const env = buildProviderEnv(provider);
  const { claudeExecutable } = provider;
  return new ClaudeHarness({
    query,
    env,
    claudeExecutable,
    probeMenu: (projectDir, setupOptions) => probeSkills(query, projectDir, env, claudeExecutable, setupOptions),
    sessionExists,
  });
}

/**
 * Builds the plain-text user message the adapter streams, both as a Turn's
 * initial prompt and as a Steer delivered into an open query.
 *
 * `priority: 'now'` is what the measured SDK contract requires for a message
 * streamed into a Turn already running to truncate it rather than queue
 * behind whatever it was doing -- omitted for the initial prompt, where it
 * has no running Turn to truncate and no effect either way.
 */
function userTextMessage(text: string, opts: { priority?: "now" } = {}): SDKUserMessage {
  return {
    type: "user",
    message: { role: "user", content: text },
    parent_tool_use_id: null,
    ...opts,
  } as SDKUserMessage;
}

/**
 * The SDK's own internal consistency-check tag, seen firing harmlessly around
 * a steered or aborted sub-turn -- never meant for a human to read, so it
 * must never surface as a Turn error.
 */
const EDE_DIAGNOSTIC_PREFIX = "[ede_diagnostic]";

/** The CLI's whole answer to a resume it can't find: this error result, with no `init` before it. */
const resumeNotFound = (sessionId: string): string => `No conversation found with session ID: ${sessionId}`;

function stringifyToolResultContent(content: unknown): string | undefined {
  if (content === undefined || content === null) return undefined;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block && typeof block === "object" && "text" in block
          ? String((block as { text: unknown }).text)
          : JSON.stringify(block),
      )
      .join("\n");
  }
  return JSON.stringify(content);
}

/** What the in-process MCP server is called, so its tools reach the model as `mcp__rc-agent__<name>`. */
const MCP_SERVER_NAME = "rc-agent";

/**
 * The in-process MCP server carrying the connector's own tools, or nothing
 * when the session was opened with none of their callbacks. Each handler only
 * forwards: what happens to the file is the connector's business.
 */
function connectorToolsServer(options: OpenOptions): McpSdkServerConfigWithInstance | undefined {
  const tools = [
    ...(options.onShowImage ? [showImageTool(options.onShowImage)] : []),
    ...(options.onArchiveFile ? [archiveFileTool(options.onArchiveFile)] : []),
    ...(options.onListSiblings ? [listSiblingsTool(options.onListSiblings)] : []),
    ...(options.onSendDispatch ? [sendDispatchTool(options.onSendDispatch)] : []),
  ];
  return tools.length ? createSdkMcpServer({ name: MCP_SERVER_NAME, tools, alwaysLoad: true }) : undefined;
}

/**
 * The CLI sends every MCP call's own tool-use id along in `_meta`, which is
 * what lets the phone put the result where the call was.
 */
function callOf(extra: unknown): { toolUseId: string | undefined; signal: AbortSignal } {
  const { _meta, signal } = extra as { _meta?: Record<string, unknown>; signal: AbortSignal };
  const toolUseId = _meta?.["claudecode/toolUseId"];
  return { toolUseId: typeof toolUseId === "string" && toolUseId ? toolUseId : undefined, signal };
}

function showImageTool(onShowImage: NonNullable<OpenOptions["onShowImage"]>) {
  return tool(
    "show_image",
    SHOW_IMAGE_DESCRIPTION,
    {
      path: z.string().describe(SHOW_IMAGE_PATH_DESCRIPTION),
      caption: z.string().optional().describe(SHOW_IMAGE_CAPTION_DESCRIPTION),
    },
    async ({ path, caption }, extra) => {
      const { toolUseId, signal } = callOf(extra);
      if (!toolUseId) {
        // Without it the phone could never place the picture, so it would
        // vanish; better the Harness hears that than believes it was shown.
        return {
          content: [{ type: "text", text: "the image couldn't be shown: this call carried no tool-use id" }],
          isError: true,
        };
      }
      const outcome = await forwardShowImage(onShowImage, { toolUseId, path, ...(caption ? { caption } : {}) }, signal);
      return outcome.shown
        ? { content: [{ type: "text", text: IMAGE_SHOWN }] }
        : { content: [{ type: "text", text: outcome.reason }], isError: true };
    },
  );
}

function archiveFileTool(onArchiveFile: NonNullable<OpenOptions["onArchiveFile"]>) {
  return tool(
    "archive_file",
    ARCHIVE_FILE_DESCRIPTION,
    { path: z.string().describe(ARCHIVE_FILE_PATH_DESCRIPTION) },
    async ({ path }, extra) => {
      const { toolUseId, signal } = callOf(extra);
      if (!toolUseId) {
        return {
          content: [{ type: "text", text: "the file couldn't be archived: this call carried no tool-use id" }],
          isError: true,
        };
      }
      const outcome = await forwardArchiveFile(onArchiveFile, { toolUseId, path }, signal);
      return outcome.archived
        ? { content: [{ type: "text", text: archivedText(outcome.filename, outcome.byteLength) }] }
        : { content: [{ type: "text", text: outcome.reason }], isError: true };
    },
  );
}

function listSiblingsTool(onListSiblings: NonNullable<OpenOptions["onListSiblings"]>) {
  return tool("list_siblings", LIST_SIBLINGS_DESCRIPTION, {}, async (_args, extra) => {
    const outcome = await forwardListSiblings(onListSiblings, callOf(extra).signal);
    return "siblings" in outcome
      ? { content: [{ type: "text", text: siblingsText(outcome.siblings) }] }
      : { content: [{ type: "text", text: outcome.reason }], isError: true };
  });
}

function sendDispatchTool(onSendDispatch: NonNullable<OpenOptions["onSendDispatch"]>) {
  return tool(
    "send_dispatch",
    SEND_DISPATCH_DESCRIPTION,
    {
      to: z.string().describe(SEND_DISPATCH_TO_DESCRIPTION),
      text: z.string().describe(SEND_DISPATCH_TEXT_DESCRIPTION),
    },
    async ({ to, text }, extra) => {
      const outcome = await forwardSendDispatch(onSendDispatch, { to, text }, callOf(extra).signal);
      return outcome.sent
        ? { content: [{ type: "text", text: DISPATCH_HELD }] }
        : { content: [{ type: "text", text: outcome.reason }], isError: true };
    },
  );
}

async function* after<T>(ready: Promise<unknown>, items: AsyncIterable<T>): AsyncGenerator<T> {
  await ready;
  yield* items;
}

type TurnEndedExtra = Partial<Omit<Extract<HarnessEvent, { type: "turn_ended" }>, "type" | "durationMs">>;

const ZERO_USAGE: HarnessUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };

/** Every model the query called -- main loop, subagents, compaction -- as one figure. */
function sumModelUsage(modelUsage: Record<string, ModelUsage>): HarnessUsage {
  return Object.values(modelUsage).reduce<HarnessUsage>(
    (sum, m) => ({
      inputTokens: sum.inputTokens + m.inputTokens,
      outputTokens: sum.outputTokens + m.outputTokens,
      cacheReadTokens: sum.cacheReadTokens + m.cacheReadInputTokens,
      cacheWriteTokens: sum.cacheWriteTokens + m.cacheCreationInputTokens,
      costUsd: (sum.costUsd ?? 0) + m.costUSD,
    }),
    ZERO_USAGE,
  );
}

/**
 * Whether the running total started over since `earlier`: any token count
 * fell. Read off the token counts only, never cost -- cost is a float summed
 * in whatever order the models arrive, so it can dip by a rounding error with
 * nothing restarted, and reading that as a restart would report the query's
 * whole running total again.
 */
function wasRestarted(total: HarnessUsage, earlier: HarnessUsage): boolean {
  return (
    total.inputTokens < earlier.inputTokens ||
    total.outputTokens < earlier.outputTokens ||
    total.cacheReadTokens < earlier.cacheReadTokens ||
    total.cacheWriteTokens < earlier.cacheWriteTokens
  );
}

function subtractUsage(total: HarnessUsage, earlier: HarnessUsage): HarnessUsage {
  return {
    inputTokens: total.inputTokens - earlier.inputTokens,
    outputTokens: total.outputTokens - earlier.outputTokens,
    cacheReadTokens: total.cacheReadTokens - earlier.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens - earlier.cacheWriteTokens,
    // The same rounding error can leave a Turn that added nothing a hair
    // below zero.
    costUsd: Math.max(0, (total.costUsd ?? 0) - (earlier.costUsd ?? 0)),
  };
}

/**
 * Wraps one query()-per-Turn-chain: a fresh `query()` starts a chain, a Steer
 * or a Command sent while that chain's query is still open streams into its
 * input instead of starting a new one, and the chain ends only once its
 * generator does (drained, aborted, or dead). Everything below this class is
 * SDK message shapes; everything above sees only neutral Harness events.
 */
class ClaudeHarnessSession implements HarnessSession {
  private readonly outbox = new AsyncQueue<HarnessEvent>();
  /**
   * One entry per message pushed into an SDK input queue (the initial prompt,
   * a queued Command, or a Steer), consumed FIFO as each one's own
   * `system:init` arrives -- what tells the adapter whether a fresh Turn was
   * caused by a Command, a Steer, or the Harness itself. Cleared whenever the
   * chain that was consuming it ends: anything still queued there was never
   * delivered (the subprocess is gone), so it must not mislabel a later,
   * unrelated chain's first Turn.
   */
  private readonly pendingCauses: ("command" | "steer")[] = [];
  private readonly liveTaskIds = new Set<string>();
  /** Seeded from `options.resume` when the CLI still has it, so the very first query resumes it; replaced by whatever each `system:init` reports. */
  private conversationId: string | undefined;
  private announcedConversationId: string | undefined;
  /** Set when the CLI rejected a resume, so the fresh Conversation that replaces it is reported as lost. */
  private resumeRejected = false;
  private activeInput: AsyncQueue<SDKUserMessage> | undefined;
  private activeAbort: AbortController | undefined;
  private activeQueryHandle: Query | undefined;
  private turnRunning = false;
  private closed = false;
  /** Set once a Turn's `init` has refreshed the menu, after which the startup probe's older reading is dropped. */
  private menuRefreshed = false;
  private serversReported = false;
  private chainPromise: Promise<void> = Promise.resolve();
  /**
   * The query's running usage as of its last result. The SDK's `modelUsage`
   * is a running total across every Turn of one query, so a Turn's own Usage
   * is what it added since then -- summing the totals instead would count
   * every earlier Turn again.
   */
  private queryTotals: HarnessUsage = ZERO_USAGE;

  constructor(
    private readonly deps: ClaudeHarnessDeps,
    private readonly options: OpenOptions,
    resumable: boolean,
    private readonly exact: SetupOptions | undefined,
  ) {
    this.conversationId = resumable ? options.resume : undefined;
    if (deps.probeMenu) this.publishStartupMenu(deps.probeMenu);
    if (options.setup?.mcpServers.length) this.startChain();
  }

  /** Not awaited by `open()`: the session is usable at once, and an empty menu for the moment this takes is harmless. */
  private publishStartupMenu(probeMenu: NonNullable<ClaudeHarnessDeps["probeMenu"]>): void {
    void probeMenu(this.options.projectDir, this.pinnedSetup()?.options)
      .then((menu) => {
        if (!this.menuRefreshed) this.outbox.push({ type: "menu", ...menu });
      })
      .catch((e) => console.error("Failed to probe skills at startup:", (e as Error).message));
  }

  get events(): AsyncIterable<HarnessEvent> {
    return this.outbox;
  }

  send(text: string): void {
    if (this.closed) return;
    this.pendingCauses.push("command");
    if (this.activeInput) this.activeInput.push(userTextMessage(text));
    else this.startChain(text);
  }

  steer(text: string): void {
    if (!this.turnRunning || !this.activeInput) throw new Error("no running Turn to Steer");
    this.pendingCauses.push("steer");
    this.activeInput.push(userTextMessage(text, { priority: "now" }));
  }

  stop(): void {
    this.activeAbort?.abort();
  }

  async killTask(taskId: string): Promise<void> {
    await this.activeQueryHandle?.stopTask(taskId).catch(() => undefined);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.activeAbort?.abort();
    await this.chainPromise.catch(() => undefined);
    this.outbox.close();
  }

  /** With no text, the query opens and waits for the first Command. */
  private startChain(initialText?: string): void {
    const input = new AsyncQueue<SDKUserMessage>();
    if (initialText !== undefined) input.push(userTextMessage(initialText));
    this.activeInput = input;
    const abortController = new AbortController();
    this.activeAbort = abortController;

    // A fresh server per query: an in-process MCP server instance binds to
    // one transport, and each query brings its own.
    const connectorTools = connectorToolsServer(this.options);
    const pinnedSetup = this.pinnedSetup();
    const claudeOptions: Options = {
      // Without this the SDK sends a minimal system prompt that never states
      // the working directory, so a model asked for "a file named x.txt" has
      // nothing to resolve the name against.
      systemPrompt: { type: "preset", preset: "claude_code" },
      permissionMode: PERMISSION_MODE,
      allowDangerouslySkipPermissions: true,
      cwd: this.options.projectDir,
      env: this.deps.env,
      ...pinnedSetup?.options,
      ...(this.deps.claudeExecutable ? { pathToClaudeCodeExecutable: this.deps.claudeExecutable } : {}),
      abortController,
      canUseTool: this.makeCanUseTool(),
      ...(this.conversationId ? { resume: this.conversationId } : {}),
      hooks: {
        PreCompact: [{ hooks: [this.makePreCompactHook()] }],
        ...(pinnedSetup ? { ConfigChange: [{ hooks: [this.makeConfigChangeHook(pinnedSetup.names)] }] } : {}),
      },
      ...(connectorTools ? { mcpServers: { [MCP_SERVER_NAME]: connectorTools } } : {}),
    };

    const { setup } = this.options;
    const heldPins = pinnedSetup?.later;
    let ready = (_: Promise<unknown>): void => undefined;
    const settled = new Promise<unknown>((resolve) => (ready = resolve));
    // A query that ends before it reads its input leaves nobody else to catch this.
    settled.catch(() => undefined);
    const prompt = setup?.mcpServers.length || heldPins ? after(settled, input) : input;
    const activeQuery = this.deps.query({ prompt, options: claudeOptions });
    ready(
      Promise.all([
        // A rejection ends the query before the first Command reaches the model.
        heldPins && activeQuery.applyFlagSettings({ env: heldPins }),
        setup?.mcpServers.length && this.connectServers(activeQuery, setup, claudeOptions.mcpServers, abortController.signal),
      ]),
    );
    this.activeQueryHandle = activeQuery;
    // Every query's running total starts again from zero, resumed or not.
    this.queryTotals = ZERO_USAGE;
    this.chainPromise = this.drain(activeQuery, abortController);
  }

  /** Handed over once the query is open, because the SDK would put servers given in its options on the command line. */
  private async connectServers(
    activeQuery: Query,
    setup: HarnessSetup,
    connectorServers: Options["mcpServers"],
    signal: AbortSignal,
  ): Promise<void> {
    const { errors, refusal } = await activeQuery.setMcpServers({ ...claudeServers(setup), ...connectorServers }).then(
      ({ errors }) => ({ errors, refusal: undefined }),
      (e: Error) => ({ errors: {} as Record<string, string>, refusal: e.message }),
    );
    // Throws when the query itself is over; the next one to open reports instead.
    const servers = await activeQuery.mcpServerStatus().catch(() => undefined);
    if (!servers) return;
    const statuses = new Map(servers.map((server) => [server.name, server]));
    const unavailable = setup.mcpServers.flatMap(({ name }) => {
      const server = statuses.get(name);
      if (server?.status === "connected") return [];
      if (server?.status === "needs-auth") return [{ name, reason: "it needs sign-in" }];
      return [{ name, reason: server?.error ?? errors[name] ?? refusal ?? server?.status ?? "Claude left it out" }];
    });
    if (signal.aborted || this.activeQueryHandle !== activeQuery || this.serversReported) return;
    this.serversReported = true;
    if (unavailable.length > 0) this.outbox.push({ type: "mcp_servers_unavailable", servers: unavailable });
  }

  /** Read afresh for each query, because the project's settings may have changed since the last one. */
  private pinnedSetup(): { options: SetupOptions; names: string[]; later?: Record<string, string> } | undefined {
    if (!this.exact) return undefined;
    const names = projectRoutingVariables(realpathSync(this.options.projectDir));
    const { atStart, later } = pinned(names, this.exact.env ?? {});
    const { settings } = this.exact;
    const withPins = (pins: Record<string, string>) => ({ ...settings.env, ...pins });
    return { options: { ...this.exact, settings: { ...settings, env: withPins(atStart) } }, names, later: later && withPins(later) };
  }

  /** Claude applies an edited settings file to a running query, where a variable that wasn't pinned would take effect. */
  private makeConfigChangeHook(names: string[]): (input: HookInput) => Promise<HookJSONOutput> {
    return async (input) => {
      if (input.hook_event_name !== "ConfigChange") return {};
      const added = projectRoutingVariables(realpathSync(this.options.projectDir)).filter((name) => !names.includes(name));
      if (added.length === 0) return {};
      const reason = `the project now sets ${added.join(", ")}, which can redirect model requests`;
      this.outbox.push({ type: "status", text: `ignored a change to ${input.file_path ?? "the project's settings"}, because ${reason}` });
      return { decision: "block", reason };
    };
  }

  private makePreCompactHook(): (input: HookInput) => Promise<Record<string, never>> {
    return async (input) => {
      // `trigger: 'manual'` is a human's or Auto-compact's own already-expected
      // `/compact` -- not the involuntary case this reports.
      if (input.hook_event_name === "PreCompact" && input.trigger === "auto") {
        this.outbox.push({ type: "compacting", trigger: "auto" });
      }
      return {};
    };
  }

  private makeCanUseTool(): CanUseTool {
    return async (toolName, input, toolOpts) => {
      if (toolName !== "AskUserQuestion") return { behavior: "allow", updatedInput: input };
      const question: HarnessQuestion = {
        toolUseId: toolOpts.toolUseID,
        questions: (input as { questions: HarnessQuestion["questions"] }).questions,
      };
      try {
        const answer = await this.options.onQuestion(question, toolOpts.signal);
        return {
          behavior: "allow",
          updatedInput: { questions: question.questions, answers: answer.answers, response: answer.response },
        };
      } catch {
        // The CLI replaces this message with its own on interrupt; the session's Withdrawn note tells the model instead.
        return { behavior: "deny", message: "question withdrawn", interrupt: true };
      }
    };
  }

  private async readContextPercentage(activeQuery: Query): Promise<number | undefined> {
    try {
      const { percentage } = await activeQuery.getContextUsage();
      return Math.round(percentage);
    } catch (e) {
      console.error("Failed to get context usage:", (e as Error).message);
      return undefined;
    }
  }

  private async drain(activeQuery: Query, abortController: AbortController): Promise<void> {
    let turnStartedAt = Date.now();
    let turnStartedForCurrentSubturn = false;
    /** Set when the query died between Turns, for whatever was sent and never got to run. */
    let deathMessage: string | undefined;
    let replaceMissingConversation = false;

    const ensureTurnStarted = (): void => {
      if (turnStartedForCurrentSubturn) return;
      turnStartedForCurrentSubturn = true;
      turnStartedAt = Date.now();
      this.turnRunning = true;
      this.outbox.push({ type: "turn_started", cause: this.pendingCauses.shift() ?? "harness" });
    };

    const endSubturn = (outcome: "success" | "error" | "stopped", extra: TurnEndedExtra = {}): void => {
      this.turnRunning = false;
      turnStartedForCurrentSubturn = false;
      this.outbox.push({ type: "turn_ended", outcome, durationMs: Date.now() - turnStartedAt, ...extra });
    };

    try {
      for await (const message of activeQuery) {
        // A Stop can land while the generator is mid-yield; bailing out here
        // bounds the drain by the signal regardless of what the generator
        // does further, and `for await`'s implicit `return()` call tells the
        // underlying query to stop too.
        if (abortController.signal.aborted) break;

        const isInit = message.type === "system" && message.subtype === "init";
        if (isInit && turnStartedForCurrentSubturn) {
          // A Steer's fresh init can land before the sub-turn it truncates
          // ever reports its own result -- the real SDK produces both
          // orderings. Close the old one out first so turn_ended always
          // precedes the next turn_started, regardless of which one this is.
          endSubturn("success");
        }
        if (isInit) {
          ensureTurnStarted();
          this.handleInit(message, activeQuery);
          continue;
        }

        // A message type this adapter doesn't translate at all (the real SDK
        // has plenty -- rate-limit notices, worker lifecycle, ...) must not
        // start a Turn for arriving. Otherwise one landing between two
        // Commands, or ahead of the very first Turn's own init, would be
        // read as a spurious Harness-started Turn, immediately closed out the
        // instant the real init followed it.
        if (!this.isRecognizedNonInit(message)) continue;

        // A Background task outlives the Turn that started it, so news of one
        // landing between Turns is the session's, not a Turn of its own --
        // the Turn it may wake the agent into comes with its own `init`.
        if (!turnStartedForCurrentSubturn && this.isBackgroundTaskNews(message)) {
          this.translateNonInit(message);
          continue;
        }

        // A Local command Steered in is answered by the CLI itself, inside
        // whatever Turn is running, with no fresh `init` to confirm it. Its
        // output is the first sign it was taken, so the Steer's Turn starts
        // here -- otherwise whoever Steered it waits on that Turn forever.
        if (
          turnStartedForCurrentSubturn &&
          this.pendingCauses[0] === "steer" &&
          message.type === "system" &&
          message.subtype === "local_command_output"
        ) {
          endSubturn("success");
        }
        if (!turnStartedForCurrentSubturn && this.pendingCauses.length === 0 && this.isResumeNotFound(message)) {
          this.forgetConversation();
          replaceMissingConversation = true;
          break;
        }
        ensureTurnStarted();
        if (this.translateNonInit(message)) continue;

        if (message.type === "system" && message.subtype === "compact_boundary") {
          const { pre_tokens, post_tokens } = message.compact_metadata;
          const contextPercentage = await this.readContextPercentage(activeQuery);
          this.outbox.push({ type: "compacted", preTokens: pre_tokens, postTokens: post_tokens, contextPercentage });
          continue;
        }

        if (message.type === "result") {
          const totals = sumModelUsage(message.modelUsage);
          // A restarted total (a /clear, or a crash's zeroed result) is all new.
          const usage = wasRestarted(totals, this.queryTotals) ? totals : subtractUsage(totals, this.queryTotals);
          this.queryTotals = totals;
          if (message.subtype === "success") {
            const contextPercentage = await this.readContextPercentage(activeQuery);
            endSubturn("success", { usage, contextPercentage });
          } else {
            if (this.isResumeNotFound(message)) this.forgetConversation();
            endSubturn("error", { usage, errors: message.errors.length ? message.errors : [message.subtype] });
          }
        }
      }
    } catch (e) {
      if (!abortController.signal.aborted) {
        const msg = (e as Error).message;
        console.error("Turn failed:", msg);
        // `[ede_diagnostic]` is the SDK's own internal consistency-check tag,
        // never meant for a human -- the Turn it fires around went on to
        // succeed.
        const diagnostic = msg.startsWith(EDE_DIAGNOSTIC_PREFIX);
        if (turnStartedForCurrentSubturn) {
          endSubturn(diagnostic ? "success" : "error", { errors: diagnostic ? undefined : [msg] });
        } else if (!diagnostic) {
          // Between Turns: the previous one already reported its outcome, so
          // this is only news to whatever was sent and never got to run --
          // reported below, against each of those.
          deathMessage = msg;
        }
      }
    } finally {
      if (abortController.signal.aborted) {
        // A Stop kills the whole subprocess, background children included,
        // with no further task_notification ever coming for them -- say so
        // ourselves, and before the Turn's own turn_ended, so a Stop's
        // effects on Background tasks are visible before the Turn it
        // stopped is reported over.
        for (const taskId of this.liveTaskIds) {
          this.outbox.push({ type: "task_settled", taskId, status: "stopped", ambient: false });
        }
        this.liveTaskIds.clear();
      }
      // The generator ended (drained or aborted) with a sub-turn still open
      // -- guarantee pairing rather than leave it stuck forever.
      if (turnStartedForCurrentSubturn) endSubturn(abortController.signal.aborted ? "stopped" : "success");

      // Anything still queued here was never delivered -- the subprocess
      // this chain drove is gone. Each one still gets a Turn that starts and
      // ends, so whoever sent it hears how it went instead of waiting for a
      // Turn that is never coming; and none of them may label a later
      // chain's Turn.
      for (const cause of this.pendingCauses.splice(0)) {
        this.outbox.push({ type: "turn_started", cause });
        if (abortController.signal.aborted) {
          this.outbox.push({ type: "turn_ended", outcome: "stopped", durationMs: 0 });
        } else if (cause === "steer" && deathMessage === undefined) {
          // The query ended cleanly with the Steer taken into the Turn it was
          // aimed at: absorbed, not failed.
          this.outbox.push({ type: "turn_ended", outcome: "success", durationMs: 0 });
        } else {
          this.outbox.push({
            type: "turn_ended",
            outcome: "error",
            errors: [deathMessage ?? "the agent's process ended before this could run"],
            durationMs: 0,
          });
        }
      }
      this.activeInput = undefined;
      this.activeAbort = undefined;
      this.activeQueryHandle = undefined;
    }
    if (replaceMissingConversation && !this.closed) this.startChain();
  }

  private isResumeNotFound(message: SDKMessage): boolean {
    return (
      message.type === "result" &&
      message.subtype !== "success" &&
      !!this.conversationId &&
      message.errors.includes(resumeNotFound(this.conversationId))
    );
  }

  private forgetConversation(): void {
    this.conversationId = undefined;
    this.resumeRejected = true;
  }

  /** Everything a fresh `system:init` triggers, once the caller has already sequenced the Turn boundary around it. */
  private handleInit(message: Extract<SDKMessage, { type: "system"; subtype: "init" }>, activeQuery: Query): void {
    this.conversationId = message.session_id;
    if (this.resumeRejected) {
      this.resumeRejected = false;
      this.outbox.push({ type: "conversation", id: message.session_id, resumed: false, lostPrevious: true });
    } else if (this.announcedConversationId === undefined) {
      const requested = this.options.resume;
      const resumed = !!requested && requested === message.session_id;
      this.outbox.push({
        type: "conversation",
        id: message.session_id,
        resumed,
        ...(requested && !resumed ? { lostPrevious: true as const } : {}),
      });
    } else if (this.announcedConversationId !== message.session_id) {
      // A later query reported a different id for the same conversation --
      // whatever the connector persisted must follow it, or the next restart
      // resumes a stale one.
      this.outbox.push({ type: "conversation", id: message.session_id, resumed: true });
    }
    this.announcedConversationId = message.session_id;
    this.outbox.push({ type: "announce", model: message.model, permissionMode: message.permissionMode });

    const initSkillNames = message.skills;
    void activeQuery
      .supportedCommands()
      .then((commands) => {
        this.menuRefreshed = true;
        this.outbox.push({
          type: "menu",
          skills: selectSkills(commands, initSkillNames),
          localCommands: selectLocalCommands(commands, initSkillNames),
        });
      })
      .catch((e) => console.error("Failed to refresh the menu:", (e as Error).message));
  }

  /**
   * Whether a non-`init` message is one this adapter actually turns into
   * something -- content, a compaction, or a Turn's own outcome. Checked
   * before starting a Turn for a message at all, since the real SDK emits
   * message types with no per-Turn meaning (a `rate_limit_event`, a worker
   * lifecycle notice, ...) that must never be mistaken for one.
   */
  private isRecognizedNonInit(message: SDKMessage): boolean {
    if (message.type === "system") {
      return (
        message.subtype === "local_command_output" ||
        message.subtype === "task_started" ||
        message.subtype === "task_notification" ||
        message.subtype === "background_tasks_changed" ||
        message.subtype === "compact_boundary"
      );
    }
    return message.type === "conversation_reset" || message.type === "assistant" || message.type === "user" || message.type === "result";
  }

  private isBackgroundTaskNews(message: SDKMessage): boolean {
    return (
      message.type === "system" &&
      (message.subtype === "task_started" ||
        message.subtype === "task_notification" ||
        message.subtype === "background_tasks_changed")
    );
  }

  /** Translates every message shape except `init`/`compact_boundary`/`result`, which the caller handles itself. Returns true when handled. */
  private translateNonInit(message: SDKMessage): boolean {
    if (message.type === "system" && message.subtype === "local_command_output") {
      this.outbox.push({ type: "status", text: message.content });
      return true;
    }
    if (message.type === "conversation_reset") {
      this.outbox.push({ type: "status", text: "conversation cleared" });
      return true;
    }
    if (message.type === "system" && message.subtype === "task_started") {
      this.liveTaskIds.add(message.task_id);
      this.outbox.push({
        type: "task_started",
        taskId: message.task_id,
        toolUseId: message.tool_use_id,
        description: message.description,
        taskType: message.task_type ?? (message.subagent_type ? "subagent" : undefined),
        ambient: !!message.skip_transcript,
      });
      return true;
    }
    if (message.type === "system" && message.subtype === "task_notification") {
      this.liveTaskIds.delete(message.task_id);
      this.outbox.push({
        type: "task_settled",
        taskId: message.task_id,
        toolUseId: message.tool_use_id,
        status: message.status,
        summary: message.summary,
        durationMs: message.usage?.duration_ms,
        ambient: !!message.skip_transcript,
      });
      return true;
    }
    if (message.type === "system" && message.subtype === "background_tasks_changed") {
      this.outbox.push({
        type: "tasks_changed",
        tasks: message.tasks.map((t) => ({ taskId: t.task_id, taskType: t.task_type, description: t.description })),
      });
      return true;
    }
    if (message.type === "assistant") {
      for (const block of message.message.content) {
        if (block.type === "text" && block.text) {
          this.outbox.push({ type: "assistant_text", text: block.text });
        } else if (block.type === "tool_use" && block.name === "AskUserQuestion") {
          // No event for the Harness's own question tool -- `onQuestion` (via
          // canUseTool) is the only channel it reaches the connector by.
        } else if (block.type === "tool_use") {
          this.outbox.push({ type: "tool_use", toolUseId: block.id, name: block.name, input: block.input });
        }
      }
      return true;
    }
    if (message.type === "user") {
      const content = message.message.content;
      if (typeof content !== "string") {
        for (const block of content) {
          if (block.type === "tool_result") {
            this.outbox.push({
              type: "tool_result",
              toolUseId: block.tool_use_id,
              text: stringifyToolResultContent(block.content),
              isError: !!block.is_error,
            });
          }
        }
      }
      return true;
    }
    return false;
  }
}

/**
 * The Claude adapter: everything the Harness seam hides about the Claude
 * Agent SDK -- message shapes, how a Turn starts and ends, how a Steer is
 * delivered, and resume.
 */
export class ClaudeHarness implements Harness {
  readonly kind = "claude" as const;
  readonly capabilities = { steer: true, memory: false };

  constructor(private readonly deps: ClaudeHarnessDeps) {}

  /** Claude reports a missing login on the first Turn, as the Turn's error; there is nothing cheap to check before then. */
  async verify(): Promise<void> {}

  async checkSetup(setup: HarnessSetup): Promise<SetupProblem[]> {
    return [...importProblems(setup), ...serverNameProblems(setup), ...pluginNameProblems(setup), ...userSettingsProblems(this.deps.env)];
  }

  async open(options: OpenOptions): Promise<HarnessSession> {
    await refuseUnsupported(this, options.setup);
    const exact = options.setup && layOutSetup(options.setup, realpathSync(options.projectDir), this.deps.env);
    return new ClaudeHarnessSession(this.deps, options, await this.resumable(options), exact);
  }

  private async resumable({ resume, projectDir }: OpenOptions): Promise<boolean> {
    if (!resume || !this.deps.sessionExists) return true;
    try {
      return await this.deps.sessionExists(resume, projectDir);
    } catch {
      return true;
    }
  }
}
