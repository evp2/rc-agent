import {
  PERMISSION_MODE,
  relayProvider,
  type ConnectorConfig,
  type InactivityCompactConfig,
  type ResolvedConnectorConfig,
} from "../config";
import { createHarness } from "../harness/create";
import { fakeHarnessPersona } from "../harness/fakePersonas";
import type { Harness, HarnessKind, HarnessSetup } from "../harness/types";
import { buildHarnessSetup, HarnessSetupError, refuseUnsupported } from "../harnessSetup";
import { RelayClient, SessionEndedError } from "../relay/client";
import type { StartReport } from "../startReport";
import { generatedSetupDir, isReusableState, readState, repositoryCacheDir, writeState, type ConnectorState } from "../state";
import { archiveFile } from "./archivedFiles";
import { persist } from "./commands";
import type { SessionContext } from "./context";
import { listSiblings, sendDispatch } from "./dispatch";
import { createBannerDeduper } from "./harnessEvents";
import { flushEvents } from "./events";
import { showImage } from "./images";
import { InFlight } from "./inFlight";
import { memoryOptions } from "./memory";
import { pumpHarnessEvents } from "./pump";
import { runTurn } from "./turn";
import { answerQuestion, watchForKills, watchForSteers } from "./watchers";

const POLL_INTERVAL_MS = 1750;
const FLUSH_INTERVAL_MS = 750;
// Roughly the phone's own status-poll cadence, so a corrected value is never
// more than about one of the phone's own polls late.
const INFLIGHT_RECONCILE_INTERVAL_MS = 5000;

/**
 * Whether Auto-compact should fire right now: at least one real Turn has ever
 * completed, the configured idle stretch has elapsed since then, and no
 * Auto-compact has already fired for this same idle stretch -- the last part
 * is what makes it fire once per idle period rather than repeating for as
 * long as the session stays untouched, with no separate suppression flag
 * needed.
 */
export function isAutoCompactDue(
  state: Pick<ConnectorState, "lastRealTurnCompletedAt" | "lastAutoCompactAt">,
  cfg: InactivityCompactConfig,
  now: number = Date.now(),
): boolean {
  if (!state.lastRealTurnCompletedAt) return false;
  const lastRealMs = Date.parse(state.lastRealTurnCompletedAt);
  const lastAutoMs = state.lastAutoCompactAt ? Date.parse(state.lastAutoCompactAt) : undefined;
  if (lastAutoMs !== undefined && lastAutoMs >= lastRealMs) return false;
  return now - lastRealMs >= cfg.afterMinutes * 60_000;
}

/**
 * Submits Auto-compact when it's due, through the same endpoint the phone
 * uses so it inherits the ordinary cursor/at-most-once/Steer handling every
 * other Command gets, rather than running as a special case here. Called once
 * per poll-loop tick, when the loop is never mid-`runTurn`; the one thing
 * that can still be busy then is a Turn the Harness started on its own, which
 * a `/compact` would otherwise Steer.
 *
 * `lastAutoCompactAt` is persisted only on a confirmed submission, never
 * speculatively: a failed POST must retry on the next tick, not be silently
 * treated as fired.
 */
export async function maybeSubmitAutoCompact(ctx: SessionContext): Promise<void> {
  const cfg = ctx.config.inactivityCompact;
  if (!cfg || ctx.harnessTurn || !isAutoCompactDue(ctx.state, cfg)) return;
  try {
    await ctx.client.postCommand("/compact");
    persist(ctx, { lastAutoCompactAt: new Date().toISOString() });
    console.log(`Auto-compact: submitted after ${cfg.afterMinutes}m idle.`);
  } catch (e) {
    if (e instanceof SessionEndedError) return;
    console.error("Failed to submit Auto-compact:", (e as Error).message);
  }
}

/**
 * Background tasks left running when a previous process died are gone with
 * it -- the agent process they were children of no longer exists. Reports
 * each as interrupted and empties the tray, so nothing sits spinning forever.
 */
