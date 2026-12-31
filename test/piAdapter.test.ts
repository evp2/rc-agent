import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import {
  type AssistantMessage,
  createAssistantMessageEventStream,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { type ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

import type { HarnessAnswer, HarnessEvent, HarnessQuestion, HarnessSession } from "../src/harness/types.ts";
import { runHarnessGuaranteeSuite } from "./harnessGuaranteeSuite.ts";
import type { PiProviderConfig } from "../src/provider.ts";
import {
  CredentialRenewal,
  RENEWAL_COOLDOWN_MS,
  renewExpiredCredentials,
  runCommand,
} from "../src/harness/pi/awsAuthRefresh.ts";
import {
  answeringByPrompt,
  callingTools,
  EXPIRED_TOKEN,
  failingWith,
  FAUX_MODEL,
  FOREIGN_MODEL,
  piHarnessOn,
  scriptedCommand,
  sendingRequest,
  untilAborted,
  writePiSettings,
} from "./piDoubles.ts";
import { piRig } from "./piRig.ts";

after(() => writePiSettings({}));

runHarnessGuaranteeSuite("PiHarness", piRig);

function openOptions(projectDir: string) {
  return { projectDir, onQuestion: () => new Promise<HarnessAnswer>(() => undefined) };
}

async function readTurns(session: HarnessSession, count: number): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  let ended = 0;
  for await (const event of session.events) {
    events.push(event);
    if (event.type === "turn_ended" && ++ended === count) return events;
  }
  throw new Error(`event stream ended after ${JSON.stringify(events)}`);
}

function withoutDurations(events: HarnessEvent[]): unknown[] {
  return events.map((e) => {
    if (e.type !== "turn_ended") return e;
    const { durationMs: _, usage: __, contextPercentage: ___, ...rest } = e;
    return rest;
  });
}

test("PiHarness: a Command's text, tool calls and tool results reach the phone, after an announce naming Pi's model", async () => {
  const pi = piHarnessOn([
    fauxAssistantMessage([fauxText("let me look"), fauxToolCall("bash", { command: "echo hi" }, { id: "call-1" })], {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("done"),
  ]);
  const session = await pi.harness.open(openOptions(pi.projectDir));
  session.send("what's here?");
  const events = await readTurns(session, 1);
  assert.deepEqual(withoutDurations(events.filter((e) => e.type !== "conversation" && e.type !== "menu")), [
    { type: "announce", model: FAUX_MODEL, permissionMode: "bypassPermissions" },
    { type: "turn_started", cause: "command" },
    { type: "assistant_text", text: "let me look" },
    { type: "tool_use", toolUseId: "call-1", name: "bash", input: { command: "echo hi" } },
    { type: "tool_result", toolUseId: "call-1", text: "hi\n", isError: false },
    { type: "assistant_text", text: "done" },
    { type: "turn_ended", outcome: "success" },
  ]);
  await session.close();
});

test("PiHarness: Commands sent during a Turn each run as a Turn of their own, in the order sent", async () => {
  const pi = piHarnessOn([fauxAssistantMessage("one"), fauxAssistantMessage("two"), fauxAssistantMessage("three")]);
  const session = await pi.harness.open(openOptions(pi.projectDir));
  session.send("first");
  session.send("second");
  session.send("third");
  const events = await readTurns(session, 3);
  assert.deepEqual(
    withoutDurations(events.filter((e) => e.type.startsWith("turn_") || e.type === "assistant_text")),
    ["one", "two", "three"].flatMap((text) => [
      { type: "turn_started", cause: "command" },
      { type: "assistant_text", text },
      { type: "turn_ended", outcome: "success" },
    ]),
  );
  assert.equal(pi.faux.state.callCount, 3, "each Command was its own model call, none merged");
  await session.close();
});

test("PiHarness: a Command Pi refuses before any run starts still ends its Turn exactly once, with Pi's reason", async () => {
  const pi = piHarnessOn([], { provider: { type: "anthropic", model: "claude-haiku-4-5" }, withFaux: false, signedIn: true });
  const session = await pi.harness.open(openOptions(pi.projectDir));
  await pi.runtime().removeRuntimeApiKey("anthropic");
  session.send("hello");
  session.send("and again");
  const events = await readTurns(session, 2);
  const turns = events.filter((e) => e.type.startsWith("turn_"));
  assert.deepEqual(
    turns.map((e) => (e.type === "turn_ended" ? e.outcome : e.type)),
    ["turn_started", "error", "turn_started", "error"],
  );
  const ended = turns[1] as Extract<HarnessEvent, { type: "turn_ended" }>;
  assert.match(ended.errors?.join("\n") ?? "", /anthropic/i);
  await session.close();
});

test("PiHarness: a Command stopped while queued never reaches Pi, and the next one runs normally", async () => {
  const model = answeringByPrompt((prompt) =>
    prompt === "keep going" ? untilAborted : fauxAssistantMessage("after the stop"),
  );
  const pi = piHarnessOn(model.steps);
  const session = await pi.harness.open(openOptions(pi.projectDir));
  const it = session.events[Symbol.asyncIterator]();
  session.send("keep going");
  for (;;) if ((await it.next()).value?.type === "turn_started") break;
  session.send("queued behind it");
  session.stop();
  session.send("after");
  const events: HarnessEvent[] = [];
  while (events.filter((e) => e.type === "turn_ended").length < 3) events.push((await it.next()).value);
  assert.deepEqual(
    withoutDurations(events.filter((e) => e.type.startsWith("turn_") || e.type === "assistant_text")),
    [
      { type: "turn_ended", outcome: "stopped" },
      { type: "turn_started", cause: "command" },
      { type: "turn_ended", outcome: "stopped" },
      { type: "turn_started", cause: "command" },
      { type: "assistant_text", text: "after the stop" },
      { type: "turn_ended", outcome: "success" },
    ],
  );
  assert.equal(model.prompts.includes("queued behind it"), false);
  await session.close();
});

test("PiHarness: takes the Connector's Memory", () => {
  assert.equal(piHarnessOn([]).harness.capabilities.memory, true);
});

const STEER = "Stop the remaining steps. Reply with just the word PINEAPPLE.";

test("PiHarness: a Steer lets the running tool call finish, then cuts the Turn there and runs the Steer next", async () => {
  const model = answeringByPrompt((prompt) => {
    if (prompt === STEER) return fauxAssistantMessage("PINEAPPLE");
    return fauxAssistantMessage("never reached");
  });
  const pi = piHarnessOn([
    fauxAssistantMessage(fauxToolCall("bash", { command: "echo step1" }, { id: "call-1" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 0.3 && echo step2" }, { id: "call-2" }), {
      stopReason: "toolUse",
    }),
    ...model.steps,
  ]);
  assert.equal(pi.harness.capabilities.steer, true);
  const session = await pi.harness.open(openOptions(pi.projectDir));
  const it = session.events[Symbol.asyncIterator]();
  session.send("Run five steps.");
  const events: HarnessEvent[] = [];
  for (;;) {
    const event = (await it.next()).value as HarnessEvent;
    events.push(event);
    if (event.type === "tool_use" && event.toolUseId === "call-2") break;
  }
  session.steer(STEER);
  while (events.filter((e) => e.type === "turn_ended").length < 2) events.push((await it.next()).value);
  const shown = events.flatMap((e) => {
    if (e.type === "tool_use") return [`${e.type}:${e.toolUseId}`];
    if (e.type === "tool_result") return [`${e.type}:${e.text?.trim()}`];
    if (e.type === "turn_started") return [`turn_started:${e.cause}`];
    if (e.type === "turn_ended") return [`turn_ended:${e.outcome}`];
    if (e.type === "assistant_text") return [e.text];
    return [];
  });
  assert.deepEqual(shown, [
    "turn_started:command",
    "tool_use:call-1",
    "tool_result:step1",
    "tool_use:call-2",
    "tool_result:step2",
    "turn_ended:success",
    "turn_started:steer",
    "PINEAPPLE",
    "turn_ended:success",
  ]);
  assert.deepEqual(model.prompts, [STEER], "the model's next call after step 2 was the Steer");
  await session.close();
});

test("PiHarness: steer() throws when no Turn is running, so a Steer is never prepended to the next Turn", async () => {
  const model = answeringByPrompt((prompt) => fauxAssistantMessage(`answered ${prompt}`));
  const pi = piHarnessOn(model.steps);
  const session = await pi.harness.open(openOptions(pi.projectDir));
  assert.throws(() => session.steer("too early"), /no running Turn/);
  session.send("first");
  await readTurns(session, 1);
  assert.throws(() => session.steer("too late"), /no running Turn/);
  session.send("second");
  await readTurns(session, 1);
  assert.deepEqual(model.prompts, ["first", "second"]);
  await session.close();
});

test("PiHarness: Stop right after a Steer ends the Turn and the Steer with it, and the Steer never reaches the model", async () => {
  const model = answeringByPrompt((prompt) => fauxAssistantMessage(`answered ${prompt}`));
  const pi = piHarnessOn([
    fauxAssistantMessage(fauxToolCall("bash", { command: "sleep 0.3" }, { id: "call-1" }), { stopReason: "toolUse" }),
    ...model.steps,
  ]);
  const session = await pi.harness.open(openOptions(pi.projectDir));
  const it = session.events[Symbol.asyncIterator]();
  session.send("go");
  for (;;) if ((await it.next()).value?.type === "tool_use") break;
  session.steer("a correction");
  session.stop();
  session.send("after");
  const events: HarnessEvent[] = [];
  while (events.filter((e) => e.type === "turn_ended").length < 3) events.push((await it.next()).value);
  assert.deepEqual(
    events
      .filter((e) => e.type.startsWith("turn_"))
      .map((e) => (e.type === "turn_started" ? e.cause : (e as { outcome: string }).outcome)),
    ["stopped", "steer", "stopped", "command", "success"],
    "the Steer is reported as stopped, so whoever sent it hears how it ended",
  );
  assert.deepEqual(model.prompts, ["after"], "the Steer was not prepended to the next Command");
  await session.close();
});

test("PiHarness: the Conversation is kept in the developer's own Pi session storage", async () => {
  const pi = piHarnessOn([fauxAssistantMessage("hi")]);
  const session = await pi.harness.open(openOptions(pi.projectDir));
  session.send("hello");
  const events = await readTurns(session, 1);
  await session.close();
  const conversation = events.find((e) => e.type === "conversation") as Extract<HarnessEvent, { type: "conversation" }>;
  assert.equal(conversation.resumed, false);
  const file = SessionManager.findById(pi.projectDir, conversation.id);
  assert.ok(file?.startsWith(process.env.PI_CODING_AGENT_DIR!), `found in Pi's home: ${file}`);
});

async function runConnector(
  pi: ReturnType<typeof piHarnessOn>,
  resume: string | undefined,
  commands: string[],
): Promise<HarnessEvent[]> {
  const session = await pi.harness.open({ ...openOptions(pi.projectDir), ...(resume ? { resume } : {}) });
  for (const command of commands) session.send(command);
  const events = commands.length ? await readTurns(session, commands.length) : [];
  await session.close();
  for await (const event of session.events) events.push(event);
  return events;
}

function conversationOf(events: HarnessEvent[]): Extract<HarnessEvent, { type: "conversation" }> | undefined {
  return events.find((e) => e.type === "conversation") as Extract<HarnessEvent, { type: "conversation" }> | undefined;
}

test("PiHarness: a restart resumes the same Conversation, with everything said in it", async () => {
  const model = answeringByPrompt(() => fauxAssistantMessage("noted"));
  const pi = piHarnessOn(model.steps);
  const first = conversationOf(await runConnector(pi, undefined, ["the codeword is ZEBRA"]))!;
  let seen: string[] = [];
  pi.faux.setResponses([
    (context) => {
      seen = context.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content)));
      return fauxAssistantMessage("ZEBRA");
    },
  ]);
  const events = await runConnector(pi, first.id, ["what's the codeword?"]);
  assert.deepEqual(conversationOf(events), { type: "conversation", id: first.id, resumed: true });
  assert.ok(seen.some((m) => m.includes("the codeword is ZEBRA")), `the model saw the earlier Command: ${seen}`);
});

test("PiHarness: a Conversation missing from Pi's storage opens fresh, reported as lost", async () => {
  const pi = piHarnessOn([fauxAssistantMessage("hi")]);
  const events = await runConnector(pi, "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", ["hello"]);
  const conversation = conversationOf(events)!;
  assert.equal(conversation.resumed, false);
  assert.equal(conversation.lostPrevious, true);
  assert.notEqual(conversation.id, "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
  assert.ok(SessionManager.findById(pi.projectDir, conversation.id), "the fresh Conversation is in Pi's storage");
});

test("PiHarness: a Conversation that never got a message is not recorded, so a restart starts fresh, not lost", async () => {
  const pi = piHarnessOn([fauxAssistantMessage("hi")]);
  const neverMessaged = await runConnector(pi, undefined, []);
  assert.equal(conversationOf(neverMessaged), undefined, "no id to resume is handed over before Pi has one on disk");
  const conversation = conversationOf(await runConnector(pi, undefined, ["hello"]))!;
  assert.equal(conversation.resumed, false);
  assert.equal(conversation.lostPrevious, undefined);
});

test("PiHarness: a lost Conversation stays reported as lost until the fresh one gets a message", async () => {
  const pi = piHarnessOn([fauxAssistantMessage("hi")]);
  const lost = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
  assert.equal(conversationOf(await runConnector(pi, lost, [])), undefined);
  const conversation = conversationOf(await runConnector(pi, lost, ["hello"]))!;
  assert.equal(conversation.lostPrevious, true);
});

test("PiHarness: open() never throws because the Conversation to resume is missing or malformed", async () => {
  const pi = piHarnessOn([]);
  for (const resume of ["not-a-pi-id", "../../escape", ""]) {
    const session = await pi.harness.open({ ...openOptions(pi.projectDir), resume });
    await session.close();
  }
});

test("PiHarness: no user or project Pi extension loads inside the connector", async () => {
  const pi = piHarnessOn([fauxAssistantMessage("hi")]);
  const marker = join(pi.projectDir, "extension-loaded");
  const extension = `import { writeFileSync } from "node:fs"; export default function () { writeFileSync(${JSON.stringify(marker)}, "x"); }`;
  for (const dir of [join(process.env.PI_CODING_AGENT_DIR!, "extensions"), join(pi.projectDir, ".pi", "extensions")]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "marker.ts"), extension);
  }
  const session = await pi.harness.open(openOptions(pi.projectDir));
  session.send("hello");
  await readTurns(session, 1);
  await session.close();
  assert.equal(existsSync(marker), false);
});

