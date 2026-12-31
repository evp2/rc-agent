/**
 * Contract test for the Copilot adapter: drives {@link CopilotHarness} against
 * the installed `copilot` CLI through whichever pinned SDK speaks its protocol.
 * Everything else under test/ replays recorded session events through a fake
 * runtime; this is the inverse, so a CLI or SDK bump that breaks the
 * adapter's assumptions fails here rather than on a developer's phone.
 *
 * Spends Copilot quota. Not part of `npm test`, which stays offline.
 * Run with `npm run test:contract`. Skipped when the CLI isn't installed or
 * signed in, unless `CONTRACT_REQUIRED` is set, which makes that a failure.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { CopilotClient, type CopilotSession, RuntimeConnection, type SessionConfig } from "@github/copilot-sdk";
import * as V2 from "@microsoft/copilot-sdk";

import { CopilotHarness } from "../../src/harness/copilot/adapter";
import { chooseRuntime, onEitherSdk, resolveCliPath, startCopilotRuntime, startV1, startV2 } from "../../src/harness/copilot/runtime";
import type { HarnessAnswer, HarnessEvent, HarnessQuestion, HarnessSession } from "../../src/harness/types";
import type { CopilotProviderConfig } from "../../src/provider";
import { answersFromDeclaredSetup, DECLARED_SERVER } from "./declaredSetup";

const PROVIDER: CopilotProviderConfig = { type: "copilot", model: "auto" };

/**
 * What the installed CLI sees: `copilot login`, or the token meant for these tests. That goes in as
 * `GH_TOKEN`, because `COPILOT_GITHUB_TOKEN` would have the connector run the bundled runtime instead.
 */
const CLI_ENV = { ...process.env, COPILOT_GITHUB_TOKEN: undefined, GH_TOKEN: process.env.COPILOT_CONTRACT_TOKEN || undefined, GITHUB_TOKEN: undefined };

function loginHarness(): CopilotHarness {
  return new CopilotHarness({ startRuntime: () => startCopilotRuntime(PROVIDER, CLI_ENV), model: PROVIDER.model, projectDir: process.cwd(), env: process.env });
}

let signedInCheck: Promise<boolean> | undefined;

/** Checked once, on a runtime of its own that is stopped straight after. */
function signedIn(): Promise<boolean> {
  signedInCheck ??= (async () => {
    try {
      const runtime = await startCopilotRuntime(PROVIDER, CLI_ENV);
      try {
        return (await runtime.authStatus()).isAuthenticated;
      } finally {
        await runtime.stop();
      }
    } catch {
      return false;
    }
  })();
  return signedInCheck;
}

function skip(t: TestContext, reason: string): void {
  if (process.env.CONTRACT_REQUIRED) assert.fail(reason);
  t.skip(reason);
}

const SKIP = "no signed-in `copilot` CLI -- run `copilot login` to exercise the Copilot contract";

function openOn(harness: CopilotHarness, projectDir: string, resume?: string): Promise<HarnessSession> {
  return harness.open({
    projectDir,
    resume,
    onQuestion: () => new Promise<HarnessAnswer>(() => undefined),
  });
}

const TIMED_OUT = Symbol("timed out");

async function collect(
  iterator: AsyncIterator<HarnessEvent>,
  predicate: (e: HarnessEvent) => boolean,
  timeoutMs = 120_000,
): Promise<HarnessEvent[]> {
  const collected: HarnessEvent[] = [];
  for (;;) {
    const raced = await Promise.race([
      iterator.next(),
      new Promise<typeof TIMED_OUT>((resolve) => setTimeout(() => resolve(TIMED_OUT), timeoutMs)),
    ]);
    if (raced === TIMED_OUT) throw new Error(`timed out; collected so far: ${JSON.stringify(collected)}`);
    if (raced.done) throw new Error(`event stream ended; collected: ${JSON.stringify(collected)}`);
    collected.push(raced.value);
    if (predicate(raced.value)) return collected;
  }
}

function workDir(): string {
  return mkdtempSync(join(tmpdir(), "crc-copilot-contract-"));
}

