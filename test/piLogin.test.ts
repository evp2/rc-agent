import assert from "node:assert/strict";
import { test } from "node:test";

import { lastingLogins, renewalDue, storedLogin } from "./contract/piLogin.ts";

const NOW = 1_800_000_000_000;
const MINUTE = 60_000;
const PROVIDERS = ["anthropic", "github-copilot"];
const oauth = (expires: unknown) => ({ type: "oauth" as const, access: "a", refresh: "r", expires: expires as number });

test("a stored login is used only if Pi wouldn't renew it during the run", () => {
  for (const [expires, usable] of [
    [NOW - MINUTE, false],
    [NOW + 4 * MINUTE, false],
    // Pi renews one with under five minutes left, and a Turn may take three.
    [NOW + 8 * MINUTE, false],
    [NOW + 11 * MINUTE, true],
    [undefined, false],
  ] as const) {
    const found = storedLogin({ anthropic: oauth(expires) }, PROVIDERS, NOW);
    assert.equal("piProvider" in found, usable, String(expires));
    if ("skip" in found) assert.match(found.skip, /anthropic.*run `pi`.*send it a message.*again/);
  }
});

test("another provider's login is used when the first can't be, and an API key never needs renewing", () => {
  const good = oauth(NOW + 60 * MINUTE);
  assert.deepEqual(storedLogin({ anthropic: oauth(NOW), "github-copilot": good }, PROVIDERS, NOW), { piProvider: "github-copilot", credential: good });
  const key = { type: "api_key" as const, key: "k" };
  assert.deepEqual(storedLogin({ anthropic: key }, PROVIDERS, NOW), { piProvider: "anthropic", credential: key });
});

test("only logins that Pi wouldn't renew are handed over, and those left out are named with what to do", () => {
  const good = oauth(NOW + 60 * MINUTE);
  const key = { type: "api_key" as const, key: "k" };
  const logins = { anthropic: oauth(NOW + 8 * MINUTE), "github-copilot": good, openrouter: key, other: oauth(NOW) };
  assert.deepEqual(lastingLogins(logins, NOW), { "github-copilot": good, openrouter: key });
  assert.match(renewalDue(logins, PROVIDERS, NOW)!, /stored for anthropic has expired.*run `pi`/);
  assert.equal(renewalDue({ "github-copilot": good }, PROVIDERS, NOW), undefined);
});

test("with no login stored for a provider the test can use, the reason says how to sign in", () => {
  const found = storedLogin({ openrouter: { type: "api_key", key: "k" } }, PROVIDERS, NOW);
  assert.ok("skip" in found);
  assert.match(found.skip, /no login stored by `pi`.*\/login/);
});
