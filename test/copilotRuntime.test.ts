import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { chooseRuntime, clearConversation, exactSessionConfig, resolveModelSettings, sdkSessionConfig, startCopilotRuntime, startV1, v2SessionOptions } from "../src/harness/copilot/runtime.ts";
import type { CopilotClient, CurrentModel } from "@github/copilot-sdk";

function binDirWithCopilot(): string {
  const dir = mkdtempSync(join(tmpdir(), "crc-copilot-bin-"));
  const path = join(dir, "copilot");
  writeFileSync(path, "#!/bin/sh\n");
  chmodSync(path, 0o755);
  return dir;
}

test("with no token, the connector runs the installed copilot CLI found on the PATH", () => {
  const bin = binDirWithCopilot();
  assert.deepEqual(chooseRuntime({ type: "copilot", model: "auto" }, { PATH: `/nowhere:${bin}` }), {
    kind: "installed",
    path: join(bin, "copilot"),
  });
});

test("a configured cliPath is used instead of the PATH", () => {
  assert.deepEqual(
    chooseRuntime({ type: "copilot", model: "auto", cliPath: "/opt/copilot/bin/copilot" }, { PATH: "" }),
    { kind: "installed", path: "/opt/copilot/bin/copilot" },
  );
});

test("with COPILOT_GITHUB_TOKEN set, the connector runs the bundled runtime on that token", () => {
  assert.deepEqual(
    chooseRuntime({ type: "copilot", model: "auto" }, { PATH: "", COPILOT_GITHUB_TOKEN: "github_pat_x" }),
    { kind: "bundled", token: "github_pat_x" },
  );
});

test("with no token and no copilot on the PATH, startup says how to fix it", () => {
  assert.throws(
    () => chooseRuntime({ type: "copilot", model: "auto" }, { PATH: "/nowhere" }),
    /Can't find the 'copilot' executable.*provider\.cliPath/s,
  );
});

test("a session asks its questions as a single question with choices, and declines JSON-schema forms", async () => {
  const config = sdkSessionConfig({
    model: "auto",
    workingDirectory: "/p",
    onPermissionRequest: () => ({ kind: "approve-once" }),
    onUserInputRequest: async () => ({ answer: "x", wasFreeform: false }),
  });
  assert.equal(config.askUserVariant, "legacy");
  assert.equal(typeof config.onUserInputRequest, "function");
  assert.deepEqual(await config.onElicitationRequest(), { action: "decline" });
  assert.equal(config.enableConfigDiscovery, true, "the project's Skills load");
});

test("a session hands Copilot the connector's own tools, and none when there are none", () => {
  const base = {
    model: "auto",
    workingDirectory: "/p",
    onPermissionRequest: () => ({ kind: "approve-once" as const }),
    onUserInputRequest: async () => ({ answer: "x", wasFreeform: false }),
  };
  const tools = [{ name: "show_image", handler: () => "ok" }];
  assert.deepEqual(sdkSessionConfig({ ...base, tools }).tools, tools);
  assert.equal("tools" in sdkSessionConfig(base), false);
});

test("a session's system message reaches Copilot as given, and is absent when there is none", () => {
  const base = {
    model: "auto",
    workingDirectory: "/p",
    onPermissionRequest: () => ({ kind: "approve-once" as const }),
    onUserInputRequest: async () => ({ answer: "x", wasFreeform: false }),
  };
  const systemMessage = { mode: "append" as const, content: "notes" };
  assert.deepEqual(sdkSessionConfig({ ...base, systemMessage }).systemMessage, systemMessage);
  assert.equal("systemMessage" in sdkSessionConfig(base), false);
});

test("saved effort is passed only when the model lists that level", () => {
  const model = { supportedReasoningEfforts: ["low", "high"] as ("low" | "high")[] };
  assert.deepEqual(resolveModelSettings({ effortLevel: "high" }, model), { reasoningEffort: "high" });
  assert.deepEqual(resolveModelSettings({ effortLevel: "max" }, model), {});
  assert.deepEqual(resolveModelSettings({ effortLevel: "high" }, {}), {}, "auto lists none, and refuses one");
  assert.deepEqual(resolveModelSettings({ effortLevel: "high" }, undefined), {});
  assert.deepEqual(resolveModelSettings({ effortLevel: null }, model), {}, "unset settings come back null");
});

test("a saved context tier is passed when it is one Copilot knows", () => {
  assert.deepEqual(resolveModelSettings({ contextTier: "long_context" }, undefined), { contextTier: "long_context" });
  assert.deepEqual(resolveModelSettings({ contextTier: "huge" }, undefined), {});
  assert.deepEqual(resolveModelSettings({ contextTier: null }, undefined), {});
});

test("a session config carries effort and tier only when there are some", () => {
  const base = {
    model: "m",
    workingDirectory: "/p",
    onPermissionRequest: () => ({ kind: "approve-once" as const }),
    onUserInputRequest: async () => ({ answer: "x", wasFreeform: false }),
  };
  const config = sdkSessionConfig({ ...base, reasoningEffort: "low", contextTier: "long_context" });
  assert.equal(config.reasoningEffort, "low");
  assert.equal(config.contextTier, "long_context");
  assert.equal("reasoningEffort" in sdkSessionConfig(base), false);
  assert.equal("contextTier" in sdkSessionConfig(base), false);
});