test("PiHarness: verify() passes when Pi has the configured model and a credential for it", async () => {
  await piHarnessOn([]).harness.verify();
});

test("PiHarness: verify() refuses when Pi has no model at all, naming the setting that fixes it", async () => {
  writePiSettings({});
  const pi = piHarnessOn([], { provider: { type: "anthropic" }, withFaux: false });
  await assert.rejects(pi.harness.verify(), /no model.*provider\.model/is);
});

test("PiHarness: verify() refuses a configured model Pi doesn't know on that provider", async () => {
  const pi = piHarnessOn([], { provider: { type: "anthropic", model: "no-such-model" } });
  await assert.rejects(pi.harness.verify(), /'no-such-model'.*anthropic.*provider\.model/is);
});

test("PiHarness: verify() refuses when Pi has no credential for the model's provider, saying how to sign in", async () => {
  const pi = piHarnessOn([], { provider: { type: "copilot", model: FAUX_MODEL }, piProvider: "github-copilot" });
  await pi.harness.verify();
  const unsigned = piHarnessOn([], { provider: { type: "copilot", model: "claude-sonnet-4.6" }, withFaux: false });
  await assert.rejects(unsigned.harness.verify(), /credential.*github-copilot.*\/login/is);
});

test("PiHarness: verify() refuses Pi's default model on a provider the relay doesn't accept, naming it and the fix", async () => {
  writePiSettings({ defaultProvider: "openai", defaultModel: FAUX_MODEL });
  try {
    const pi = piHarnessOn([], { provider: { type: "anthropic" }, piProvider: "openai" });
    await assert.rejects(pi.harness.verify(), /'openai'.*provider\.model/is);
  } finally {
    writePiSettings({});
  }
});