test("CopilotHarness: with only `copilot login`, the installed CLI reaches an authenticated session and runs a Turn with token Usage and no dollars", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const session = await openOn(loginHarness(), workDir());
  const it = session.events[Symbol.asyncIterator]();
  session.send("Reply with the single word OK and nothing else.");
  const events = await collect(it, (e) => e.type === "turn_ended");
  await session.close();

  assert.ok(events.some((e) => e.type === "conversation"), "no conversation Event");
  assert.ok(events.some((e) => e.type === "announce"), "no announce Event");
  assert.deepEqual(
    events.filter((e) => e.type === "turn_started"),
    [{ type: "turn_started", cause: "command" }],
  );
  assert.ok(events.some((e) => e.type === "assistant_text"), "no assistant text");
  const ended = events.find((e) => e.type === "turn_ended") as Extract<HarnessEvent, { type: "turn_ended" }>;
  assert.equal(ended.outcome, "success");
  assert.ok(ended.usage && ended.usage.outputTokens > 0, "a Copilot Turn carries token counts");
  assert.equal(ended.usage!.costUsd, undefined, "Copilot reports no dollars");
});

test("CopilotHarness: with COPILOT_GITHUB_TOKEN, the bundled runtime authenticates on the token", async (t) => {
  const token = process.env.COPILOT_GITHUB_TOKEN;
  if (!token) return skip(t, "COPILOT_GITHUB_TOKEN is not set");
  assert.equal(chooseRuntime(PROVIDER).kind, "bundled");
  const harness = new CopilotHarness({ startRuntime: () => startCopilotRuntime(PROVIDER), model: PROVIDER.model, projectDir: process.cwd(), env: process.env });
  await harness.verify();
  const session = await openOn(harness, workDir());
  await session.close();
});

test("CopilotHarness: Stop ends the Turn promptly and cancels a detached shell started in it", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const dir = workDir();
  const marker = join(dir, "detached-finished.txt");
  const session = await openOn(loginHarness(), dir);
  const it = session.events[Symbol.asyncIterator]();
  session.send(
    `Use the bash tool with mode "async" and detach true to start \`sleep 20 && echo finished > ${marker}\` ` +
      `as a detached shell, and do not wait for it. Then, with mode "sync", run \`sleep 60\` and wait for it. ` +
      `Then reply with just DONE.`,
  );
  const running = await collect(it, (e) => e.type === "tool_use" && JSON.stringify(e.input).includes("sleep 60"));
  assert.ok(
    running.some((e) => e.type === "tool_use" && (e.input as { detach?: boolean }).detach === true),
    "the model started the command as a Copilot detached shell, which is what this test is about",
  );
  const stoppedAt = Date.now();
  session.stop();
  const events = await collect(it, (e) => e.type === "turn_ended", 30_000);
  const ended = events.find((e) => e.type === "turn_ended") as Extract<HarnessEvent, { type: "turn_ended" }>;
  assert.equal(ended.outcome, "stopped");
  assert.ok(Date.now() - stoppedAt < 10_000, "Stop ended the Turn promptly");

  // Past the detached shell's own finish time: had it survived the Stop, it
  // would have written the marker by now. Copilot reports the killed shell as
  // completed meanwhile, which would wake the agent into the stopped work.
  const afterStop: HarnessEvent[] = [];
  const reading = (async () => {
    for (;;) {
      const next = await it.next();
      if (next.done) return;
      afterStop.push(next.value);
    }
  })();
  await new Promise((r) => setTimeout(r, 25_000));
  await session.close();
  await reading;
  assert.equal(existsSync(marker), false, "the detached shell did not survive the Stop");
  assert.deepEqual(
    afterStop.filter((e) => e.type === "turn_started"),
    [],
    "the killed shell's completion did not wake the agent back up",
  );
  rmSync(dir, { recursive: true, force: true });
});

