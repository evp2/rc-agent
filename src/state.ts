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
import { join } from "node:path";

import type { HarnessKind } from "./harness/types";
import { isProcessAlive, resolveStateDir } from "./stateDir";

/** Bumped only when a field's meaning changes; unknown versions are discarded. */
const STATE_VERSION = 1;

const STATE_DIR = resolveStateDir();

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
  /** The Harness's own id for the Conversation, resumed across restarts. Dropped when rotating. */
  conversationId?: string;
  /**
   * Which Harness held the Conversation. A Conversation id means nothing to a
   * different Harness, so a state file written by one is never resumed by
   * another.
   */
  harness: HarnessKind;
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
 * Keyed by project directory and Harness rather than by pid, so a restarted
 * connector finds its predecessor's session and two Harnesses sharing a
 * worktree never collide.
 */
export function stateKey(projectDir: string, harness: HarnessKind): string {
  return shortHash(`${projectDir}\0${harness}`);
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 12);
}

export function statePath(projectDir: string, harness: HarnessKind): string {
  return join(STATE_DIR, `${stateKey(projectDir, harness)}.json`);
}

export function logPath(projectDir: string, harness: HarnessKind): string {
  return join(STATE_DIR, `${stateKey(projectDir, harness)}.log`);
}

export function generatedSetupDir(projectDir: string, harness: HarnessKind): string {
  return join(STATE_DIR, "harness-setups", stateKey(projectDir, harness));
}

/** Shared by every config, worktree and Harness on this machine. */
export function repositoryCacheDir(): string {
  return join(STATE_DIR, "repositories");
}

/** Where a connector from before per-Harness state kept a worktree's state. */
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
export function readState(projectDir: string, harness: HarnessKind): ConnectorState | undefined {
  const perHarness = statePath(projectDir, harness);
  const path = existsSync(perHarness) ? perHarness : worktreeOnlyStateFor(projectDir, harness);
  if (!path) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as LegacyConnectorState;
    if (parsed.version !== STATE_VERSION) return undefined;
    if (!parsed.sessionId || !parsed.secret) return undefined;
    // Files from before the Harness seam name the Conversation `sdkSessionId`
    // and record no Harness -- every one of them was written by Claude.
    // Dropping the old key here is what makes the next write use the new one.
    const { sdkSessionId, engine: oldHarness, ...rest } = parsed;
    return {
      ...rest,
      conversationId: rest.conversationId ?? sdkSessionId,
      harness: rest.harness ?? oldHarness ?? "claude",
    };
  } catch {
    return undefined;
  }
}

/** Read in place, never moved, so listing siblings can't pull a file out from under an old-version connector. */
function worktreeOnlyStateFor(projectDir: string, harness: HarnessKind): string | undefined {
  const path = worktreeOnlyStatePath(projectDir);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8")) as LegacyConnectorState;
    return (parsed.harness ?? parsed.engine ?? "claude") === harness ? path : undefined;
  } catch {
    return undefined;
  }
}

/** What an older connector may have left on disk. */
type LegacyConnectorState = Omit<ConnectorState, "harness"> & {
  harness?: HarnessKind;
  engine?: HarnessKind;
  sdkSessionId?: string;
};

/**
 * Whether a restarting connector may try to resume from `previous`. State
 * belonging to a different project directory or Harness is ignored rather than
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
  harness: HarnessKind,
): previous is ConnectorState {
  return !!previous && previous.projectDir === config.projectDir && previous.harness === harness;
}

/**
 * Writes state atomically, so a connector killed mid-write can never leave a
 * half-serialised file that would strand the next start. 0600 because the file
 * holds the session bearer secret.
 */
export function writeState(state: ConnectorState): void {
  ensureStateDir();
  const path = statePath(state.projectDir, state.harness);
  const tmp = `${path}.${process.pid}.tmp`;
  const body = JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2);
  writeFileSync(tmp, `${body}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  const worktreeOnly = worktreeOnlyStateFor(state.projectDir, state.harness);
  if (worktreeOnly) rmSync(worktreeOnly, { force: true });
}

export function clearState(projectDir: string, harness: HarnessKind): void {
  const path = statePath(projectDir, harness);
  if (existsSync(path)) unlinkSync(path);
}

/**
 * The live connector on one Harness for a project directory, if there is one.
 *
 * A pid alone can be reused by an unrelated process after a hard reboot, so
 * callers that act on this (`rc-agent stop`) should treat it as advisory. `rc-agent
 * status` corroborates it against the relay's own view of when it last heard
 * from the connector, which no stale pid can fake.
 */
export function liveConnector(projectDir: string, harness: HarnessKind): ConnectorState | undefined {
  const state = readState(projectDir, harness);
  if (!state) return undefined;
  return isProcessAlive(state.pid) ? state : undefined;
}

export { isProcessAlive, STATE_VERSION, STATE_DIR };