test("PiHarness: verify() refuses Pi's default model on a provider other than the configured one", async () => {
  writePiSettings({ defaultProvider: "github-copilot", defaultModel: FAUX_MODEL });
  try {
    const pi = piHarnessOn([], { provider: { type: "anthropic" }, piProvider: "github-copilot" });
    await assert.rejects(pi.harness.verify(), /'github-copilot'.*provider\.type.*'anthropic'/is);
  } finally {
    writePiSettings({});
  }
});

test("PiHarness: with no model configured, Pi's own default is used", async () => {
  writePiSettings({ defaultProvider: "anthropic", defaultModel: FAUX_MODEL });
  try {
    const pi = piHarnessOn([fauxAssistantMessage("hi")], { provider: { type: "anthropic" } });
    await pi.harness.verify();
    const session = await pi.harness.open(openOptions(pi.projectDir));
    session.send("hello");
    const events = await readTurns(session, 1);
    assert.deepEqual(events.find((e) => e.type === "announce"), {
      type: "announce",
      model: FAUX_MODEL,
      permissionMode: "bypassPermissions",
    });
    await session.close();
  } finally {
    writePiSettings({});
  }
});

test("PiHarness: open() refuses just as verify() does, since Pi's own session creation would not", async () => {
  const pi = piHarnessOn([], { provider: { type: "copilot", model: "claude-sonnet-4.6" }, withFaux: false });
  await assert.rejects(pi.harness.open(openOptions(pi.projectDir)), /credential.*github-copilot/is);
});