/**
 * A Copilot session that holds `events` and answers a rewind with `outcome`,
 * keeping the rewinds and model switches asked of it. It starts on `model`;
 * a rewind puts it back on `modelAfterRewind`, as Copilot does to a model
 * chosen after the point rewound to.
 */
function rewindableSession(
  events: { id: string; type: string }[],
  outcome: { outcome: string; eventsRemoved?: number; error?: string } = { outcome: "success", eventsRemoved: 4 },
  options: { model?: CurrentModel; modelAfterRewind?: CurrentModel; switchFails?: string } = {},
) {
  const { model = { modelId: "auto" }, modelAfterRewind = model, switchFails } = options;
  const rewinds: unknown[] = [];
  const switches: unknown[] = [];
  let current = model;
  return {
    rewinds,
    switches,
    getEvents: async () => events,
    rpc: {
      history: {
        rewind: async (params: unknown) => {
          rewinds.push(params);
          if (outcome.eventsRemoved !== undefined) current = modelAfterRewind;
          return outcome;
        },
      },
      model: {
        getCurrent: async () => current,
        switchTo: async (params: { modelId: string } & CurrentModel) => {
          if (switchFails) throw new Error(switchFails);
          switches.push(params);
          current = params;
          return { modelId: params.modelId };
        },
      },
    },
  };
}

test("clearing a Conversation rewinds it to before its first message, leaving files alone", async () => {
  const session = rewindableSession([
    { id: "start", type: "session.start" },
    { id: "first", type: "user.message" },
    { id: "reply", type: "assistant.message" },
    { id: "second", type: "user.message" },
  ]);
  await clearConversation(session);
  assert.deepEqual(session.rewinds, [{ eventId: "first", mode: "conversation" }]);
});

test("clearing a Conversation with nothing said yet has nothing to rewind", async () => {
  const session = rewindableSession([{ id: "start", type: "session.start" }]);
  await clearConversation(session);
  assert.deepEqual(session.rewinds, []);
});

test("clearing a Conversation fails with Copilot's reason when the rewind removes nothing", async () => {
  const busy = rewindableSession([{ id: "first", type: "user.message" }], { outcome: "session-busy" });
  await assert.rejects(clearConversation(busy), /session-busy/);
  const failed = rewindableSession([{ id: "first", type: "user.message" }], {
    outcome: "truncation-failed",
    error: "journal is read-only",
  });
  await assert.rejects(clearConversation(failed), /journal is read-only/);
});

test("clearing a Conversation keeps the model, effort and context tier it was on", async () => {
  const opus: CurrentModel = { modelId: "claude-opus-5.5", reasoningEffort: "high", contextTier: "long_context" };
  const session = rewindableSession([{ id: "first", type: "user.message" }], undefined, {
    model: opus,
    modelAfterRewind: { modelId: "auto" },
  });
  await clearConversation(session);
  assert.deepEqual(await session.rpc.model.getCurrent(), opus);
});

test("clearing a Conversation whose model the rewind left alone switches nothing", async () => {
  const session = rewindableSession([{ id: "first", type: "user.message" }], undefined, {
    model: { modelId: "claude-opus-5.5", reasoningEffort: "high" },
  });
  await clearConversation(session);
  assert.deepEqual(session.switches, []);
});

test("clearing a Conversation that can't be put back on its model says it was cleared all the same", async () => {
  const session = rewindableSession([{ id: "first", type: "user.message" }], undefined, {
    model: { modelId: "claude-opus-5.5" },
    modelAfterRewind: { modelId: "auto" },
    switchFails: "model not available",
  });
  await assert.rejects(clearConversation(session), /cleared.*claude-opus-5\.5.*model not available/);
});

test("a server that needs a sign-in is reported as such, even when Copilot gives an error with it", async () => {
  const servers = [
    { name: "locked", status: "needs-auth", error: "401 from the server" },
    { name: "gone", status: "failed", error: "refused" },
    { name: "fine", status: "connected" },
  ];
  const session = { rpc: { options: { update: async () => ({}) }, mcp: { list: async () => ({ servers }) } } };
  const client = { start: async () => undefined, rpc: { user: { settings: { get: async () => ({ settings: {} }) } } }, createSession: async () => session };
  const opened = await (await startV1(client as unknown as CopilotClient)).createSession({
    model: "auto",
    workingDirectory: "/p",
    onPermissionRequest: () => ({ kind: "approve-once" }),
    onUserInputRequest: async () => ({ answer: "x", wasFreeform: false }),
  });
  assert.deepEqual(await opened.finishSetup(["locked", "gone", "fine"], true), [
    { name: "locked", reason: "needs sign-in" },
    { name: "gone", reason: "refused" },
  ]);
});

