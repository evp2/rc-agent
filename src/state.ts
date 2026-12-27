import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { EngineKind } from "./engine/types";

/** Bumped only when a field's meaning changes; unknown versions are discarded. */
const STATE_VERSION = 1;

const STATE_DIR = join(homedir(), ".claude-remote-control");

/**
 * The connector's durable record for one project directory. It serves two jobs
 * at once: it is what a restarting connector resumes from, and it is what
 * `rc-agent status` reports. Keeping them the same file means status can never
 * disagree with what the connector actually believes.
 */
export interface ConnectorState {
  version: number;
  /** Resolved absolute path -- also what the state file name is derived from. */
  projectDir: string;
  relayBaseUrl: string;
  sessionId: string;
  secret: string;
  phoneUrl: string;
  /** The Netlify share link for this session, if the relay minted one -- view plus Suggest, no secret. */
  staticUrl?: string;
  /**
   * The Netlify Control link for this session -- the short, typeable
   * counterpart to `phoneUrl`, which is only realistically transferable by
   * scanning its QR. Absent against a relay deployment that predates it.
   */
  controlUrl?: string;
  /**
   * Seq of the most recent command *claimed*, written before the turn runs
   * rather than after it succeeds. A command at or below this is never executed
   * again: commands mutate a real checkout, so a turn that died halfway through
   * has already edited some files, and replaying it against that half-changed
   * tree can compound the damage with nobody watching. Losing a command is one
   * tap to recover; silently re-running a destructive one is not.
   */
  commandCursor?: string;
  /**
   * Every Command the connector currently holds but has not finished --
   * whichever one is actually executing (`running`), plus any claimed by a
   * poll (a Steer, or extra work found alongside it) but not yet started
   * (`queued`) via the hand-back buffer. Present in a state file left behind
   * by a crash, which is the only way the connector can tell what was
   * interrupted versus never run at all: a `running` entry was truly cut
   * off mid-turn, while a `queued` one never touched the tree, so reporting
   * both as "interrupted" would say something false about the queued one.
   */
  inFlight?: { seq: string; text: string; status: "running" | "queued" }[];
  /** The Engine's own id for the Conversation, resumed across restarts. Dropped when rotating. */
  conversationId?: string;
  /**
   * Which Engine held the Conversation. A Conversation id means nothing to a
   * different Engine, so a state file written by one is never resumed by
   * another.
   */
  engine: EngineKind;
  /**
   * Background tasks the connector last saw running, kept so a restart can
   * report each as `interrupted` rather than leaving the phone's inline card
   * spinning forever: a Background task is a child of the CLI process, so the
   * process dying really does end it. Added on a non-ambient
   * `background_task_started`, removed on its `background_task_settled`.
   */
  runningTasks?: { task_id: string; tool_use_id?: string; description?: string }[];
  pid: number;
  startedAt: string;
  updatedAt: string;
  /** Last fatal error, retained after exit so `rc-agent status` can explain it. */
  lastError?: string;
  /**
   * When the last real (non-Auto-compact) Command's Turn finished. Auto-compact's
   * idle clock is measured from here, not from process start, so a session with
   * no activity yet never fires one.
   *
   * Deliberately *not* carried across a restart, unlike the cursor and the
   * Conversation id: a fresh process has to see the human do something before it
   * will submit anything on their behalf. Resuming the countdown instead would
   * let a connector started after a long gap fire a `/compact` into a session
   * nobody has touched yet.
   */
  lastRealTurnCompletedAt?: string;
  /**
   * When Auto-compact last actually submitted, set only once the relay confirms
   * it (never speculatively, so a failed submission retries on the next poll
   * tick rather than being silently treated as done). Compared against
   * `lastRealTurnCompletedAt` to decide whether Auto-compact has already fired
   * for the current idle stretch -- no separate suppression flag needed.
   *
   * Dropped on restart along with `lastRealTurnCompletedAt`, which costs
   * nothing: without an idle clock to compare against, a suppression marker
   * has nothing left to suppress.
   */
  lastAutoCompactAt?: string;
}

/**
 * Keyed by project directory and Engine rather than by pid, so a restarted
 * connector finds its predecessor's session and two Engines sharing a
 * worktree never collide.
 */
