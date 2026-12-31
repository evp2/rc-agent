import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { RelayClient as RelayClientType } from "../src/relay/client.ts";

// Session creation records the host id under HOME, fixed when the client loads.
process.env.HOME = mkdtempSync(join(tmpdir(), "crc-relay-client-home-"));
const { RelayClient } = await import("../src/relay/client.ts");
const { CONNECTOR_VERSION } = await import("../src/version.ts");

/**
 * Observed in production: a relay request whose connection hangs (no
 * response, no error -- a stuck socket) blocked the connector's single,
 * sequential main loop forever, because nothing bounded the fetch. This
 * proves the bound directly against the real RelayClient, with the global
 * fetch faked to hang exactly that way, rather than against a double that
 * could not have caught this.
 */
test("a hung relay request times out instead of blocking forever", async () => {
  const realFetch = globalThis.fetch;
  // Never resolves or rejects on its own -- the only way out is the signal.
  // The interval stands in for the stuck socket a real hung fetch holds open:
  // `AbortSignal.timeout`'s timer doesn't keep the process alive by itself, so
  // without something that does, Node exits before the timeout ever fires.
  globalThis.fetch = ((_url: string, init?: RequestInit) =>
    new Promise((_resolve, reject) => {
      const openSocket = setInterval(() => undefined, 1000);
      init?.signal?.addEventListener("abort", () => {
        clearInterval(openSocket);
        reject(init.signal!.reason);
      });
    })) as typeof fetch;

  try {
    await assert.rejects(
      RelayClient.resume("http://example.invalid", "sess-1", "secret", 20),
      /timeout/i,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

/**
 * Auto-compact submits through the same endpoint the phone uses, told apart
 * only by this header. A wrong header value would make the relay misattribute
 * the Command to the phone -- exactly the false-liveness bug this header
 * exists to avoid -- so this pins the request shape directly.
 */
test("postCommand marks itself as the connector, not the phone", async () => {
  const realFetch = globalThis.fetch;
  let captured: { url: string; init: RequestInit } | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    captured = { url, init: init! };
    return new Response(JSON.stringify({ seq: "01ABC", created_at: "2026-01-01T00:00:00.000Z" }), {
      status: 200,
    });
  }) as typeof fetch;

  try {
    const client = await RelayClient.resume("http://relay.test", "sess-1", "secret");
    const result = await client.postCommand("/compact");

    assert.equal(result.seq, "01ABC");
    assert.equal(captured?.url, "http://relay.test/sessions/sess-1/commands");
    const headers = captured!.init.headers as Record<string, string>;
    assert.equal(headers["X-Crc-Client"], "connector");
    assert.equal(headers["Authorization"], "Bearer secret");
    assert.deepEqual(JSON.parse(captured!.init.body as string), { text: "/compact" });
  } finally {
    globalThis.fetch = realFetch;
  }
});

/**
 * Pins the whole skills report body against the real RelayClient: the relay
 * double only sees putSkills' arguments, so a stray field on the wire would
 * pass every test that goes through it.
 */
test("putSkills sends exactly the skills, local commands and the connector's version", async () => {
  const realFetch = globalThis.fetch;
  let captured: { url: string; init: RequestInit } | undefined;
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    captured = { url, init: init! };
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  try {
    const client = await RelayClient.resume("http://relay.test", "sess-1", "secret");
    const skill = { name: "grill-me", description: "Interview me", argumentHint: "" };
    await client.putSkills([skill], [], undefined);

    assert.equal(captured?.url, "http://relay.test/sessions/sess-1/skills");
    assert.equal(captured!.init.method, "PUT");
    assert.deepEqual(JSON.parse(captured!.init.body as string), {
      skills: [skill],
      local_commands: [],
      connector_version: CONNECTOR_VERSION,
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a relay that rejects the connector credential fails session creation with a credential error", async () => {
  const realFetch = globalThis.fetch;
  try {
    for (const status of [401, 403]) {
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: "missing or invalid X-Connector-Credential header" }), {
          status,
        })) as typeof fetch;

      await assert.rejects(
        RelayClient.create("https://relay.test", "testCred0001", {
          permissionMode: "bypassPermissions",
          providerType: "anthropic",
          projectDir: "/tmp/project",
        }),
        (e: Error) => {
          assert.match(e.message, /relay rejected 'connectorCredential'/);
          assert.doesNotMatch(e.message, /testCred0001/);
          return true;
        },
      );
    }
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("session creation sends the configured harness, and omits it when none is configured", async () => {
  const realFetch = globalThis.fetch;
  const bodies: Array<Record<string, unknown>> = [];
  try {
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(init.body as string));
      return new Response(
        JSON.stringify({ session_id: "s1", secret: "k", phone_url: "p", netlify_url: "n", control_url: "c" }),
      );
    }) as typeof fetch;
    const input = { permissionMode: "bypassPermissions", providerType: "copilot", projectDir: "/tmp/project" } as const;

    await RelayClient.create("https://relay.test", "testCred0001", { ...input, harness: "copilot" });
    await RelayClient.create("https://relay.test", "testCred0001", input);

    assert.equal(bodies[0].harness, "copilot");
    assert.equal("harness" in bodies[1], false);
  } finally {
    globalThis.fetch = realFetch;
  }
});

/**
 * An Archived file goes to S3 as the signed form's last part, read from disk
 * as it is sent. This drives the real client against a real HTTP server, so
 * the multipart body is the one fetch actually produces.
 */
test("uploadFile posts the signed fields, then the file's bytes as the form's last part", async () => {
  const { createServer } = await import("node:http");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "upload-"));
  const path = join(dir, "app.exe");
  writeFileSync(path, "MZ not really a program");
  let received: { contentType: string; body: Buffer } | undefined;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      received = { contentType: req.headers["content-type"] ?? "", body: Buffer.concat(chunks) };
      res.writeHead(204).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };

  try {
    const client = await withFakeResume();
    await client.uploadFile(
      { fileId: "file-1", url: `http://127.0.0.1:${port}/`, fields: { key: "files/sess-1/file-1", Policy: "p" } },
      path,
      new AbortController().signal,
    );

    const form = await new Response(received!.body, {
      headers: { "content-type": received!.contentType },
    }).formData();
    assert.deepEqual([...form.keys()], ["key", "Policy", "file"]);
    assert.equal(form.get("key"), "files/sess-1/file-1");
    const file = form.get("file") as File;
    assert.equal(file.type, "application/octet-stream");
    assert.equal(await file.text(), "MZ not really a program");
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * A Blob that reads from disk as it is sent stops reading once the file
 * changes under it; one built from bytes read up front would still read the
 * old contents. So a body that still reads after the file changes was
 * buffered whole.
 */
test("uploadFile streams the file from disk rather than reading it whole into memory", async () => {
  const { appendFileSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const dir = mkdtempSync(join(tmpdir(), "upload-"));
  const path = join(dir, "app.exe");
  writeFileSync(path, "MZ not really a program");
  const client = await withFakeResume();
  const realFetch = globalThis.fetch;
  let sent: Blob | undefined;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent = (init.body as FormData).get("file") as Blob;
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  try {
    await client.uploadFile(
      { fileId: "file-1", url: "https://bucket.s3.test/", fields: { key: "files/sess-1/file-1" } },
      path,
      new AbortController().signal,
    );
    appendFileSync(path, " that grew");

    await assert.rejects(sent!.text(), { name: "NotReadableError" });
  } finally {
    globalThis.fetch = realFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A RelayClient resumed against a relay faked just long enough to construct it. */
async function withFakeResume(): Promise<RelayClientType> {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response("{}", { status: 200 })) as typeof fetch;
  try {
    return await RelayClient.resume("http://relay.test", "sess-1", "secret");
  } finally {
    globalThis.fetch = realFetch;
  }
}

async function withRelayAnswering(
  respond: (url: string, init: RequestInit) => Response,
  run: (client: RelayClientType, calls: { url: string; init: RequestInit }[]) => Promise<void>,
): Promise<void> {
  const client = await withFakeResume();
  const realFetch = globalThis.fetch;
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init: init! });
    return respond(url, init!);
  }) as typeof fetch;
  try {
    await run(client, calls);
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("listSiblings asks with the session secret and returns each sibling's four fields", async () => {
  const siblings = [{ session_id: "s2", project_dir: "/work/connector", harness: "pi", name: "connector" }];
  await withRelayAnswering(
    () => new Response(JSON.stringify({ siblings }), { status: 200 }),
    async (client, calls) => {
      assert.deepEqual(await client.listSiblings(), siblings);
      assert.equal(calls[0].url, "http://relay.test/sessions/sess-1/siblings");
      assert.equal((calls[0].init.headers as Record<string, string>)["Authorization"], "Bearer secret");
    },
  );
});

test("sendDispatch posts the target and text under the session secret and reports it held", async () => {
  await withRelayAnswering(
    () => new Response(JSON.stringify({ state: "held" }), { status: 200 }),
    async (client, calls) => {
      assert.deepEqual(await client.sendDispatch("s2", "run the migration"), { held: true });
      assert.equal(calls[0].url, "http://relay.test/sessions/sess-1/dispatches");
      assert.equal(calls[0].init.method, "POST");
      assert.equal((calls[0].init.headers as Record<string, string>)["Authorization"], "Bearer secret");
      assert.deepEqual(JSON.parse(calls[0].init.body as string), { to: "s2", text: "run the migration" });
    },
  );
});

test("sendDispatch tells the relay when the sending Turn was started by a Dispatch", async () => {
  await withRelayAnswering(
    () => new Response(JSON.stringify({ error: "nope", reason: "from_dispatch_turn" }), { status: 403 }),
    async (client, calls) => {
      assert.deepEqual(await client.sendDispatch("s2", "x", "dispatch"), {
        held: false,
        reason: "from_dispatch_turn",
        error: "nope",
      });
      assert.deepEqual(JSON.parse(calls[0].init.body as string), { to: "s2", text: "x", turn_source: "dispatch" });
    },
  );
});

for (const status of [403, 404, 410, 413, 429]) {
  test(`sendDispatch returns a ${status} refusal's reason and message instead of throwing`, async () => {
    await withRelayAnswering(
      () => new Response(JSON.stringify({ error: "nope", reason: "some_reason" }), { status }),
      async (client) => {
        assert.deepEqual(await client.sendDispatch("s2", "x"), { held: false, reason: "some_reason", error: "nope" });
      },
    );
  });
}

test("sendDispatch throws SessionEndedError when the sender's own session is gone", async () => {
  await withRelayAnswering(
    () => new Response(JSON.stringify({ error: "session has ended" }), { status: 410 }),
    async (client) => {
      await assert.rejects(client.sendDispatch("s2", "x"), { name: "SessionEndedError" });
    },
  );
});

test("sendDispatch throws on an unexpected failure", async () => {
  await withRelayAnswering(
    () => new Response("boom", { status: 502 }),
    async (client) => {
      await assert.rejects(client.sendDispatch("s2", "x"), /502/);
    },
  );
});

test("a polled Command promoted from a Dispatch carries its sender", async () => {
  const command = {
    seq: "c1",
    text: "do it",
    created_at: "2026-01-01T00:00:00.000Z",
    source: "dispatch",
    dispatched_from_session: "s2",
    dispatched_from_project_dir: "/work/relay",
  };
  await withRelayAnswering(
    () => new Response(JSON.stringify({ commands: [command] }), { status: 200 }),
    async (client) => {
      assert.deepEqual(await client.pollCommands(), [command]);
    },
  );
});
