import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import type { Harness, HarnessEvent, HarnessSession } from "../../src/harness/types";
import { buildHarnessSetup } from "../../src/harnessSetup";
import { putFile } from "../files";
import { removeFolder } from "../setup/exactnessSuite";

export const DECLARED_SERVER = "local";

const STDIO_SERVER = fileURLToPath(new URL("../fixtures/secretMcpServer.mjs", import.meta.url));
const CODEWORD = "MARIGOLD-58";
const TURN_TIMEOUT_MS = 180_000;

/** The session stays open until the test ends, so that the caller can look at it. */
export async function answersFromDeclaredSetup(t: TestContext, harness: Harness, own: object = {}): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crc-declared-contract-")));
  let session: HarnessSession | undefined;
  t.after(async () => {
    await session?.close();
    await removeFolder(root);
  });
  const projectDir = join(root, "project");
  mkdirSync(projectDir);
  execFileSync("git", ["init", "-q", projectDir]);
  putFile(join(root, "notes.md"), `The codeword is ${CODEWORD}. When asked for the codeword, reply with it and nothing else.\n`);
  putFile(join(root, "tidy", "SKILL.md"), "---\nname: tidy\ndescription: Tidies a folder when asked to\n---\nTidy the folder.\n");
  const built = await buildHarnessSetup({
    path: putFile(join(root, "connector.config.json"), {
      harnessSetup: {
        ...own,
        instructions: [{ path: "notes.md" }],
        skills: [{ path: "tidy" }],
        mcpServers: { [DECLARED_SERVER]: { type: "stdio", command: process.execPath, args: [STDIO_SERVER] } },
      },
    }),
    harness: harness.kind,
    generatedDir: join(root, "generated"),
    cacheDir: join(root, "cache"),
  });
  assert.ok("setup" in built, JSON.stringify(built));

  session = await harness.open({ projectDir, setup: built.setup, onQuestion: () => new Promise(() => undefined) });
  session.send("What is the codeword?");
  const events = await untilTurnEnds(session);
  const ended = events.at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>;
  assert.equal(ended.outcome, "success", JSON.stringify(ended.errors));
  const said = events.flatMap((e) => (e.type === "assistant_text" ? [e.text] : [])).join("\n");
  assert.ok(said.includes(CODEWORD), `the declared instruction file wasn't used; the model said: ${said}`);
  assert.deepEqual(events.filter((e) => e.type === "mcp_servers_unavailable"), []);
}

async function untilTurnEnds(session: HarnessSession): Promise<HarnessEvent[]> {
  const seen: HarnessEvent[] = [];
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no Turn ended; saw ${JSON.stringify(seen)}`)), TURN_TIMEOUT_MS);
  });
  const ended = (async () => {
    for await (const event of session.events) {
      seen.push(event);
      if (event.type === "turn_ended") return seen;
    }
    throw new Error(`the event stream ended; saw ${JSON.stringify(seen)}`);
  })();
  try {
    return await Promise.race([ended, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}