export function reportTasksInterruptedByRestart(
  ctx: SessionContext,
  previous: ConnectorState["runningTasks"],
): void {
  if (!previous?.length) return;
  console.log(`Reporting ${previous.length} background task(s) interrupted by restart.`);
  for (const t of previous) {
    ctx.eventBuffer.push({
      type: "background_task_settled",
      task_id: t.task_id,
      tool_use_id: t.tool_use_id,
      task_status: "interrupted",
      text: t.description
        ? `interrupted by connector restart: ${t.description}`
        : "interrupted by connector restart",
    });
  }
  // The live set is per-process and empty after a restart; say so, so a
  // reload's replay of the last non-empty set doesn't show stale running work.
  ctx.eventBuffer.push({ type: "background_tasks_changed", tasks: [] });
  persist(ctx, { runningTasks: undefined });
}

/**
 * The Harness this connector drives. `CRC_FAKE_HARNESS` is set only by the e2e
 * rig, naming a scripted persona (see harness/fakePersonas.ts) to play
 * instead of a real, model-backed agent. Unset in every real deployment.
 */
function selectHarness(config: ConnectorConfig): Harness {
  const persona = process.env.CRC_FAKE_HARNESS;
  if (persona) return fakeHarnessPersona(persona, config.projectDir);
  return createHarness(config);
}

type Report = (report: StartReport) => void | Promise<void>;

async function declaredSetup(config: ResolvedConnectorConfig, harness: Harness, report: Report): Promise<HarnessSetup | undefined> {
  if (!config.harnessSetupIn) return undefined;
  try {
    await report({ type: "building" });
    const built = await buildHarnessSetup({
      path: config.harnessSetupIn,
      harness: harness.kind,
      generatedDir: generatedSetupDir(config.projectDir, harness.kind),
      cacheDir: repositoryCacheDir(),
      onFetch: (repository, sha) => void report({ type: "progress", text: `Fetching ${repository} at ${sha.slice(0, 12)}...` }),
    });
    await report({ type: "built" });
    if ("problems" in built) throw new HarnessSetupError(built.problems);
    await refuseUnsupported(harness, built.setup);
    return built.setup;
  } catch (e) {
    return failBuild(config, harness, report, e as Error);
  }
}

async function failBuild(config: ResolvedConnectorConfig, harness: Harness, report: Report, failure: Error): Promise<never> {
  await report({ type: "build_failed", message: failure.message });
  await postToPreviousSession(config, harness.kind, failure.message);
  throw failure;
}

/** Leaves the state file and the relay's Commands alone, so the next good start resumes as if this one never ran. */
async function postToPreviousSession(config: ResolvedConnectorConfig, harness: HarnessKind, failure: string): Promise<void> {
  const previous = readState(config.projectDir, harness);
  if (!isReusableState(previous, config, harness)) return;
  try {
    const client = await RelayClient.resume(config.relayBaseUrl, previous.sessionId, previous.secret);
    const text = `The connector couldn't start. This session carries on once the problem is fixed and the connector is started again.\n\n${failure}`;
    await client.postEvents([{ type: "error", text, is_error: true }]);
  } catch (e) {
    if (e instanceof SessionEndedError) return;
    console.error("Failed to post the build failure to the session:", (e as Error).message);
  }
}

export interface RunHandle {
  phoneUrl: string;
  staticUrl: string | undefined;
  controlUrl: string | undefined;
  sessionId: string;
  /** False when the session was newly minted, so callers can say which it was. */
  resumed: boolean;
  /** Resolves when the session loop has stopped and its last flush completed. */
  done: Promise<void>;
}

/**
 * Acquires a session for this project directory, preferring to resume the one
 * in the state file over minting a new one, so an ordinary restart costs the
 * phone no re-pairing.
 *
 * State belonging to a different project directory or Harness is ignored rather
 * than trusted, while state saved under a different relay address is resumed
 * at the current one -- see {@link isReusableState}.
 */
