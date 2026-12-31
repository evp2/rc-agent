import assert from "node:assert/strict";
import { test } from "node:test";

import {
  FakeHarness,
  askAndFinish,
  compactAndFinish,
  hangUntilStopped,
  sayAndFinish,
  startBackgroundTaskAndFinish,
  useToolAndFinish,
  type FakeHarnessSession,
} from "../src/harness/fakeHarness.ts";
import type { HarnessAnswer, HarnessEvent, HarnessQuestion } from "../src/harness/types.ts";
import { runHarnessGuaranteeSuite } from "./harnessGuaranteeSuite.ts";
import { fakeRig } from "./fakeRig.ts";

function noQuestionsExpected() {
  return () => new Promise<HarnessAnswer>(() => undefined);
}

runHarnessGuaranteeSuite("FakeHarness", fakeRig);

test("FakeHarness: a Question is answered through onQuestion and the Turn continues", async () => {
  const question: HarnessQuestion = {
    toolUseId: "toolu_1",
    questions: [{ question: "Proceed?", options: [{ label: "Yes" }], multiSelect: false }],
  };
  const harness = new FakeHarness({ handlerFor: () => askAndFinish(question) });
  const session = await harness.open({
    projectDir: "/tmp/x",
    onQuestion: async (q) => {
      assert.deepEqual(q, question);
      return { answers: { [q.questions[0].question]: "Yes" } };
    },
  });
  const it = session.events[Symbol.asyncIterator]();
  session.send("ask it");
  const events = await collect(it, (e) => e.type === "turn_ended");
  const text = events.find((e) => e.type === "assistant_text");
  assert.ok(text && text.text.includes("Yes"));
  await session.close();
});

test("FakeHarness: Stop aborts a pending Question's signal", async () => {
  const question: HarnessQuestion = {
    toolUseId: "toolu_1",
    questions: [{ question: "Proceed?", options: [{ label: "Yes" }], multiSelect: false }],
  };
  let sawAbort = false;
  const harness = new FakeHarness({ handlerFor: () => askAndFinish(question) });
  const session = await harness.open({
    projectDir: "/tmp/x",
    onQuestion: (_q, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          sawAbort = true;
          reject(new Error("stopped"));
        });
      }),
  });
  const it = session.events[Symbol.asyncIterator]();
  session.send("ask it");
  // Give the handler a tick to reach ctx.ask() before stopping.
  await new Promise((r) => setTimeout(r, 10));
  session.stop();
  await collect(it, (e) => e.type === "turn_ended");
  assert.ok(sawAbort);
  await session.close();
});

test("FakeHarness: a Background task's start and settle are both scriptable", async () => {
  let resolveSettle: () => void = () => undefined;
  const settleAfter = new Promise<void>((resolve) => {
    resolveSettle = resolve;
  });
  const harness = new FakeHarness({
    handlerFor: () => startBackgroundTaskAndFinish("bg-1", settleAfter, { description: "sleep" }),
  });
  const session = await harness.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("go");
  const afterTurn = await collect(it, (e) => e.type === "turn_ended");
  assert.ok(afterTurn.some((e) => e.type === "task_started"));
  assert.ok(!afterTurn.some((e) => e.type === "task_settled"), "the Turn ends before the task settles");
  resolveSettle();
  const rest = await collect(it, (e) => e.type === "task_settled");
  assert.equal((rest.find((e) => e.type === "task_settled") as Extract<HarnessEvent, { type: "task_settled" }>).status, "completed");
  await session.close();
});

test("FakeHarness: compaction is scriptable, with the context percentage stamped", async () => {
  const harness = new FakeHarness({ handlerFor: () => compactAndFinish(12000, 3000, 40) });
  const session = await harness.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("/compact");
  const events = await collect(it, (e) => e.type === "turn_ended");
  const compacting = events.find((e) => e.type === "compacting");
  const compacted = events.find((e) => e.type === "compacted");
  assert.ok(compacting && compacting.trigger === "auto");
  assert.ok(compacted && compacted.preTokens === 12000 && compacted.postTokens === 3000);
  const ended = events.find((e) => e.type === "turn_ended") as Extract<HarnessEvent, { type: "turn_ended" }>;
  assert.equal(ended.contextPercentage, 40);
  await session.close();
});

test("FakeHarness: a tool call and its result are scriptable", async () => {
  const harness = new FakeHarness({ handlerFor: () => useToolAndFinish("Bash", { command: "echo hi" }, "hi") });
  const session = await harness.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("run it");
  const events = await collect(it, (e) => e.type === "turn_ended");
  const toolUse = events.find((e) => e.type === "tool_use") as Extract<HarnessEvent, { type: "tool_use" }>;
  const toolResult = events.find((e) => e.type === "tool_result") as Extract<HarnessEvent, { type: "tool_result" }>;
  assert.equal(toolUse.name, "Bash");
  assert.equal(toolResult.toolUseId, toolUse.toolUseId);
  assert.equal(toolResult.text, "hi");
  await session.close();
});

