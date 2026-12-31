import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// The state directory lives under the home directory, fixed when the module
// loads -- so point HOME at a scratch directory first, then load it.
process.env.HOME = mkdtempSync(`${tmpdir()}/crc-state-home-`);
const { ensureStateDir, isReusableState, liveConnector, readState, statePath, writeState } = await import("../src/state.ts");

const projectDir = "/home/dev/repo";

function writeRaw(body: Record<string, unknown>, harness: "claude" | "copilot" = "claude"): void {
  ensureStateDir();
  writeFileSync(statePath(projectDir, harness), JSON.stringify(body));
}

/** Where a connector from before per-Harness state kept a worktree's state: named after the worktree alone. */
function worktreeOnlyStatePath(dir: string): string {
  const key = createHash("sha256").update(dir).digest("hex").slice(0, 12);
  return join(process.env.HOME!, ".rc-agent", `${key}.json`);
}

const base = {
  version: 1,
  projectDir,
  relayBaseUrl: "http://relay.test",
  sessionId: "sess",
  secret: "sec",
  phoneUrl: "http://relay.test/?s=sess",
  pid: 1,
  startedAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-01T00:00:00.000Z",
};

test("a state file with only the old SDK-session key resumes its Conversation, and the next write uses the new key", () => {
  writeRaw({ ...base, sdkSessionId: "conv-old" });

  const state = readState(projectDir, "claude");
  assert.equal(state?.conversationId, "conv-old");

  writeState(state!);
  const onDisk = JSON.parse(readFileSync(statePath(projectDir, "claude"), "utf-8"));
  assert.equal(onDisk.conversationId, "conv-old");
  assert.equal("sdkSessionId" in onDisk, false);
});

test("a state file with the new key keeps it over a stale old one", () => {
  writeRaw({ ...base, conversationId: "conv-new", sdkSessionId: "conv-old", harness: "claude" });

  assert.equal(readState(projectDir, "claude")?.conversationId, "conv-new");
});

test("a state file written before the Harness kind was recorded was written by Claude", () => {
  writeRaw({ ...base });

  assert.equal(readState(projectDir, "claude")?.harness, "claude");
});

test("a state file naming its Harness `engine` resumes its Conversation, and the next write says `harness`", () => {
  writeRaw({ ...base, conversationId: "conv-kept", engine: "copilot" }, "copilot");

  const state = readState(projectDir, "copilot");
  assert.equal(state?.conversationId, "conv-kept");
  assert.equal(state?.harness, "copilot");
  assert.equal(isReusableState(state, { projectDir }, "copilot"), true);

  writeState(state!);
  const onDisk = JSON.parse(readFileSync(statePath(projectDir, "copilot"), "utf-8"));
  assert.equal(onDisk.harness, "copilot");
  assert.equal("engine" in onDisk, false);
});

test("the Harness kind a state file records survives a round trip", () => {
  writeRaw({ ...base, harness: "copilot" }, "copilot");

  assert.equal(readState(projectDir, "copilot")?.harness, "copilot");
});

const config = { projectDir };
const previous = { ...base, harness: "claude" as const };

test("a state file for the same project directory and Harness is reused", () => {
  assert.equal(isReusableState(previous, config, "claude"), true);
});

test("a state file whose Harness kind differs from the config's is not reused", () => {
  assert.equal(isReusableState(previous, config, "copilot"), false);
});

test("a state file for a different project directory is not reused", () => {
  assert.equal(isReusableState(previous, { ...config, projectDir: "/elsewhere" }, "claude"), false);
});

test("no state file is not reused", () => {
  assert.equal(isReusableState(undefined, config, "claude"), false);
});

test("a Claude and a Copilot session in the same worktree each keep their own state", () => {
  const dir = "/home/dev/shared";
  writeState({ ...base, projectDir: dir, sessionId: "claude-sess", harness: "claude" });
  writeState({ ...base, projectDir: dir, sessionId: "copilot-sess", harness: "copilot" });

  assert.equal(readState(dir, "claude")?.sessionId, "claude-sess");
  assert.equal(readState(dir, "copilot")?.sessionId, "copilot-sess");
});

test("a live connector on one Harness is not live for the other Harness in the same worktree", () => {
  const dir = "/home/dev/live";
  writeState({ ...base, projectDir: dir, harness: "claude", pid: process.pid });

  assert.equal(liveConnector(dir, "claude")?.pid, process.pid);
  assert.equal(liveConnector(dir, "copilot"), undefined);
});

test("state named after the worktree alone is carried over to its own Harness", () => {
  const dir = "/home/dev/upgraded";
  ensureStateDir();
  writeFileSync(worktreeOnlyStatePath(dir), JSON.stringify({ ...base, projectDir: dir, sessionId: "kept", engine: "copilot" }));

  const state = readState(dir, "copilot");
  assert.equal(state?.sessionId, "kept");

  writeState(state!);
  assert.equal(existsSync(worktreeOnlyStatePath(dir)), false);
  assert.equal(readState(dir, "copilot")?.sessionId, "kept");
});

test("state named after the worktree alone is left in place for a different Harness", () => {
  const dir = "/home/dev/other-harness";
  ensureStateDir();
  writeFileSync(worktreeOnlyStatePath(dir), JSON.stringify({ ...base, projectDir: dir, sessionId: "claude-only" }));

  assert.equal(readState(dir, "copilot"), undefined);
  assert.equal(existsSync(worktreeOnlyStatePath(dir)), true);
  assert.equal(readState(dir, "claude")?.sessionId, "claude-only");
});