async function acquireSession(config: ResolvedConnectorConfig, harness: HarnessKind): Promise<{
  client: RelayClient;
  phoneUrl: string;
  staticUrl: string | undefined;
  controlUrl: string | undefined;
  resumed: ConnectorState | undefined;
}> {
  const previous = readState(config.projectDir, harness);

  if (isReusableState(previous, config, harness)) {
    try {
      const client = await RelayClient.resume(
        config.relayBaseUrl,
        previous.sessionId,
        previous.secret,
      );
      const relayMoved = previous.relayBaseUrl !== config.relayBaseUrl;
      if (relayMoved) {
        console.log(
          `The relay address changed from ${previous.relayBaseUrl} to ${config.relayBaseUrl}; ` +
            `kept session ${client.sessionId}.`,
        );
      } else {
        console.log(`Resumed session ${client.sessionId}`);
      }
      return {
        client,
        // A saved phone link names the relay address it was minted under.
        phoneUrl: (!relayMoved && previous.phoneUrl) || client.phoneUrl(),
        staticUrl: previous.staticUrl,
        // Asked for only when the state file has none, which is exactly the
        // session that predates control codes. Best-effort: an unreachable or
        // older relay costs a printed Control link, never the restart.
        controlUrl:
          previous.controlUrl ?? (await client.fetchControlUrl().catch(() => undefined)),
        resumed: previous,
      };
    } catch (e) {
      if (!(e instanceof SessionEndedError)) throw e;
      console.log("Previous session has ended; starting a new one.");
    }
  }

  const { client, phoneUrl, staticUrl, controlUrl } = await RelayClient.create(
    config.relayBaseUrl,
    config.connectorCredential,
    {
      permissionMode: PERMISSION_MODE,
      ...relayProvider(config),
      harness: config.harness,
      projectDir: config.projectDir,
    },
  );
  // Rotating discards the conversation along with the session, so a blank
  // transcript on the phone always means a genuinely fresh Claude.
  return { client, phoneUrl, staticUrl, controlUrl, resumed: undefined };
}

/**
 * Runs the session loop in the foreground until stopped. Returns once the
 * session is live, so a caller can report the phone URL before the loop ends.
 */