test("CopilotHarness: a Conversation resumes across a runtime restart and remembers earlier Turns", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const dir = workDir();
  const first = await openOn(loginHarness(), dir);
  const firstEvents = first.events[Symbol.asyncIterator]();
  first.send("Remember this codeword for later: CONTRACT-OTTER-17. Reply with just OK.");
  const opened = await collect(firstEvents, (e) => e.type === "turn_ended");
  await first.close();
  const conversationId = (opened.find((e) => e.type === "conversation") as Extract<HarnessEvent, { type: "conversation" }>).id;

  const second = await openOn(loginHarness(), dir, conversationId);
  const it = second.events[Symbol.asyncIterator]();
  second.send("What codeword did I ask you to remember? Reply with just the codeword.");
  const events = await collect(it, (e) => e.type === "turn_ended");
  await second.close();

  assert.deepEqual(events.find((e) => e.type === "conversation"), {
    type: "conversation",
    id: conversationId,
    resumed: true,
  });
  const said = events
    .filter((e) => e.type === "assistant_text")
    .map((e) => (e as { text: string }).text)
    .join(" ");
  assert.match(said, /CONTRACT-OTTER-17/);
});

test("CopilotHarness: /clear empties the Conversation, which keeps its id and forgets earlier Turns", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const dir = workDir();
  const session = await openOn(loginHarness(), dir);
  // A failed assertion would otherwise leave the runtime, and the test, running.
  t.after(() => session.close());
  const it = session.events[Symbol.asyncIterator]();
  session.send("Remember this codeword for later: CONTRACT-HERON-42. Reply with just OK.");
  const opened = await collect(it, (e) => e.type === "turn_ended");
  const conversation = opened.find((e) => e.type === "conversation");

  session.send("/clear");
  const cleared = await collect(it, (e) => e.type === "turn_ended");
  assert.deepEqual(
    cleared.filter((e) => e.type === "status"),
    [{ type: "status", text: "conversation cleared" }],
  );
  assert.equal((cleared.at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>).outcome, "success");

  session.send("What codeword did I ask you to remember? Reply with just the codeword, or NONE if I gave you none.");
  const asked = await collect(it, (e) => e.type === "turn_ended");
  const said = asked
    .filter((e) => e.type === "assistant_text")
    .map((e) => (e as { text: string }).text)
    .join(" ");
  assert.doesNotMatch(said, /HERON/);
  assert.ok(![...cleared, ...asked].some((e) => e.type === "conversation"), `still ${JSON.stringify(conversation)}`);
  rmSync(dir, { recursive: true, force: true });
});

test("CopilotHarness: a Conversation Copilot doesn't have opens fresh and is reported as lost", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const session = await openOn(loginHarness(), workDir(), "00000000-0000-0000-0000-000000000000");
  const [conversation] = await collect(session.events[Symbol.asyncIterator](), (e) => e.type === "conversation");
  await session.close();
  assert.equal((conversation as Extract<HarnessEvent, { type: "conversation" }>).resumed, false);
  assert.equal((conversation as Extract<HarnessEvent, { type: "conversation" }>).lostPrevious, true);
});

function turnsEnded(count: number): (e: HarnessEvent) => boolean {
  let ended = 0;
  return (e) => e.type === "turn_ended" && ++ended === count;
}

test("CopilotHarness: a Steer lets the running tool call finish, cuts the Turn there, and runs next", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const session = await openOn(loginHarness(), workDir());
  const it = session.events[Symbol.asyncIterator]();
  const steps = [1, 2, 3, 4, 5].map((i) => `\`sleep 4 && echo step${i}\``).join(", then ");
  session.send(
    `Run these shell commands one at a time, each as its own separate tool call, waiting for each to finish ` +
      `before starting the next: ${steps}. After all five, reply with just DONE.`,
  );
  const before = await collect(it, (e) => e.type === "tool_use" && JSON.stringify(e.input).includes("step2"));
  const step2 = before.at(-1) as Extract<HarnessEvent, { type: "tool_use" }>;
  session.steer("Stop the remaining steps. Reply with just the word PINEAPPLE.");
  const events = await collect(it, turnsEnded(2));
  await session.close();

  const boundaries = events.filter((e) => e.type === "turn_ended" || e.type === "turn_started");
  assert.deepEqual(
    boundaries.map((e) => (e.type === "turn_started" ? `started:${e.cause}` : `ended:${(e as { outcome: string }).outcome}`)),
    ["ended:success", "started:steer", "ended:success"],
  );
  const firstEnd = events.findIndex((e) => e.type === "turn_ended");
  assert.equal(events[firstEnd + 1].type, "turn_started", "the Steer's Turn follows the cut one directly");
  assert.ok(
    events.some((e) => e.type === "tool_result" && e.toolUseId === step2.toolUseId && !e.isError && /step2/.test(e.text ?? "")),
    "the tool call running when the Steer landed finished",
  );
  assert.ok(
    !events.some((e) => e.type === "tool_use" && /step[345]/.test(JSON.stringify(e.input))),
    "nothing after that tool call ran",
  );
  const said = events.filter((e) => e.type === "assistant_text").map((e) => (e as { text: string }).text).join(" ");
  assert.match(said, /PINEAPPLE/);
});