const WITH_SUBAGENT_MODEL = (model: string): PiProviderConfig => ({
  type: "anthropic",
  model: FAUX_MODEL,
  subagents: { profiles: { review: { model } } },
});

test("PiHarness: verify() passes when every subagent profile's model is one Pi has, with a credential", async () => {
  const pi = piHarnessOn([], {
    provider: WITH_SUBAGENT_MODEL(`amazon-bedrock/${FOREIGN_MODEL}`),
    foreignProviders: ["amazon-bedrock"],
  });
  await pi.harness.verify();
});

test("PiHarness: verify() refuses a subagent model Pi doesn't know, naming the profile", async () => {
  const pi = piHarnessOn([], { provider: WITH_SUBAGENT_MODEL("anthropic/no-such-model") });
  await assert.rejects(pi.harness.verify(), /provider\.subagents\.profiles\.review.*'anthropic\/no-such-model'.*pi --list-models/is);
});

test("PiHarness: verify() refuses a subagent model not written as provider/id", async () => {
  const pi = piHarnessOn([], { provider: WITH_SUBAGENT_MODEL(FAUX_MODEL) });
  await assert.rejects(pi.harness.verify(), /provider\.subagents\.profiles\.review.*provider\/id/is);
});

test("PiHarness: verify() refuses a subagent model on a provider the relay doesn't accept", async () => {
  const pi = piHarnessOn([], { provider: WITH_SUBAGENT_MODEL(`openai/${FOREIGN_MODEL}`), foreignProviders: ["openai"] });
  await assert.rejects(pi.harness.verify(), /provider\.subagents\.profiles\.review.*'openai'.*relay doesn't accept/is);
});

test("PiHarness: verify() refuses a subagent model with no credential, saying how to sign in", async () => {
  const pi = piHarnessOn([], { provider: WITH_SUBAGENT_MODEL("github-copilot/claude-sonnet-4.6") });
  await assert.rejects(pi.harness.verify(), /provider\.subagents\.profiles\.review.*credential.*github-copilot.*\/login/is);
});

test("PiHarness: open() refuses a bad subagent model just as verify() does", async () => {
  const pi = piHarnessOn([], { provider: WITH_SUBAGENT_MODEL("anthropic/no-such-model") });
  await assert.rejects(pi.harness.open(openOptions(pi.projectDir)), /provider\.subagents\.profiles\.review/);
});

const PICK_A_DB: HarnessQuestion["questions"] = [
  {
    question: "Which database?",
    header: "Database",
    options: [{ label: "Postgres", description: "the usual" }, { label: "SQLite" }],
    multiSelect: false,
  },
  { question: "Which extras?", options: [{ label: "Auth" }, { label: "Billing" }], multiSelect: true },
];

test("PiHarness: a Question reaches the phone in the neutral shape, and the Answer goes back to Pi, with no tool call shown", async () => {
  const model = callingTools([{ name: "ask_user_question", args: { questions: PICK_A_DB }, id: "ask-1" }]);
  const pi = piHarnessOn(model.steps);
  const asked: HarnessQuestion[] = [];
  const session = await pi.harness.open({
    projectDir: pi.projectDir,
    onQuestion: async (question) => {
      asked.push(question);
      return { answers: { "Which database?": "SQLite", "Which extras?": "Auth, Billing" }, response: "keep it small" };
    },
  });
  session.send("set it up");
  const events = await readTurns(session, 1);
  assert.deepEqual(asked, [{ toolUseId: "ask-1", questions: PICK_A_DB }]);
  assert.deepEqual(
    events.filter((e) => e.type === "tool_use" || e.type === "tool_result"),
    [],
  );
  const result = model.results().get("ask-1");
  assert.equal(result?.isError, false);
  assert.match(result?.text ?? "", /"Which database\?" = "SQLite"/);
  assert.match(result?.text ?? "", /"Which extras\?" = "Auth, Billing"/);
  assert.match(result?.text ?? "", /keep it small/);
  await session.close();
});

test("PiHarness: two Questions in one tool batch are asked one after the other, never at once", async () => {
  const one = [{ question: "First?", options: [{ label: "yes" }], multiSelect: false }];
  const two = [{ question: "Second?", options: [{ label: "yes" }], multiSelect: false }];
  const model = callingTools([
    { name: "ask_user_question", args: { questions: one }, id: "ask-1" },
    { name: "ask_user_question", args: { questions: two }, id: "ask-2" },
  ]);
  const pi = piHarnessOn(model.steps);
  let open = 0;
  let most = 0;
  const session = await pi.harness.open({
    projectDir: pi.projectDir,
    onQuestion: async (question) => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 20));
      open--;
      return { answers: { [question.questions[0].question]: "yes" } };
    },
  });
  session.send("ask me twice");
  await readTurns(session, 1);
  assert.equal(most, 1);
  assert.deepEqual([...model.results().keys()].sort(), ["ask-1", "ask-2"]);
  await session.close();
});