export function stateKey(projectDir: string, engine: EngineKind): string {
  return shortHash(`${projectDir}\0${engine}`);
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export function statePath(projectDir: string, engine: EngineKind): string {
  return join(STATE_DIR, `${stateKey(projectDir, engine)}.json`);
}

export function logPath(projectDir: string, engine: EngineKind): string {
  return join(STATE_DIR, `${stateKey(projectDir, engine)}.log`);
}

/** Where a connector from before per-Engine state kept a worktree's state. */
function worktreeOnlyStatePath(projectDir: string): string {
  return join(STATE_DIR, `${shortHash(projectDir)}.json`);
}

export function ensureStateDir(): void {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
}

/**
 * Reads the state for a project directory, or undefined if there is none, it is
 * unreadable, or it was written by an incompatible version. A corrupt state file
 * is never fatal: the connector treats it as "no previous session" and rotates,
 * which costs a re-pair but always starts.
 */
export function readState(projectDir: string, engine: EngineKind): ConnectorState | undefined {
  const perEngine = statePath(projectDir, engine);
  const path = existsSync(perEngine) ? perEngine : worktreeOnlyStateFor(projectDir, engine);
  if (!path) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as LegacyConnectorState;
    if (parsed.version !== STATE_VERSION) return undefined;
    if (!parsed.sessionId || !parsed.secret) return undefined;
    // Files from before the Engine seam name the Conversation `sdkSessionId`
    // and record no Engine -- every one of them was written by Claude.
    // Dropping the old key here is what makes the next write use the new one.
    const { sdkSessionId, ...rest } = parsed;
    return {
      ...rest,
      conversationId: rest.conversationId ?? sdkSessionId,
      engine: rest.engine ?? "claude",
    };
  } catch {
    return undefined;
  }
}

/** Read in place, never moved, so listing siblings can't pull a file out from under an old-version connector. */
function worktreeOnlyStateFor(projectDir: string, engine: EngineKind): string | undefined {
  const path = worktreeOnlyStatePath(projectDir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as LegacyConnectorState;
    return (parsed.engine ?? "claude") === engine ? path : undefined;
  } catch {
    return undefined;
  }
}

/** What an older connector may have left on disk. */
type LegacyConnectorState = Omit<ConnectorState, "engine"> & {
  engine?: EngineKind;
  sdkSessionId?: string;
};

/**
 * Whether a restarting connector may try to resume from `previous`. State
 * belonging to a different project directory or Engine is ignored rather than
 * trusted -- a config edit should not silently reattach the connector to a
 * session, or a Conversation, created under the old settings.
 *
 * A different relay address is not grounds to ignore it: the resume is tried
 * at the current address, and whether the session survives is the relay's
 * call, not the address's. A relay that moved still holds it; a genuinely
 * different relay answers that it is unknown, and the connector rotates.
 */
export function isReusableState(
  previous: ConnectorState | undefined,
  config: { projectDir: string },
  engine: EngineKind,
): previous is ConnectorState {
  return !!previous && previous.projectDir === config.projectDir && previous.engine === engine;
}

/**
 * Writes state atomically, so a connector killed mid-write can never leave a
 * half-serialised file that would strand the next start. 0600 because the file
 * holds the session bearer secret.
 */
export function writeState(state: ConnectorState): void {
  ensureStateDir();
  const path = statePath(state.projectDir, state.engine);
  const tmp = `${path}.${process.pid}.tmp`;
  const body = JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2);
  writeFileSync(tmp, `${body}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  const worktreeOnly = worktreeOnlyStateFor(state.projectDir, state.engine);
  if (worktreeOnly) rmSync(worktreeOnly, { force: true });
}

export function clearState(projectDir: string, engine: EngineKind): void {
  const path = statePath(projectDir, engine);
  if (existsSync(path)) unlinkSync(path);
}

/**
 * Whether a process with this pid exists. Signal 0 performs the permission and
 * existence checks without delivering anything; EPERM means it exists but is
 * owned by someone else, which still counts as alive.
 */
export function isProcessAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The live connector on one Engine for a project directory, if there is one.
 *
 * A pid alone can be reused by an unrelated process after a hard reboot, so
 * callers that act on this (`rc-agent stop`) should treat it as advisory. `rc-agent
 * status` corroborates it against the relay's own view of when it last heard
 * from the connector, which no stale pid can fake.
 */
export function liveConnector(projectDir: string, engine: EngineKind): ConnectorState | undefined {
  const state = readState(projectDir, engine);
  if (!state) return undefined;
  return isProcessAlive(state.pid) ? state : undefined;
}

export { STATE_VERSION, STATE_DIR };