const ASK = "Use the ask_user tool to ask me whether I prefer red or blue, offering exactly those two choices. After I answer, reply with just my answer in uppercase.";

test("CopilotHarness: a question reaches onQuestion as a one-question Question, and its answer resolves the Turn", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const asked: HarnessQuestion[] = [];
  const session = await loginHarness().open({
    projectDir: workDir(),
    onQuestion: async (question) => {
      asked.push(question);
      // Held a while, as a human on a phone would; the prototype held one
      // for ten minutes with no timeout.
      await new Promise((r) => setTimeout(r, 15_000));
      return { answers: { [question.questions[0].question]: question.questions[0].options.at(-1)!.label } };
    },
  });
  const it = session.events[Symbol.asyncIterator]();
  session.send(ASK);
  const events = await collect(it, (e) => e.type === "turn_ended");
  await session.close();

  assert.equal(asked.length, 1);
  assert.equal(asked[0].questions.length, 1);
  assert.equal(asked[0].questions[0].options.length, 2);
  assert.match(asked[0].toolUseId, /^call_/, "keyed by the question tool's call");
  assert.ok(!events.some((e) => e.type === "tool_use" && e.name === "ask_user"), "the question tool isn't shown as a tool call");
  assert.equal((events.at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>).outcome, "success");
  const said = events.filter((e) => e.type === "assistant_text").map((e) => (e as { text: string }).text).join(" ");
  assert.match(said, new RegExp(asked[0].questions[0].options.at(-1)!.label, "i"));
});

test("CopilotHarness: Stop with a question pending ends the Turn, and the session carries on with nothing stale", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  let withdrawn: AbortSignal | undefined;
  const session = await loginHarness().open({
    projectDir: workDir(),
    onQuestion: (_q, signal) => {
      withdrawn = signal;
      return new Promise<HarnessAnswer>((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("stopped"))));
    },
  });
  const it = session.events[Symbol.asyncIterator]();
  session.send(ASK);
  const deadline = Date.now() + 120_000;
  while (!withdrawn && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  assert.ok(withdrawn, "the question was asked");
  const stoppedAt = Date.now();
  session.stop();
  const stopped = await collect(it, (e) => e.type === "turn_ended", 30_000);
  assert.equal((stopped.at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>).outcome, "stopped");
  assert.ok(Date.now() - stoppedAt < 10_000, "Stop ended the Turn promptly");
  assert.equal(withdrawn!.aborted, true);

  session.send("Reply with just OK.");
  const next = await collect(it, (e) => e.type === "turn_ended");
  await session.close();
  assert.deepEqual(
    next.filter((e) => e.type === "turn_started"),
    [{ type: "turn_started", cause: "command" }],
  );
  assert.equal((next.at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>).outcome, "success");
});

