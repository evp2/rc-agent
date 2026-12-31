import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { adoptOldStateDir, resolveStateDir } from "../src/stateDir.ts";

function home(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "rc-state-dir-"));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

test("a new machine keeps its state in ~/.rc-agent", () => {
  const dir = home();

  assert.equal(adoptOldStateDir(dir), undefined);
  assert.equal(resolveStateDir(dir), join(dir, ".rc-agent"));
});

test("the old state folder is moved to ~/.rc-agent with everything in it", () => {
  const dir = home({ ".claude-remote-control/memories/projects/a/note.md": "kept" });

  assert.equal(adoptOldStateDir(dir), undefined);

  assert.equal(resolveStateDir(dir), join(dir, ".rc-agent"));
  assert.equal(readFileSync(join(dir, ".rc-agent/memories/projects/a/note.md"), "utf-8"), "kept");
  assert.equal(existsSync(join(dir, ".claude-remote-control")), false);
});

test("the old folder stays in use while a connector is running from it", () => {
  const dir = home({ ".claude-remote-control/abc.json": JSON.stringify({ pid: process.pid }) });

  assert.equal(adoptOldStateDir(dir), process.pid);

  assert.equal(resolveStateDir(dir), join(dir, ".claude-remote-control"));
});

test("an existing ~/.rc-agent is never overwritten by the old folder", () => {
  const dir = home({ ".rc-agent/host.json": "new", ".claude-remote-control/host.json": "old" });

  adoptOldStateDir(dir);

  assert.equal(readFileSync(join(dir, ".rc-agent/host.json"), "utf-8"), "new");
  assert.equal(resolveStateDir(dir), join(dir, ".rc-agent"));
});