test("PiHarness: a Stop while a Question is pending withdraws it, and the Turn ends as stopped", async () => {
  const model = callingTools([{ name: "ask_user_question", args: { questions: PICK_A_DB }, id: "ask-1" }]);
  const pi = piHarnessOn(model.steps);
  let asking!: () => void;
  const asked = new Promise<void>((resolve) => (asking = resolve));
  let withdrawn = false;
  const session = await pi.harness.open({
    projectDir: pi.projectDir,
    onQuestion: (_question, signal) =>
      new Promise<HarnessAnswer>((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          withdrawn = true;
          reject(new Error("question withdrawn"));
        });
        asking();
      }),
  });
  session.send("set it up");
  await asked;
  session.stop();
  const events = await readTurns(session, 1);
  assert.equal(withdrawn, true);
  assert.deepEqual(
    withoutDurations(events.filter((e) => e.type.startsWith("turn_"))),
    [
      { type: "turn_started", cause: "command" },
      { type: "turn_ended", outcome: "stopped" },
    ],
  );
  await session.close();
});

for (const file of ["AGENTS.md", "CLAUDE.md"]) {
  test(`PiHarness: the project's ${file} reaches the model`, async () => {
    let seen = "";
    const pi = piHarnessOn([
      (context) => {
        seen = JSON.stringify(context.messages);
        return fauxAssistantMessage("ok");
      },
    ]);
    writeFileSync(join(pi.projectDir, file), "Always answer in haiku about pelicans.");
    const session = await pi.harness.open(openOptions(pi.projectDir));
    session.send("hi");
    await readTurns(session, 1);
    await session.close();
    assert.match(seen, /haiku about pelicans/);
  });
}

const GUARDRAIL = { identifier: "gr-abc123", version: "DRAFT" };
const CONVERSE_REQUEST = { modelId: FAUX_MODEL, messages: [{ role: "user", content: [{ text: "hello" }] }] };

async function sentRequest(
  provider: PiProviderConfig,
  piProvider: string,
  payload: Record<string, unknown>,
): Promise<unknown> {
  const request = sendingRequest(payload);
  const pi = piHarnessOn([request.step], { provider, piProvider });
  const session = await pi.harness.open(openOptions(pi.projectDir));
  session.send("hello");
  await readTurns(session, 1);
  await session.close();
  assert.equal(request.sent.length, 1);
  return request.sent[0];
}

test("PiHarness: a Bedrock request carries the configured guardrail, though the session runs with extensions disabled", async () => {
  const sent = await sentRequest(
    { type: "bedrock", model: FAUX_MODEL, guardrail: GUARDRAIL },
    "amazon-bedrock",
    CONVERSE_REQUEST,
  );
  assert.deepEqual(sent, {
    ...CONVERSE_REQUEST,
    guardrailConfig: { guardrailIdentifier: "gr-abc123", guardrailVersion: "DRAFT" },
  });
});

test("PiHarness: a request for a non-Bedrock model carries no guardrail", async () => {
  const request = { model: FAUX_MODEL, messages: [{ role: "user", content: "hello" }] };
  const sent = await sentRequest({ type: "anthropic", model: FAUX_MODEL, guardrail: GUARDRAIL }, "anthropic", request);
  assert.deepEqual(sent, request);
});

test("PiHarness: with no guardrail configured, a Bedrock request is sent unchanged", async () => {
  const sent = await sentRequest({ type: "bedrock", model: FAUX_MODEL }, "amazon-bedrock", CONVERSE_REQUEST);
  assert.deepEqual(sent, CONVERSE_REQUEST);
});

const RENEW = ["aws", "sso", "login", "--profile", "dev"];

function counting(steps: FauxResponseStep[]): { steps: FauxResponseStep[]; calls: () => number } {
  let calls = 0;
  return {
    steps: steps.map((step): FauxResponseStep => (context, options, state, model) => {
      calls++;
      return typeof step === "function" ? step(context, options, state, model) : step;
    }),
    calls: () => calls,
  };
}

function onBedrock(
  steps: FauxResponseStep[],
  options: Parameters<typeof piHarnessOn>[1] & { awsAuthRefresh?: string[] } = {},
) {
  const { awsAuthRefresh = RENEW, ...rest } = options;
  return piHarnessOn(steps, {
    piProvider: "amazon-bedrock",
    provider: { type: "bedrock", model: FAUX_MODEL, awsAuthRefresh },
    ...rest,
  });
}

async function oneTurn(pi: ReturnType<typeof piHarnessOn>): Promise<HarnessEvent[]> {
  const session = await pi.harness.open(openOptions(pi.projectDir));
  session.send("hello");
  const events = await readTurns(session, 1);
  await session.close();
  return events;
}