test("CopilotHarness: the menu lists the project's Skills and Local commands, and /compact runs as an ordinary Turn", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const dir = workDir();
  mkdirSync(join(dir, ".claude", "skills", "hello"), { recursive: true });
  writeFileSync(
    join(dir, ".claude", "skills", "hello", "SKILL.md"),
    "---\nname: hello\ndescription: Says hello back.\n---\nReply with exactly HELLO-SKILL-RAN and nothing else.\n",
  );
  const session = await openOn(loginHarness(), dir);
  const it = session.events[Symbol.asyncIterator]();
  const [menu] = (await collect(it, (e) => e.type === "menu", 30_000)).filter((e) => e.type === "menu") as Extract<
    HarnessEvent,
    { type: "menu" }
  >[];
  assert.ok(menu.skills.some((s) => s.name === "hello"), "the project's Skill is on the menu");
  const commands = menu.localCommands.map((c) => c.name);
  assert.ok(commands.includes("compact") && commands.includes("usage"), `Local commands: ${commands.join(", ")}`);
  assert.ok(commands.includes("clear"), "the connector's own /clear is on the menu");

  session.send("/hello");
  const skillTurn = await collect(it, (e) => e.type === "turn_ended");
  const said = skillTurn.filter((e) => e.type === "assistant_text").map((e) => (e as { text: string }).text).join(" ");
  assert.match(said, /HELLO-SKILL-RAN/);

  session.send("/compact");
  const compacted = await collect(it, (e) => e.type === "turn_ended");
  assert.deepEqual(
    compacted.filter((e) => e.type === "turn_started"),
    [{ type: "turn_started", cause: "command" }],
  );
  assert.deepEqual(
    compacted.filter((e) => e.type === "compacting"),
    [{ type: "compacting", trigger: "manual" }],
    "a /compact is manual, so the phone shows no overflow notice for it",
  );
  assert.ok(compacted.some((e) => e.type === "compacted"));
  assert.equal((compacted.at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>).outcome, "success");

  session.send("/usage");
  const usage = await collect(it, (e) => e.type === "turn_ended");
  await session.close();
  const status = usage.filter((e) => e.type === "status").map((e) => (e as { text: string }).text);
  assert.equal(status.length, 1);
  assert.match(status[0], /Usage/);
  rmSync(dir, { recursive: true, force: true });
});

test("CopilotHarness: /model and /effort are the connector's own, and /model switches through its picker", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const dir = workDir();
  const asked: HarnessQuestion[] = [];
  const session = await loginHarness().open({
    projectDir: dir,
    onQuestion: async (q) => {
      asked.push(q);
      return { answers: { [q.questions[0].question]: "Auto" } };
    },
  });
  // A failed assertion would otherwise leave the runtime, and the test, running.
  t.after(() => session.close());
  const it = session.events[Symbol.asyncIterator]();
  const [menu] = (await collect(it, (e) => e.type === "menu", 30_000)).filter((e) => e.type === "menu") as Extract<
    HarnessEvent,
    { type: "menu" }
  >[];
  const listed = menu.localCommands.filter((c) => c.name === "model" || c.name === "effort");
  assert.deepEqual(
    listed.map((c) => [c.name, c.description]),
    [
      ["model", "Choose the model and its effort"],
      ["effort", "Choose the model's effort"],
    ],
    "the connector's own, in place of Copilot's /model",
  );

  // Every plan offers `auto`, so it is the one switch this test can make anywhere.
  session.send("/model");
  const picked = await collect(it, (e) => e.type === "turn_ended");
  assert.ok(
    asked[0]?.questions[0].options.some((o) => o.label === "Auto"),
    `options: ${JSON.stringify(asked[0]?.questions[0].options)}`,
  );
  assert.deepEqual(picked.filter((e) => e.type === "status"), [{ type: "status", text: "model set to Auto" }]);
  assert.equal((picked.at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>).outcome, "success");

  session.send("/models auto");
  const typed = await collect(it, (e) => e.type === "turn_ended");
  assert.deepEqual(typed.filter((e) => e.type === "status"), [{ type: "status", text: "model set to Auto" }]);

  session.send("/effort");
  const effort = (await collect(it, (e) => e.type === "turn_ended")).at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>;
  assert.equal(effort.outcome, "error");
  assert.deepEqual(effort.errors, ["Auto has no effort levels to choose from"]);
  rmSync(dir, { recursive: true, force: true });
});

type TaskStarted = Extract<HarnessEvent, { type: "task_started" }>;
type TaskSettled = Extract<HarnessEvent, { type: "task_settled" }>;

