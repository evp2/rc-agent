import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";

import { harnessKindFor, type ConnectorConfig } from "./config";
import type { StartReport } from "./startReport";
import { ensureStateDir, isProcessAlive, logPath, readState, type ConnectorState } from "./state";

// How long a spawned detached process is given to publish its own session to
// the state file before it's treated as having failed to start. Building the
// Harness setup doesn't count towards it.
const SPAWN_TIMEOUT_MS = 45_000;
const SPAWN_POLL_MS = 250;

/** The connector stopped because its Harness setup couldn't be built; the message is the whole explanation. */
export class BuildFailedError extends Error {}

export interface SpawnOptions {
  timeoutMs?: number;
  onProgress?: (text: string) => void;
}

/**
 * Spawns a detached copy of this process in `run` mode against `config` and
 * waits for it to publish a session to its state file. `rc-agent start`
 * (cli/commands.ts) layers printing and the already-running check on top.
 *
 * The state file is the handoff: the child's stdout goes to a log, so the
 * caller cannot scrape it for the phone URL the way a foreground run prints
 * it. An IPC channel carries only what happens before there is a session.
 */
export async function spawnDetached(
  config: ConnectorConfig,
  configPath: string,
  { timeoutMs = SPAWN_TIMEOUT_MS, onProgress }: SpawnOptions = {},
): Promise<ConnectorState> {
  const entry = process.argv[1];
  if (!entry || entry.endsWith(".ts")) {
    throw new Error(
      "Needs the built entrypoint -- run 'npm run build' and start via dist/index.js.",
    );
  }

  const harness = harnessKindFor(config);
  ensureStateDir();
  const log = logPath(config.projectDir, harness);
  const logFd = openSync(log, "a");
  const startedAt = Date.now();

  const child = spawn(process.execPath, [entry, "run", "--config", configPath], {
    detached: true,
    stdio: ["ignore", logFd, logFd, "ipc"],
    cwd: config.projectDir,
    windowsHide: true,
  });
  child.unref();
  closeSync(logFd);

  let deadline = Date.now() + timeoutMs;
  let building = false;
  let failure: string | undefined;
  child.on("message", (message) => {
    const report = message as StartReport;
    if (report.type === "progress") onProgress?.(report.text);
    else if (report.type === "build_failed") failure = report.message;
    else {
      building = report.type === "building";
      deadline = Date.now() + timeoutMs;
    }
  });

  try {
    while (building || Date.now() < deadline) {
      const state = readState(config.projectDir, harness);
      if (state && state.pid === child.pid && Date.parse(state.startedAt) >= startedAt - 1000) {
        return state;
      }
      if (failure !== undefined) throw new BuildFailedError(failure);
      // Still connected means a last report may be on its way.
      if (child.pid && !isProcessAlive(child.pid) && !child.connected) {
        throw new Error(`Connector exited before it had a session. Check the log: ${log}`);
      }
      await sleep(SPAWN_POLL_MS);
    }
  } finally {
    // An open channel would keep this process running.
    if (child.connected) child.disconnect();
  }

  throw new Error(`Connector did not start within ${Math.round(timeoutMs / 1000)}s. Check the log: ${log}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}