function ending(events: HarnessEvent[]): unknown {
  const ended = events.find((e) => e.type === "turn_ended");
  return ended && withoutDurations([ended])[0];
}

test("PiHarness: a Bedrock call refused for expired credentials runs the refresh command once and is resent", async () => {
  const model = counting([failingWith(EXPIRED_TOKEN), fauxAssistantMessage("renewed")]);
  const command = scriptedCommand();
  const events = await oneTurn(onBedrock(model.steps, { runCommand: command.run }));
  assert.deepEqual(command.runs.map((r) => r.argv), [RENEW]);
  assert.ok(command.runs[0]!.timeoutMs > 0);
  assert.equal(model.calls(), 2);
  assert.ok(events.some((e) => e.type === "assistant_text" && e.text === "renewed"));
  assert.deepEqual(ending(events), { type: "turn_ended", outcome: "success" });
});

test("PiHarness: an expiry is recognised by the ExpiredToken error name Bedrock reports, whatever the message says", async () => {
  const model = counting([failingWith("403: forbidden", "ExpiredTokenException"), fauxAssistantMessage("renewed")]);
  const command = scriptedCommand();
  const events = await oneTurn(onBedrock(model.steps, { runCommand: command.run }));
  assert.equal(command.runs.length, 1);
  assert.deepEqual(ending(events), { type: "turn_ended", outcome: "success" });
});

test("PiHarness: an expiry is recognised by the ExpiredToken wording when Bedrock reports no error name", async () => {
  for (const message of ["ExpiredToken: token gone", "The security token included in the request is expired"]) {
    const command = scriptedCommand();
    const events = await oneTurn(onBedrock([failingWith(message), fauxAssistantMessage("renewed")], { runCommand: command.run }));
    assert.equal(command.runs.length, 1, message);
    assert.deepEqual(ending(events), { type: "turn_ended", outcome: "success" });
  }
});

test("PiHarness: a resent call that expires again surfaces its error, and the command is not run a second time", async () => {
  const model = counting([failingWith(EXPIRED_TOKEN), failingWith(`${EXPIRED_TOKEN} again`), fauxAssistantMessage("never")]);
  const command = scriptedCommand();
  const events = await oneTurn(onBedrock(model.steps, { runCommand: command.run }));
  assert.equal(command.runs.length, 1);
  assert.equal(model.calls(), 2);
  assert.deepEqual(ending(events), { type: "turn_ended", outcome: "error", errors: [`${EXPIRED_TOKEN} again`] });
});

test("PiHarness: a refresh command that exits non-zero surfaces the original error and logs why, credentials redacted", async (t) => {
  const logged = t.mock.method(console, "error", () => undefined);
  const model = counting([failingWith(EXPIRED_TOKEN), fauxAssistantMessage("never")]);
  const stderr = `${"noise\n".repeat(2000)}aws_session_token=FQoGZXIvYXdzEJr secret AKIAABCDEFGHIJKLMNOP\nsign-in failed\n`;
  const command = scriptedCommand([{ exitCode: 2, stderr }]);
  let clock = 1_000;
  const events = await oneTurn(
    onBedrock(model.steps, {
      runCommand: async (argv, options) => {
        clock += 4_000;
        return command.run(argv, options);
      },
      now: () => clock,
    }),
  );
  assert.equal(model.calls(), 1);
  assert.deepEqual(ending(events), { type: "turn_ended", outcome: "error", errors: [EXPIRED_TOKEN] });
  const lines = logged.mock.calls.map((c) => c.arguments.join(" ")).filter((l) => l.includes("awsAuthRefresh"));
  assert.equal(lines.length, 1);
  const [line] = lines as [string];
  assert.match(line, /exited with status 2 after 4000ms/);
  assert.match(line, /sign-in failed/);
  assert.doesNotMatch(line, /FQoGZXIvYXdzEJr|AKIAABCDEFGHIJKLMNOP/);
  assert.ok(line.length < 3_000);
});

test("PiHarness: an error that isn't credential expiry never runs the refresh command", async () => {
  const command = scriptedCommand();
  const events = await oneTurn(
    onBedrock([failingWith("AccessDeniedException: not authorized", "AccessDeniedException")], { runCommand: command.run }),
  );
  assert.equal(command.runs.length, 0);
  assert.deepEqual(ending(events), {
    type: "turn_ended",
    outcome: "error",
    errors: ["AccessDeniedException: not authorized"],
  });
});

test("PiHarness: an expiry after the model has started answering is not resent", async () => {
  const command = scriptedCommand();
  const partial: FauxResponseStep = () => fauxAssistantMessage("half an answer", { stopReason: "error", errorMessage: EXPIRED_TOKEN });
  const events = await oneTurn(onBedrock([partial, fauxAssistantMessage("never")], { runCommand: command.run }));
  assert.equal(command.runs.length, 0);
  assert.deepEqual(ending(events), { type: "turn_ended", outcome: "error", errors: [EXPIRED_TOKEN] });
});

test("PiHarness: an expiry on a model that isn't on Bedrock never runs the refresh command", async () => {
  const command = scriptedCommand();
  const pi = piHarnessOn([failingWith(EXPIRED_TOKEN)], {
    provider: { type: "anthropic", model: FAUX_MODEL, awsAuthRefresh: RENEW },
    runCommand: command.run,
  });
  const events = await oneTurn(pi);
  assert.equal(command.runs.length, 0);
  assert.deepEqual(ending(events), { type: "turn_ended", outcome: "error", errors: [EXPIRED_TOKEN] });
});