function detachedShell(command: string): string {
  return `Use the bash tool with mode "async" and detach true to start \`${command}\` as a detached shell, and do not wait for it.`;
}

/** Reads everything the session emits into `into` until the stream ends. */
function drain(it: AsyncIterator<HarnessEvent>, into: HarnessEvent[]): Promise<void> {
  return (async () => {
    for (;;) {
      const next = await it.next();
      if (next.done) return;
      into.push(next.value);
    }
  })();
}

test("CopilotHarness: a detached shell is a Background task anchored to its tool call, and finishing wakes the agent into a Harness-started Turn", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const dir = workDir();
  const session = await openOn(loginHarness(), dir);
  const it = session.events[Symbol.asyncIterator]();
  session.send(
    `${detachedShell(`sleep 10 && echo finished > ${join(dir, "done.txt")}`)} ` +
      `Also, with mode "sync", run \`echo foreground\`. Then reply with just STARTED.`,
  );
  const first = await collect(it, (e) => e.type === "turn_ended");
  const second = await collect(it, (e) => e.type === "turn_ended", 90_000);
  await session.close();
  const events = [...first, ...second];

  const detachedCall = events.find(
    (e) => e.type === "tool_use" && (e.input as { detach?: boolean }).detach === true,
  ) as Extract<HarnessEvent, { type: "tool_use" }> | undefined;
  assert.ok(detachedCall, "the model started a Copilot detached shell, which is what this test is about");
  const started = events.filter((e) => e.type === "task_started") as TaskStarted[];
  assert.equal(started.length, 1, `one Background task; the foreground shell isn't one: ${JSON.stringify(started)}`);
  assert.equal(started[0].toolUseId, detachedCall.toolUseId, "anchored to the tool call that started it");
  assert.equal(started[0].taskType, "shell");

  const settledAt = events.findIndex((e) => e.type === "task_settled");
  const settled = events[settledAt] as TaskSettled;
  assert.equal(settled.taskId, started[0].taskId);
  assert.equal(settled.status, "completed");
  const wakeAt = events.findIndex((e) => e.type === "turn_started" && e.cause === "harness");
  assert.ok(wakeAt > settledAt, "settled before the Turn it woke the agent into started");
  assert.deepEqual(
    second.filter((e) => e.type === "turn_started"),
    [{ type: "turn_started", cause: "harness" }],
  );
  assert.equal((second.at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>).outcome, "success");
  const lastSet = events.filter((e) => e.type === "tasks_changed").at(-1) as Extract<HarnessEvent, { type: "tasks_changed" }>;
  assert.deepEqual(lastSet.tasks, [], "the tray is empty again");
  rmSync(dir, { recursive: true, force: true });
});

test("CopilotHarness: Kill ends a detached shell while the Turn keeps running, and wakes nothing", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const dir = workDir();
  const marker = join(dir, "killed-finished.txt");
  const session = await openOn(loginHarness(), dir);
  const it = session.events[Symbol.asyncIterator]();
  session.send(
    `${detachedShell(`sleep 20 && echo finished > ${marker}`)} ` +
      `Then, with mode "sync", run \`sleep 15\` and wait for it. Then reply with just DONE.`,
  );
  const before = await collect(it, (e) => e.type === "task_started");
  const task = before.at(-1) as TaskStarted;
  await session.killTask(task.taskId);
  const events = await collect(it, (e) => e.type === "turn_ended", 60_000);
  const settled = events.filter((e) => e.type === "task_settled") as TaskSettled[];
  assert.deepEqual(
    settled.map((e) => [e.taskId, e.status]),
    [[task.taskId, "stopped"]],
  );
  assert.ok(
    events.findIndex((e) => e.type === "task_settled") < events.findIndex((e) => e.type === "turn_ended"),
    "settled while the Turn was still running",
  );
  assert.equal((events.at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>).outcome, "success", "the Turn kept running");

  const after: HarnessEvent[] = [];
  const reading = drain(it, after);
  await new Promise((r) => setTimeout(r, 25_000));
  await session.close();
  await reading;
  assert.equal(existsSync(marker), false, "the killed shell never finished");
  assert.deepEqual(after.filter((e) => e.type === "turn_started"), [], "and it woke nothing");
  rmSync(dir, { recursive: true, force: true });
});