/** A `copilot` that reports `protocol`, or exits at once when that is undefined, and logs each start. */
function fakeCli(protocol: number | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "crc-copilot-fake-"));
  const cliPath = join(dir, "copilot");
  const log = join(dir, "starts");
  writeFileSync(
    cliPath,
    `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(log)}, "start\\n");
const protocolVersion = ${protocol};
if (protocolVersion === undefined) process.exit(3);
let input = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const end = input.indexOf("\\r\\n\\r\\n");
    if (end < 0) return;
    const length = Number(/Content-Length: (\\d+)/i.exec(input.subarray(0, end).toString())[1]);
    if (input.length < end + 4 + length) return;
    const { id } = JSON.parse(input.subarray(end + 4, end + 4 + length).toString());
    input = input.subarray(end + 4 + length);
    if (id === undefined) continue;
    const reply = JSON.stringify({ jsonrpc: "2.0", id, result: { ok: true, protocolVersion, version: "0.0.0", isAuthenticated: true } });
    process.stdout.write("Content-Length: " + Buffer.byteLength(reply) + "\\r\\n\\r\\n" + reply);
  }
});
process.stdin.on("end", () => process.exit(0));
`,
  );
  chmodSync(cliPath, 0o755);
  const starts = () => (existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n").length : 0);
  return { provider: { type: "copilot" as const, model: "auto", cliPath }, starts };
}

const NO_TOKEN = { ...process.env, COPILOT_GITHUB_TOKEN: undefined };

test("a CLI on protocol 3 is driven at the first attempt", async () => {
  const { provider, starts } = fakeCli(3);
  const runtime = await startCopilotRuntime(provider, NO_TOKEN);
  assert.equal((await runtime.authStatus()).isAuthenticated, true);
  await runtime.stop();
  assert.equal(starts(), 1);
});

test("a CLI on protocol 4 is started again on the SDK that speaks it", async () => {
  const { provider, starts } = fakeCli(4);
  const runtime = await startCopilotRuntime(provider, NO_TOKEN);
  assert.equal((await runtime.authStatus()).isAuthenticated, true);
  await runtime.stop();
  assert.equal(starts(), 2);
});

test("a CLI too old for either SDK, or one that won't start, is not tried again", async () => {
  const old = fakeCli(2);
  await assert.rejects(startCopilotRuntime(old.provider, NO_TOKEN), /supports versions 3-3, but server reports version 2/);
  assert.equal(old.starts(), 1);
  const broken = fakeCli(undefined);
  await assert.rejects(startCopilotRuntime(broken.provider, NO_TOKEN));
  assert.equal(broken.starts(), 1);
});

test("a CLI newer than both SDKs fails with the newer SDK's reason", async () => {
  const { provider } = fakeCli(5);
  await assert.rejects(startCopilotRuntime(provider, NO_TOKEN), /supports versions 4-4, but server reports version 5/);
});

test("the token path stays on the bundled runtime's own SDK, whatever protocol it meets", async () => {
  const { provider, starts } = fakeCli(4);
  const env = { ...process.env, COPILOT_GITHUB_TOKEN: "github_pat_x", COPILOT_CLI_PATH: provider.cliPath };
  await assert.rejects(startCopilotRuntime({ type: "copilot", model: "auto" }, env), /supports versions 3-3, but server reports version 4/);
  assert.equal(starts(), 1);
});

test("v2 takes the whole session configuration, in groups of its own", () => {
  const onPermissionRequest = () => ({ kind: "approve-once" as const });
  const flat = {
    ...sdkSessionConfig({
      model: "m",
      workingDirectory: "/p",
      onPermissionRequest,
      onUserInputRequest: async () => ({ answer: "x", wasFreeform: false }),
      tools: [{ name: "show_image", handler: () => "ok" }],
      systemMessage: { mode: "append", content: "notes" },
      reasoningEffort: "low",
      contextTier: "long_context",
    }),
    ...exactSessionConfig(
      {
        declaredDir: "/d",
        skillDirectories: ["/s"],
        mcpServers: { local: { type: "stdio", command: "x", args: [], tools: ["*"] } },
        builtInSkills: true,
        builtInMcpServers: false,
        declaredAgents: [],
        projectFolders: [],
      },
      [{ name: "helper", prompt: "p" }],
    ),
    disabledMcpServers: ["stray"],
    commands: [{ name: "clear", handler: () => undefined }],
  };
  assert.deepEqual(v2SessionOptions(flat), {
    clientName: "rc-agent",
    model: "m",
    workingDirectory: "/p",
    enableConfigDiscovery: false,
    systemMessage: flat.systemMessage,
    permissions: { onRequest: onPermissionRequest },
    interaction: {
      askUserVariant: "legacy",
      onUserInputRequest: flat.onUserInputRequest,
      onElicitationRequest: flat.onElicitationRequest,
      commands: flat.commands,
    },
    tools: { definitions: flat.tools },
    inference: { reasoningEffort: "low", contextTier: "long_context" },
    hooks: { enableRepositoryHooks: false },
    skills: { enabled: true, directories: ["/s"] },
    state: { memory: { enabled: false } },
    agents: { definitions: flat.customAgents },
    mcp: { servers: flat.mcpServers, disabledServers: ["stray"] },
  });
});