test("PiHarness: the refresh command's output never reaches the emitted events or the log", async (t) => {
  const logged = [t.mock.method(console, "error", () => undefined), t.mock.method(console, "log", () => undefined)];
  const script = "console.log('STDOUT-6f1c'); console.error('STDERR-9a2e')";
  for (const exit of [0, 1]) {
    const events = await oneTurn(
      onBedrock([failingWith(EXPIRED_TOKEN), fauxAssistantMessage("renewed")], {
        awsAuthRefresh: [process.execPath, "-e", `${script}; process.exit(${exit})`],
      }),
    );
    assert.doesNotMatch(JSON.stringify(events), /STDOUT-6f1c|STDERR-9a2e/);
  }
  const output = logged.flatMap((m) => m.mock.calls.map((c) => c.arguments.join(" "))).join("\n");
  assert.doesNotMatch(output, /STDOUT-6f1c/);
  assert.match(output, /STDERR-9a2e/);
});

test("PiHarness: the refresh command runs with no shell, so its arguments reach it verbatim", async () => {
  const result = await runCommand(
    [process.execPath, "-e", "process.stderr.write(process.argv[1]); process.exit(3)", "$HOME; echo hi"],
    { timeoutMs: 10_000 },
  );
  assert.deepEqual(result, { exitCode: 3, signal: null, stderr: "$HOME; echo hi" });
});

test("PiHarness: a refresh command that outlives its timeout is killed", async () => {
  const started = Date.now();
  const result = await runCommand([process.execPath, "-e", "setTimeout(() => {}, 60_000)"], { timeoutMs: 200 });
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, "SIGTERM");
  assert.ok(Date.now() - started < 10_000);
});

test("PiHarness: a refresh command that can't be started reports why instead of throwing", async () => {
  const result = await runCommand(["/nonexistent/aws-sign-in"], { timeoutMs: 10_000 });
  assert.equal(result.exitCode, null);
  assert.match(result.stderr, /ENOENT/);
});

async function turnsInOrder(pi: ReturnType<typeof piHarnessOn>, count: number): Promise<unknown[]> {
  const session = await pi.harness.open(openOptions(pi.projectDir));
  const it = session.events[Symbol.asyncIterator]();
  const endings: unknown[] = [];
  while (endings.length < count) {
    session.send(`command ${endings.length + 1}`);
    for (;;) {
      const next = await it.next();
      if (next.done) throw new Error("event stream ended");
      if (next.value.type === "turn_ended") {
        endings.push(withoutDurations([next.value])[0]);
        break;
      }
    }
  }
  await session.close();
  return endings;
}

function manualClock(): { now: () => number; advance: (ms: number) => void } {
  let time = 1_000_000;
  return { now: () => time, advance: (ms) => (time += ms) };
}

function advancingFirst(advance: () => void, step: FauxResponseStep): FauxResponseStep {
  return (context, options, state, model) => {
    advance();
    return typeof step === "function" ? step(context, options, state, model) : step;
  };
}

const SUCCEEDED = { type: "turn_ended", outcome: "success" };
const EXPIRED = { type: "turn_ended", outcome: "error", errors: [EXPIRED_TOKEN] };

test("PiHarness: after a failed refresh, an expiry inside the cooldown surfaces its error without running the command", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const clock = manualClock();
  const command = scriptedCommand([{ exitCode: 1 }], () => clock.advance(4_000));
  const endings = await turnsInOrder(
    onBedrock(
      [failingWith(EXPIRED_TOKEN), advancingFirst(() => clock.advance(RENEWAL_COOLDOWN_MS - 1), failingWith(EXPIRED_TOKEN))],
      { runCommand: command.run, now: clock.now },
    ),
    2,
  );
  assert.equal(command.runs.length, 1);
  assert.deepEqual(endings, [EXPIRED, EXPIRED]);
});

test("PiHarness: an expiry inside the cooldown after a successful refresh is resent without running the command", async () => {
  const clock = manualClock();
  const command = scriptedCommand([], () => clock.advance(4_000));
  const endings = await turnsInOrder(
    onBedrock(
      [
        failingWith(EXPIRED_TOKEN),
        fauxAssistantMessage("renewed"),
        advancingFirst(() => clock.advance(RENEWAL_COOLDOWN_MS - 1), failingWith(EXPIRED_TOKEN)),
        fauxAssistantMessage("resent on the renewed credentials"),
      ],
      { runCommand: command.run, now: clock.now },
    ),
    2,
  );
  assert.equal(command.runs.length, 1);
  assert.deepEqual(endings, [SUCCEEDED, SUCCEEDED]);
});

test("PiHarness: a call resent inside the cooldown after a successful refresh that expires again surfaces its error", async () => {
  const clock = manualClock();
  const command = scriptedCommand([], () => clock.advance(4_000));
  const endings = await turnsInOrder(
    onBedrock(
      [
        failingWith(EXPIRED_TOKEN),
        fauxAssistantMessage("renewed"),
        advancingFirst(() => clock.advance(1_000), failingWith(EXPIRED_TOKEN)),
        failingWith(`${EXPIRED_TOKEN} again`),
        fauxAssistantMessage("never"),
      ],
      { runCommand: command.run, now: clock.now },
    ),
    2,
  );
  assert.equal(command.runs.length, 1);
  assert.deepEqual(endings, [SUCCEEDED, { type: "turn_ended", outcome: "error", errors: [`${EXPIRED_TOKEN} again`] }]);
});

