# Verify an install

Run every step in order. Each one has a pass/fail check; fix a failing
check and re-run it before moving to the next step.

## Step 1 — Node.js version

```bash
node --version
```

**Pass:** printed version is `v22.19` or higher.
**Fail:** install Node.js 22.19+ before continuing. Do not proceed with an older version.

**Running Node 24 in cluster:** set `NODE_USE_ENV_PROXY=1` in the environment
now, before any later step talks to the relay. Without it, cluster's proxy
setup makes those requests come back `HTTP 403`.

## Step 2 — Provider CLI installed and on PATH

Determine the provider type from `connector.config.json` (or ask the user if the
file doesn't exist yet). Steps 2 and 3 depend on it.

- **`anthropic`** — the Agent SDK runs its own bundled copy of Claude Code, but
  that copy uses the login the `claude` CLI stores, so the CLI is needed to log in:
  ```bash
  which claude && claude --version
  ```
  **Fail:** install it with `npm install -g @anthropic-ai/claude-code`, then re-check.
- **`bedrock`** — no CLI needed; skip to Step 3.
- **`copilot`** — the connector runs the installed Copilot CLI by default:
  ```bash
  which copilot && copilot --version
  ```
  **Fail:** install it with `npm install -g @github/copilot`, then re-check. (Not
  needed if the machine will use `COPILOT_GITHUB_TOKEN` — see Step 3.)

**Pass:** the commands for this provider succeed and print output.

## Step 3 — Provider authenticated

- **`provider.type: "anthropic"`** — run:
  ```bash
  claude auth status
  ```
  Check that `"loggedIn": true` appears in the output.

  If not logged in, choose the right method for this machine:
  - **Desktop / machine with a browser:** `claude login` (opens browser OAuth)
  - **Headless VM (no browser):** `claude setup-token` — follow the prompts to
    paste a token from https://claude.ai/settings, **or** set
    `ANTHROPIC_API_KEY` in the environment and add
    `"apiKeyEnv": "ANTHROPIC_API_KEY"` to the `provider` block in
    `connector.config.json`.

  Re-run `claude auth status` after authenticating to confirm.

- **`provider.type: "bedrock"`** — run:
  ```bash
  aws sts get-caller-identity
  ```
  **Pass:** returns a JSON object with `Account`, `UserId`, `Arn`.
  **Fail:** ask the user to configure AWS credentials (`aws configure`, `aws sso login`,
  or set `AWS_PROFILE`) before continuing.

- **`provider.type: "copilot"`** — the Copilot CLI has no status command; the
  connector checks the login itself at startup, and `rc-agent start` (Step 11)
  fails before printing a phone URL, with Copilot's own message, if nobody is
  signed in. Make sure one of these is true:
  - **Desktop / machine with a browser:** the user has run `copilot login`.
  - **Headless VM:** `COPILOT_GITHUB_TOKEN` is set in the connector's
    environment. The connector then uses the Copilot SDK's bundled runtime and
    ignores `cliPath`. A classic `ghp_` token is refused by Copilot.

## Step 4 — npm install

```bash
npm install
```

**Pass:** exits 0. Ignore audit warnings.
**Fail:** show the error and stop. Do not proceed with a broken install.

## Step 5 — TypeScript typecheck

```bash
npm run typecheck
```

**Pass:** exits 0 with no output (or only informational lines).
**Fail:** show the TypeScript errors and fix them before continuing.

## Step 6 — Build

```bash
npm run build
```

**Pass:** exits 0, and `dist/index.js` exists, is executable, and starts with
`#!/usr/bin/env node`. Check with:
```bash
head -1 dist/index.js && test -x dist/index.js && echo "executable: yes"
```

**Fail:** show the build error and fix it.

## Step 7 — Config file

Check whether `connector.config.json` exists:

```bash
test -f connector.config.json && echo "exists" || echo "missing"
```

If **missing**: copy the example, then ask the user for the Connector credential
minted for this machine by an operator and set it as `connectorCredential`:
```bash
cp connector.config.example.json connector.config.json
```

The connector refuses to start while `connectorCredential` is empty or is not
a minted credential (exactly 12 letters and digits).

Then confirm or adjust:
- `projectDir` — defaults to `""` which means the connector uses whatever directory
  it is launched from. Set an absolute path here to override. **The connector
  always runs with permissions bypassed, because nobody is at the machine to
  answer a permission prompt and the phone has no way to approve one, so a
  prompted Turn would hang. Point it only at a checkout the user is willing to
  let an agent modify without being asked.**
- `provider` — already set to `{"type":"anthropic"}`; change to the [Bedrock](../README.md#bedrock) or [Copilot](../README.md#copilot) shape if needed
- `inactivityCompact` — off unless added. Set `{"afterMinutes":30}` to have the connector submit
  its own `/compact` after 30 minutes with no real Command completing (5 minutes minimum).
- `harnessSetup` — off unless added. Declares the Harness's Skills, plugins,
  MCP servers and instruction files. If it is set, `npm run start -- check --config connector.config.json`
  must exit 0. See [Harness setup](harness-setup.md).

`permissionMode` is not a field any more. If an existing config still has one,
it is ignored and the connector warns at startup; remove it.

If **exists**: validate that none of the fields still contain `REPLACE_ME` or
`/path/to/`:
```bash
grep -E "REPLACE_ME|/path/to/" connector.config.json && echo "NEEDS EDITING" || echo "ok"
```

## Step 8 — Relay reachability

Take `relayBaseUrl` from the config, or from the lookup endpoint if the config has none,
and hit `GET /` — this should return the phone HTML without any auth:

```bash
RELAY=$(node -p "JSON.parse(require('fs').readFileSync('connector.config.json','utf8')).relayBaseUrl ?? ''")
CREDENTIAL=$(node -p "JSON.parse(require('fs').readFileSync('connector.config.json','utf8')).connectorCredential")
[ -n "$RELAY" ] || RELAY=$(curl -sf -X POST -H "X-Connector-Credential: $CREDENTIAL" https://claude-rc.netlify.app/api | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).relayBaseUrl")
curl -sf "${RELAY}/" -o /dev/null -w "HTTP %{http_code}\n"
```

**Pass:** `HTTP 200`.
**Fail:** the relay is unreachable from this machine. Check the URL in the config, and
verify the stack is deployed (`aws cloudformation describe-stacks --stack-name <name>`).

## Step 9 — Relay auth smoke test (create + end a session)

This verifies the `connectorCredential` is correct and the relay's DynamoDB tables
are working, without starting the SDK or needing a phone.

Extract config values with node (works cross-platform, no jq required):

```bash
RELAY=$(node -p "JSON.parse(require('fs').readFileSync('connector.config.json','utf8')).relayBaseUrl ?? ''")
CREDENTIAL=$(node -p "JSON.parse(require('fs').readFileSync('connector.config.json','utf8')).connectorCredential")
[ -n "$RELAY" ] || RELAY=$(curl -sf -X POST -H "X-Connector-Credential: $CREDENTIAL" https://claude-rc.netlify.app/api | node -p "JSON.parse(require('fs').readFileSync(0,'utf8')).relayBaseUrl")
PROJECT=$(node -p "JSON.parse(require('fs').readFileSync('connector.config.json','utf8')).projectDir")
PROVIDER=$(node -p "JSON.parse(require('fs').readFileSync('connector.config.json','utf8')).provider.type")
```

Create a session and capture the full response (use `-s`, not `-sf`, so failures print the error body):

```bash
SESSION=$(curl -s -X POST "${RELAY}/sessions" \
  -H "content-type: application/json" \
  -H "X-Connector-Credential: ${CREDENTIAL}" \
  -d "{\"permission_mode\":\"default\",\"provider_type\":\"${PROVIDER}\",\"project_dir\":\"${PROJECT}\"}")
echo "${SESSION}"
```

Check the response contains `session_id` (not an error):

```bash
echo "${SESSION}" | node -p "const d=JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')); 'session_id: ' + d.session_id + ', phone_url: ' + d.phone_url"
```

End the session to clean up:

```bash
SESSION_ID=$(echo "${SESSION}" | node -p "JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).session_id")
BEARER=$(echo "${SESSION}" | node -p "JSON.parse(require('fs').readFileSync('/dev/stdin','utf8')).secret")

curl -s -X POST "${RELAY}/sessions/${SESSION_ID}/end" \
  -H "Authorization: Bearer ${BEARER}" \
  -w "\nHTTP %{http_code}\n"
```

**Pass:** `echo "${SESSION}"` shows a JSON object with `session_id` and `phone_url`;
the end call returns `HTTP 200`.
**Fail:**
- Response is `{"error":"missing or invalid X-Connector-Credential header"}` (HTTP 401) →
  `connectorCredential` in the config is wrong. Ask the user for the correct value —
  it cannot be recovered after minting, since only its hash is ever stored; an
  operator has to mint a fresh one and hand it over again.
- Connection error or non-200 from step 8 → relay is down or URL is wrong.

## Step 10 — Global install (optional but recommended)

If the user wants `rc-agent` on their PATH:

```bash
npm install -g .
rc-agent help 2>&1 | head -3
```

**Pass:** `rc-agent` runs without "command not found".

## Step 11 — Start it and verify the round trip

```bash
rc-agent start
rc-agent status
```

**Pass:** `rc-agent start` prints a phone URL and QR code; `rc-agent status` then shows
`process running`, `session ... (alive)`, and a `relay sees` age under 15s.

**Fail:** read the log path `rc-agent status` prints and check it. `rc-agent start` also
prints the last 20 log lines when the connector fails to come up, or the reasons if
the declared Harness setup could not be built.

Confirm resume works, since it is what makes a background connector usable:

```bash
rc-agent stop && rc-agent start
```

**Pass:** the second `rc-agent start` prints the **same** session id and phone URL,
and the log says `Resumed session <id>`.

Leave it running, or `rc-agent stop` to park it — the session stays resumable either
way. Use `rc-agent stop --end` only to deliberately discard the conversation.

## Summary of pass criteria

All of the following must be true before reporting success:

- [ ] Node.js >= 22.19
- [ ] The provider's CLI on PATH: `claude` (anthropic) or `copilot` (copilot, unless using `COPILOT_GITHUB_TOKEN`)
- [ ] Claude CLI authenticated (anthropic), AWS credentials valid (bedrock), **or** Copilot signed in or `COPILOT_GITHUB_TOKEN` set (copilot)
- [ ] `npm install` succeeded
- [ ] `npm run typecheck` clean
- [ ] `npm run build` succeeded; `dist/index.js` is executable with shebang
- [ ] `connector.config.json` exists with no placeholder values
- [ ] `GET <relay address>/` returns HTTP 200
- [ ] `POST /sessions` with correct connectorCredential returns a session JSON
- [ ] `POST /sessions/{id}/end` returns HTTP 200
- [ ] `rc-agent start` prints a phone URL; `rc-agent status` shows the process running and
      the session alive
- [ ] `rc-agent stop && rc-agent start` resumes the **same** session id

If any check fails, stop, fix it, and re-run that check before moving on.
Do not report the setup as complete until every box is checked.