test("FakeHarness: a Harness-started Turn carries cause \"harness\" and no Command triggered it", async () => {
  const harness = new FakeHarness({ handlerFor: () => sayAndFinish("I noticed something") });
  const session = (await harness.open({
    projectDir: "/tmp/x",
    onQuestion: noQuestionsExpected(),
  })) as FakeHarnessSession;
  const it = session.events[Symbol.asyncIterator]();
  session.triggerHarnessTurn();
  const events = await collect(it, (e) => e.type === "turn_ended");
  const started = events.find((e) => e.type === "turn_started") as Extract<HarnessEvent, { type: "turn_started" }>;
  assert.equal(started.cause, "harness");
  await session.close();
});

test("FakeHarness: steer() throws when nothing is running, and never starts a Turn", async () => {
  const harness = new FakeHarness({ handlerFor: () => sayAndFinish("hi") });
  const session = await harness.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  assert.throws(() => session.steer("too late"));
  await session.close();
});

test("FakeHarness: steer() throws when the Harness cannot Steer", async () => {
  const harness = new FakeHarness({ handlerFor: () => hangUntilStopped(), capabilities: { steer: false } });
  assert.equal(harness.capabilities.steer, false);
  const session = await harness.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  session.send("go");
  await new Promise((r) => setTimeout(r, 10));
  assert.throws(() => session.steer("nope"));
  session.stop();
  await session.close();
});

test("FakeHarness: close() does not hang when a Command is queued behind a hanging Turn", async () => {
  const harness = new FakeHarness({ handlerFor: () => hangUntilStopped() });
  const session = await harness.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  session.send("first");
  await new Promise((r) => setTimeout(r, 10));
  session.send("second"); // queues behind "first"; must never get its own Turn once closed
  await session.close();
});

// --- local test helper ------------------------------------------------------

const TIMED_OUT = Symbol("timed out");

async function collect(
  iterator: AsyncIterator<HarnessEvent>,
  predicate: (e: HarnessEvent) => boolean,
  timeoutMs = 2000,
): Promise<HarnessEvent[]> {
  const collected: HarnessEvent[] = [];
  for (;;) {
    const result = await Promise.race([
      iterator.next(),
      new Promise<typeof TIMED_OUT>((resolve) => setTimeout(() => resolve(TIMED_OUT), timeoutMs)),
    ]);
    if (result === TIMED_OUT) throw new Error(`timed out; collected: ${JSON.stringify(collected)}`);
    if (result.done) throw new Error(`stream ended; collected: ${JSON.stringify(collected)}`);
    collected.push(result.value);
    if (predicate(result.value)) return collected;
  }
}

test("FakeHarness: a Turn whose Question is aborted by Stop ends as stopped, not as an error", async () => {
  const harness = new FakeHarness({
    handlerFor: () => askAndFinish({ toolUseId: "q1", questions: [] }),
  });
  const session = await harness.open({
    projectDir: "/tmp/x",
    onQuestion: (_q, signal) =>
      new Promise<HarnessAnswer>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("turn stopped")), { once: true });
        session.stop();
      }),
  });
  const events: HarnessEvent[] = [];
  session.send("ask");
  for await (const e of session.events) {
    events.push(e);
    if (e.type === "turn_ended") break;
  }
  const ended = events.find((e) => e.type === "turn_ended") as Extract<HarnessEvent, { type: "turn_ended" }>;
  assert.equal(ended.outcome, "stopped");
  await session.close();
});

test("FakeHarness: a handler can wait for its Turn to be cut short by a Steer, so it stops working", async () => {
  const afterSteer: string[] = [];
  const harness = new FakeHarness({
    handlerFor: (cause) =>
      cause === "steer"
        ? sayAndFinish("corrected")
        : async (ctx) => {
            await ctx.waitForInterruption();
            afterSteer.push(ctx.stopped ? "stopped" : "steered");
            return { outcome: "success" };
          },
  });
  const session = await harness.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const it = session.events[Symbol.asyncIterator]();
  session.send("first");
  await it.next(); // conversation
  await it.next(); // turn_started
  session.steer("a correction");
  for (;;) {
    const { value } = await it.next();
    if (value?.type === "turn_ended" && afterSteer.length) break;
  }
  assert.deepEqual(afterSteer, ["steered"]);
  await session.close();
});

test("FakeHarness: beforeSteerConfirm runs inside the truncated Turn, and a Stop there cancels the Steer's Turn", async () => {
  const harness = new FakeHarness({
    handlerFor: (cause) => (cause === "steer" ? sayAndFinish("corrected") : hangUntilStopped()),
    beforeSteerConfirm: async (ctx) => {
      ctx.emit({ type: "assistant_text", text: "holding" });
      await ctx.waitForStop();
    },
  });
  const session = await harness.open({ projectDir: "/tmp/x", onQuestion: noQuestionsExpected() });
  const events: HarnessEvent[] = [];
  session.send("first");
  for await (const e of session.events) {
    events.push(e);
    if (e.type === "turn_started" && events.filter((x) => x.type === "turn_started").length === 1) {
      session.steer("a correction");
    }
    if (e.type === "assistant_text" && e.text === "holding") session.stop();
    if (e.type === "turn_ended") break;
  }
  assert.deepEqual(
    events.filter((e) => e.type === "turn_started" || e.type === "turn_ended").map((e) => e.type),
    ["turn_started", "turn_ended"],
  );
  assert.equal((events.at(-1) as Extract<HarnessEvent, { type: "turn_ended" }>).outcome, "stopped");
  await session.close();
});