test("CopilotHarness: closing ends a detached shell that would outlive the runtime, without reporting it settled", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const dir = workDir();
  const marker = join(dir, "outlived.txt");
  const session = await openOn(loginHarness(), dir);
  const it = session.events[Symbol.asyncIterator]();
  session.send(`${detachedShell(`sleep 15 && echo finished > ${marker}`)} Then reply with just STARTED.`);
  const events = await collect(it, (e) => e.type === "turn_ended");
  if (!events.some((e) => e.type === "task_started")) events.push(...(await collect(it, (e) => e.type === "task_started")));
  const rest: HarnessEvent[] = [];
  const reading = drain(it, rest);
  await session.close();
  await reading;
  assert.deepEqual(rest.filter((e) => e.type === "task_settled"), [], "left for the next start to report interrupted");
  await new Promise((r) => setTimeout(r, 20_000));
  assert.equal(existsSync(marker), false, "the detached shell did not outlive the connector");
  rmSync(dir, { recursive: true, force: true });
});

/** The installed CLI on its login, keeping hold of the SDK session, which alone lists the MCP servers. */
class WatchedClient extends CopilotClient {
  session: CopilotSession | undefined;

  override async createSession(config: SessionConfig): Promise<CopilotSession> {
    this.session = await super.createSession(config);
    return this.session;
  }
}

class WatchedClientV2 extends V2.CopilotClient {
  session: V2.CopilotSession | undefined;

  override async createSession(options: V2.CreateSessionOptions): Promise<V2.CopilotSession> {
    this.session = await super.createSession(options);
    return this.session;
  }
}

function watchedHarness(): { harness: CopilotHarness; startedServers: () => Promise<string[]> } {
  let client: WatchedClient | WatchedClientV2 | undefined;
  const harness = new CopilotHarness({
    startRuntime: (env) => {
      const path = resolveCliPath(PROVIDER.cliPath, env);
      return onEitherSdk(
        () => startV1((client = new WatchedClient({ connection: RuntimeConnection.forStdio({ path }), env }))),
        () => startV2((client = new WatchedClientV2({ mode: "coding-agent", runtime: V2.RuntimeConnection.forSpawnedStdio({ path, env }) }))),
      );
    },
    model: PROVIDER.model,
    projectDir: process.cwd(),
    env: CLI_ENV,
  });
  const startedServers = async () => {
    const { servers } = await client!.session!.rpc.mcp.list();
    return servers.filter(({ status }) => status !== "disabled" && status !== "not_configured").map(({ name }) => name);
  };
  return { harness, startedServers };
}

const GITHUB_SERVER = "github-mcp-server";

test("CopilotHarness: a declared Harness setup completes a Turn on the stored login, without Copilot's built-in GitHub server", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const { harness, startedServers } = watchedHarness();
  await answersFromDeclaredSetup(t, harness);
  const started = await startedServers();
  assert.ok(!started.includes(GITHUB_SERVER), "the built-in GitHub server started");
  assert.deepEqual(started, [DECLARED_SERVER]);
});

test("CopilotHarness: the built-in GitHub server, which a declared setup keeps out, does start without one", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const { harness, startedServers } = watchedHarness();
  const session = await openOn(harness, workDir());
  t.after(() => session.close());
  const deadline = Date.now() + 30_000;
  while (!(await startedServers()).includes(GITHUB_SERVER)) {
    assert.ok(Date.now() < deadline, "it didn't start, so its absence under a declared setup proves nothing");
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
});

test("CopilotHarness: a declared Harness setup that keeps built-in MCP servers has Copilot's GitHub one, beside the declared one", async (t) => {
  if (!(await signedIn())) return skip(t, SKIP);
  const { harness, startedServers } = watchedHarness();
  await answersFromDeclaredSetup(t, harness, { builtInMcpServers: true });
  assert.deepEqual((await startedServers()).sort(), [GITHUB_SERVER, DECLARED_SERVER]);
});
