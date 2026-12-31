import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const NAME = ".rc-agent";
const OLD_NAME = ".claude-remote-control";

export function resolveStateDir(home = homedir()): string {
  const current = join(home, NAME);
  const old = join(home, OLD_NAME);
  return !existsSync(current) && existsSync(old) ? old : current;
}

/** Returns the pid of a connector still running from the old folder, which is then left where it is. */
export function adoptOldStateDir(home = homedir()): number | undefined {
  const old = resolveStateDir(home);
  if (old !== join(home, OLD_NAME)) return undefined;
  const running = readdirSync(old).map((file) => livePid(join(old, file))).find((pid) => pid !== undefined);
  if (running === undefined) renameSync(old, join(home, NAME));
  return running;
}

function livePid(path: string): number | undefined {
  if (!path.endsWith(".json")) return undefined;
  try {
    const { pid } = JSON.parse(readFileSync(path, "utf-8")) as { pid?: number };
    return pid && isProcessAlive(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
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