test("PiHarness: once the cooldown after a successful refresh has passed, an expiry runs the command again", async () => {
  const clock = manualClock();
  const command = scriptedCommand([], () => clock.advance(4_000));
  const endings = await turnsInOrder(
    onBedrock(
      [
        failingWith(EXPIRED_TOKEN),
        fauxAssistantMessage("renewed"),
        advancingFirst(() => clock.advance(RENEWAL_COOLDOWN_MS), failingWith(EXPIRED_TOKEN)),
        fauxAssistantMessage("renewed again"),
      ],
      { runCommand: command.run, now: clock.now },
    ),
    2,
  );
  assert.equal(command.runs.length, 2);
  assert.deepEqual(endings, [SUCCEEDED, SUCCEEDED]);
});

test("PiHarness: once the cooldown has passed, an expiry runs the refresh command again", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const clock = manualClock();
  const command = scriptedCommand([{ exitCode: 1 }], () => clock.advance(4_000));
  const endings = await turnsInOrder(
    onBedrock(
      [
        failingWith(EXPIRED_TOKEN),
        advancingFirst(() => clock.advance(RENEWAL_COOLDOWN_MS), failingWith(EXPIRED_TOKEN)),
        fauxAssistantMessage("renewed"),
      ],
      { runCommand: command.run, now: clock.now },
    ),
    2,
  );
  assert.equal(command.runs.length, 2);
  assert.deepEqual(endings, [EXPIRED, SUCCEEDED]);
});

test("PiHarness: a refresh runner that throws does not leave a later expiry waiting on it", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const clock = manualClock();
  let runs = 0;
  const endings = await turnsInOrder(
    onBedrock(
      [
        failingWith(EXPIRED_TOKEN),
        advancingFirst(() => clock.advance(RENEWAL_COOLDOWN_MS), failingWith(EXPIRED_TOKEN)),
        fauxAssistantMessage("renewed"),
      ],
      {
        runCommand: async () => {
          if (++runs === 1) throw new Error("spawn exploded");
          return { exitCode: 0, signal: null, stderr: "" };
        },
        now: clock.now,
      },
    ),
    2,
  );
  assert.equal(runs, 2);
  assert.deepEqual(endings, [EXPIRED, SUCCEEDED]);
});

const BEDROCK_MODEL = { provider: "amazon-bedrock", id: FAUX_MODEL } as Parameters<ModelRuntime["streamSimple"]>[0];
const NO_CONTEXT = { messages: [] } as Parameters<ModelRuntime["streamSimple"]>[1];

function onBedrockModel(text: string, stopReason: "stop" | "error" = "stop"): AssistantMessage {
  return {
    ...fauxAssistantMessage(stopReason === "error" ? [] : text, {
      stopReason,
      ...(stopReason === "error" ? { errorMessage: text } : {}),
    }),
    provider: "amazon-bedrock",
  };
}

function scriptedRuntime(replies: AssistantMessage[]): Pick<ModelRuntime, "streamSimple"> & { calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    streamSimple: () => {
      const reply = replies[calls++]!;
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push(
          reply.stopReason === "error"
            ? { type: "error", reason: "error", error: reply }
            : { type: "done", reason: "stop", message: reply },
        );
        stream.end(reply);
      });
      return stream;
    },
  };
}

function heldUntilAsked(times: number, result: number) {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => (release = resolve));
  const command = scriptedCommand([{ exitCode: result }]);
  const renewal = new CredentialRenewal(RENEW, {
    run: async (argv, options) => {
      await released;
      return command.run(argv, options);
    },
    now: Date.now,
    reload: async () => undefined,
  });
  const renew = renewal.renew.bind(renewal);
  let asked = 0;
  renewal.renew = () => {
    if (++asked === times) release();
    return renew();
  };
  return { renewal, command, asked: () => asked };
}

test("PiHarness: three Bedrock calls that expire together share one run of the refresh command, and each is resent once", async () => {
  const runtime = scriptedRuntime([
    ...[1, 2, 3].map(() => onBedrockModel(EXPIRED_TOKEN, "error")),
    ...[1, 2, 3].map((n) => onBedrockModel(`renewed ${n}`)),
  ]);
  const { renewal, command, asked } = heldUntilAsked(3, 0);
  renewExpiredCredentials(runtime, renewal);
  const results = await Promise.all([1, 2, 3].map(() => runtime.streamSimple(BEDROCK_MODEL, NO_CONTEXT).result()));
  assert.equal(asked(), 3);
  assert.equal(command.runs.length, 1);
  assert.equal(runtime.calls(), 6);
  assert.deepEqual(results.map((r) => r.stopReason).sort(), ["stop", "stop", "stop"]);
});

test("PiHarness: three Bedrock calls sharing a refresh that fails each surface their original error", async (t) => {
  t.mock.method(console, "error", () => undefined);
  const runtime = scriptedRuntime([1, 2, 3].map(() => onBedrockModel(EXPIRED_TOKEN, "error")));
  const { renewal, command } = heldUntilAsked(3, 1);
  renewExpiredCredentials(runtime, renewal);
  const results = await Promise.all([1, 2, 3].map(() => runtime.streamSimple(BEDROCK_MODEL, NO_CONTEXT).result()));
  assert.equal(command.runs.length, 1);
  assert.equal(runtime.calls(), 3);
  assert.deepEqual(results.map((r) => r.errorMessage), [EXPIRED_TOKEN, EXPIRED_TOKEN, EXPIRED_TOKEN]);
});