export async function runConnector(
  config: ResolvedConnectorConfig,
  harness: Harness = selectHarness(config),
  report: Report = () => undefined,
): Promise<RunHandle> {
  // Before a relay session exists, so that a failure never strands a paired phone.
  const setup = await declaredSetup(config, harness, report);
  await harness.verify(setup).catch((e) => {
    if (e instanceof HarnessSetupError) return failBuild(config, harness, report, e);
    throw e;
  });
  const { client, phoneUrl, staticUrl, controlUrl, resumed } = await acquireSession(config, harness.kind);
  const conversationId = resumed?.conversationId;

  // Declared before the context so the ledger's dependencies can close over
  // it: the ledger persists and emits through the same paths everything else
  // does, and the context in turn holds the ledger.
  let ctx: SessionContext;
  const inFlight = new InFlight(
    {
      setInFlight: (value) => client.setInFlight(value),
      persist: (patch) => persist(ctx, patch),
      emit: (event) => {
        ctx.eventBuffer.push(event);
      },
      log: (message) => console.log(message),
      error: (message) => console.error(message),
    },
    { cursor: resumed?.commandCursor },
  );

  // One Harness session for the connector's whole life. Throws here, at
  // startup, for an auth or licence problem -- never for a Conversation that
  // can no longer be resumed, which the Harness reports as lost instead.
  const harnessSession = await harness.open({
    projectDir: config.projectDir,
    ...(setup ? { setup } : {}),
    resume: conversationId,
    onQuestion: (question, signal) => answerQuestion(ctx, question, signal),
    onShowImage: (image, signal) => showImage(ctx, image, signal),
    onArchiveFile: (file, signal) => archiveFile(ctx, file, signal),
    onListSiblings: () => listSiblings(ctx),
    onSendDispatch: (dispatch) => sendDispatch(ctx, dispatch),
    ...(harness.capabilities.memory ? memoryOptions(config.projectDir) : {}),
  });

  ctx = {
    client,
    config,
    harness,
    harnessSession,
    setup,
    writeState,
    inFlight,
    // One for the whole process: it remembers the session banner across
    // Turns so it is announced once, not above every reply.
    bannerFor: createBannerDeduper(),
    state: {
      version: 1,
      projectDir: config.projectDir,
      relayBaseUrl: config.relayBaseUrl,
      sessionId: client.sessionId,
      secret: client.sessionSecret,
      phoneUrl,
      staticUrl,
      controlUrl,
      commandCursor: resumed?.commandCursor,
      conversationId,
      harness: harness.kind,
      inFlight: undefined,
      // Auto-compact's `lastRealTurnCompletedAt`/`lastAutoCompactAt` are
      // omitted on purpose, not forgotten: a restart resets the idle clock so
      // this process waits for the human to do something before submitting
      // anything on their behalf. Seeding them from `resumed` would undo that.
      pid: process.pid,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
    lastSkillsJson: undefined,
    conversationId,
    eventBuffer: [],
    running: true,
    sessionEnded: false,
    runningTasks: [],
    lastHandledKillAt: undefined,
    handBackBuffer: [],
    questionPending: false,
    withdrawnQuestions: [],
    currentTurn: undefined,
    harnessTurn: undefined,
    contextWarningActive: false,
    flushChain: Promise.resolve(),
  };

  persist(ctx, {});

  const pumping = pumpHarnessEvents(ctx);

  // Explains, and corrects the relay for, whatever a previous process died
  // holding.
  await inFlight.resumeFrom(resumed?.inFlight);

  reportTasksInterruptedByRestart(ctx, resumed?.runningTasks);

  const flushTimer = setInterval(() => {
    void flushEvents(ctx);
  }, FLUSH_INTERVAL_MS);
  // The interval lives here rather than inside the ledger, so the ledger stays
  // drivable from a test without fake timers.
  const inFlightReconcileTimer = setInterval(() => {
    void inFlight.reconcileOnce();
  }, INFLIGHT_RECONCILE_INTERVAL_MS);
  const stopWatchingKills = watchForKills(ctx);
  const stopWatchingSteers = watchForSteers(ctx);

  let shuttingDown = false;
  let resolveDone: () => void = () => undefined;
  const done = new Promise<void>((res) => {
    resolveDone = res;
  });

  /**
   * Stops the loop and flushes. Deliberately does not end the relay session:
   * leaving it alive is what lets the next start resume it without the phone
   * having to pair again. Ending a session is an explicit act, done by
   * `rc-agent stop --end`.
   */
  async function shutdown(): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    ctx.running = false;
    clearInterval(flushTimer);
    clearInterval(inFlightReconcileTimer);
    stopWatchingKills();
    stopWatchingSteers();
    // Closing ends the pump, whose last events still make the final flush.
    await ctx.harnessSession
      .close()
      .catch((e) => console.error("Failed to close the Harness session:", (e as Error).message));
    await pumping;
    if (!ctx.sessionEnded) await flushEvents(ctx).catch(() => undefined);
    resolveDone();
  }

  const onSignal = () => {
    void shutdown().then(() => process.exit(0));
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  void (async () => {
    while (ctx.running) {
      // Work already claimed but not yet run -- a Steer's turn found more
      // than it could accept, or claimed something in the gap the cursor
      // rule opens. Drained in the order it was claimed, before the relay is
      // polled again, so it is never rewound, re-fetched, or dropped.
      while (ctx.handBackBuffer.length > 0 && ctx.running) {
        const command = ctx.handBackBuffer.shift()!;
        await runTurn(ctx, command);
      }
      if (!ctx.running) break;

      // No Command is in flight at this point in the loop -- runTurn is
      // always awaited before control gets back here -- so this is the
      // "idle and not busy" moment Auto-compact's trigger condition needs.
      await maybeSubmitAutoCompact(ctx);

      let commands;
      try {
        commands = await client.pollCommands(inFlight.cursor);
      } catch (e) {
        if (e instanceof SessionEndedError) break;
        console.error("Poll failed, retrying:", (e as Error).message);
        await sleep(POLL_INTERVAL_MS);
        continue;
      }

      for (const command of commands) {
        if (!ctx.running) break;
        // runTurn claims through the ledger on the way in, so the cursor
        // advances *before* the turn runs: a connector that dies mid-turn
        // never re-runs it against a tree it has already half-changed, and the
        // held record is what lets the next start report that it was dropped.
        await runTurn(ctx, command);
      }

      if (ctx.running) await sleep(POLL_INTERVAL_MS);
    }
    await shutdown();
  })();

  return {
    phoneUrl,
    staticUrl,
    controlUrl,
    sessionId: client.sessionId,
    resumed: resumed !== undefined,
    done,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}
