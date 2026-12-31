import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

const FETCH_TIMEOUT_MS = 5 * 60_000;

const EXIT_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;

/** Set by git for its own hooks, and would point the fetch at another repository. */
const REPOSITORY_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
];

export interface CacheOptions {
  cacheDir: string;
  env?: NodeJS.ProcessEnv;
  /** For the whole of one fetch, not for each git command in it. */
  timeoutMs?: number;
  /** Called only when the repository isn't cached, with a URL that is safe to show. */
  onFetch?: (repository: string, sha: string) => void;
}

/** A fetch that failed, with a reason that is safe to show. */
export class FetchError extends Error {}

export function repositoryName(url: string): string {
  return /([^/:]+?)(?:\.git)?\/*$/.exec(url)?.[1] ?? "repository";
}

/** Git accepts a credential inside a URL, and repeats the URL in its errors. */
export function withoutCredentials(text: string): string {
  return text.replace(/(\w:\/\/)[^\s/@]+@/g, "$1");
}

/** Returns the folder holding the files of commit `sha`, fetching it only if this machine doesn't have it. */
export async function fetchRepository(url: string, sha: string, options: CacheOptions): Promise<string> {
  const { cacheDir, env = process.env, timeoutMs = FETCH_TIMEOUT_MS } = options;
  const hash = createHash("sha256").update(url).digest("hex").slice(0, 12);
  const entry = join(cacheDir, `${repositoryName(url).replace(/[^\w.-]/g, "_")}-${hash}`, sha);
  if (existsSync(entry)) return entry;
  options.onFetch?.(withoutCredentials(url), sha);

  mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
  const partial = mkdtempSync(join(dirname(entry), ".partial-"));
  const deadline = Date.now() + timeoutMs;
  const git = (...args: string[]) => runGit(args, partial, env, deadline, timeoutMs);
  try {
    await git("init", "--quiet");
    await git("remote", "add", "--", "origin", url);
    await fetchCommit(git, url, sha);
    await git("checkout", "--quiet", "--detach", sha);
    rmSync(join(partial, ".git"), { recursive: true, force: true });
    publish(partial, entry);
    return entry;
  } finally {
    rmSync(partial, { recursive: true, force: true, maxRetries: 3 });
  }
}

type Git = (...args: string[]) => Promise<string>;

async function fetchCommit(git: Git, url: string, sha: string): Promise<void> {
  const missing = new FetchError(`no commit ${sha} in ${withoutCredentials(url)}`);
  try {
    await git("fetch", "--quiet", "--no-tags", "--depth", "1", "origin", sha);
  } catch (e) {
    if (!(e instanceof FetchError)) throw e;
    if (/not our ref/.test(e.message)) throw missing;
    // Older and plain HTTP servers won't serve a commit by its SHA.
    if (!/unadvertised object|does not support shallow/.test(e.message)) throw e;
    await git("fetch", "--quiet", "--tags", "origin", "+refs/heads/*:refs/remotes/origin/*");
  }
  const type = await git("cat-file", "-t", sha).catch(() => undefined);
  if (type !== "commit") throw missing;
}

/** Another connector may have published the same entry first, and either copy is good. */
function publish(partial: string, entry: string): void {
  try {
    renameSync(partial, entry);
  } catch (e) {
    if (!existsSync(entry)) throw e;
  }
}

function runGit(args: string[], cwd: string, env: NodeJS.ProcessEnv, deadline: number, timeoutMs: number): Promise<string> {
  const gitEnv: NodeJS.ProcessEnv = {
    ...env,
    LC_ALL: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    SSH_ASKPASS_REQUIRE: "never",
    GCM_INTERACTIVE: "never",
  };
  for (const name of REPOSITORY_VARIABLES) delete gitEnv[name];

  return new Promise((resolve, reject) => {
    // Detached leaves ssh no terminal to prompt on, and lets the helpers git starts be killed with it.
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0", ...args], {
      cwd,
      env: gitEnv,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));

    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, Math.max(0, deadline - Date.now()));
    const onSignal = (signal: NodeJS.Signals) => {
      kill();
      stopListening();
      // A listener suppresses Node's default exit, so a signal nothing else handles is re-raised.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    const stopListening = () => {
      for (const signal of EXIT_SIGNALS) process.removeListener(signal, onSignal);
    };
    for (const signal of EXIT_SIGNALS) process.on(signal, onSignal);
    const settle = () => {
      clearTimeout(timer);
      stopListening();
    };

    child.on("error", (e: NodeJS.ErrnoException) => {
      settle();
      reject(new FetchError(e.code === "ENOENT" ? "git was not found on this machine" : `git could not run: ${e.message}`));
    });
    child.on("close", (code, signal) => {
      settle();
      if (timedOut) return reject(new FetchError(`git was stopped after ${timeoutMs / 1000}s without finishing`));
      if (code === 0) return resolve(stdout.trim());
      const said = withoutCredentials(stderr).trim().split(/\s*\n\s*/).join("; ");
      reject(new FetchError(`git ${args[0]} failed: ${said || (signal ?? `exit status ${code}`)}`));
    });
  });
}
