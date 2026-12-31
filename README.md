# rc-agent

Drive a headless coding agent from your phone. The connector runs locally
next to a real project directory, picks up Commands from the relay, hands them
to an agent SDK, and streams the output back to your phone. The agent is either
Claude, through the [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript),
GitHub Copilot, through the [Copilot SDK](https://github.com/microsoft/copilot-sdk),
or the [Pi coding agent](https://github.com/earendil-works/pi), through its SDK.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/demo-dark.gif">
    <img src="assets/demo-light.gif" width="496" alt="Demo: a phone scans the QR code in a laptop's terminal to pair, then drives a coding agent. The agent writes and runs an end-to-end test, pushes, starts a code review in the background, and is steered mid-edit to a different task.">
  </picture>
</p>

## Prerequisites

**1. Node.js 22.19+**

```bash
node --version   # must be >= 22.19
```

**2. Claude CLI installed and authenticated**

The Agent SDK runs its own bundled copy of Claude Code, but that copy uses the
login the `claude` CLI stores, so log in with the CLI before you start the
connector.

```bash
# Install
npm install -g @anthropic-ai/claude-code

# Authenticate (choose one):
claude login                  # claude.ai subscription (browser OAuth)
claude setup-token            # API key (paste your key when prompted)
```

For **Bedrock**, skip `claude login` and configure AWS credentials instead
(see [Bedrock provider](#bedrock) below). For **GitHub Copilot**, install and
sign in to the Copilot CLI instead (see [Copilot provider](#copilot) below).

**3. A running relay**

The connector needs a Connector credential minted for it by an operator of a
deployed agent relay (see the relay's README for how a
credential is minted and revoked). At startup it asks `https://claude-rc.netlify.app/api`
where the relay is. To skip that lookup, or to use a relay that endpoint does not
know about (a local one, say), set `relayBaseUrl` in the config; to ask a different
lookup endpoint, set `relayLookupUrl`.

## Install

```bash
npm install
npm run build         # compiles src/ -> dist/index.js
```

Or install globally so `rc-agent` is on your PATH:

```bash
npm install -g .
```

To check an install end to end, follow [Verify an install](docs/verify-install.md).

## Configure

```bash
cp connector.config.example.json connector.config.json
# Edit: connectorCredential, and optionally projectDir (defaults to cwd)
```

The optional top-level `harness` (`"claude"`, `"copilot"` or `"pi"`) names the
agent that runs the session. Without it, the provider decides: `anthropic` and
`bedrock` run Claude, `copilot` runs Copilot. A `harness` the provider can't
run is rejected at startup.

A config written for an earlier version names this `engine`. Rename it to
`harness`. The connector doesn't start on the old key.

### Pi

`"harness": "pi"` runs the Pi coding agent inside the connector, on any of the
three providers. It uses your own Pi setup (`~/.pi/agent`, or
`PI_CODING_AGENT_DIR`): the login `pi` stored, your default model, and your
session files. Sign in with `pi` and `/login` first. Pi extensions never load
inside the connector.

```json
{
  "harness": "pi",
  "provider": { "type": "anthropic", "model": "claude-opus-4-5", "thinkingLevel": "medium" }
}
```

`model` is a Pi model id on that provider (`pi --list-models`); without it,
Pi's own default model is used, and it must be on the configured provider.
`thinkingLevel` is one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`
or `max`; without it, Pi's own default applies. The connector refuses to start,
before printing a phone URL, when Pi has no model, no credential for it, or a
model on another provider.

Pi has no background shell or subagent of its own, so the connector gives the
model a `bash_background` tool and a `subagent` tool. A command or subagent it
starts is a Background task: it gets a card and a place in the tray, Kill ends
it, and when it finishes the model picks the conversation back up on its own,
without a push. A `subagent` call waits for the answer unless the model asks
for it in the background. A subagent is a separate `pi` process in the same
directory on the session's model and thinking level unless you configure a
subagent profile (below), with Pi's file and shell tools only: no
questions, images, codemode, MCP or saved session, and its tool calls stay off
the phone. Its token usage counts toward the Turn that receives its result. At
most four tasks run at once, shells and subagents together. Stop, and stopping
the connector, end any still running.

#### Subagent profiles

A profile picks the model and thinking level a subagent runs on. Without one,
a subagent inherits the session's current model and thinking level.

```json
"provider": {
  "type": "anthropic",
  "subagents": {
    "default": { "model": "anthropic/claude-haiku-5-5", "thinkingLevel": "low" },
    "profiles": {
      "review": { "model": "anthropic/claude-opus-5-5", "thinkingLevel": "high", "description": "Careful code review" }
    }
  }
}
```

A subagent that names no profile uses `default`. The `subagent` tool only
offers a `profile` argument when `profiles` is configured, listing each name and
its `description`. A profile's `model` is written `provider/id` as
`pi --list-models` shows it, and may be on any provider the relay accepts; a
field a profile leaves out is inherited from the session. Every configured model
is checked when the connector starts, like `provider.model`. A configured model
stays fixed when you switch the session's model with `/model`.

#### Bedrock guardrail

On the Bedrock provider, `guardrail` makes every Bedrock request the Pi session
sends carry an Amazon Bedrock guardrail:

```json
"provider": {
  "type": "bedrock",
  "guardrail": { "identifier": "YOUR_GUARDRAIL_ID", "version": "DRAFT" }
}
```

`identifier` is the guardrail's ID or ARN, and `version` is a version number
such as `"1"`, or `"DRAFT"`; both are required, non-empty strings. It is set in the
config only, with no environment variable. The connector refuses to start when
`guardrail` is set on any harness other than Pi, or on Pi with a provider other
than `bedrock`. A subagent on a Bedrock model carries it too, and fails closed:
if the connector can't apply the guardrail to the subagent, the subagent
doesn't run and the call fails, rather than sending a request without it. A
subagent on another provider runs without it.

Treat it as defence in depth, not the only control: an IAM policy that denies
Bedrock requests without the guardrail remains the backstop.

#### Renewing expired Bedrock credentials

On Bedrock, Pi can renew short-lived AWS credentials itself when they expire
mid-session:

```json
"provider": {
  "type": "bedrock",
  "awsAuthRefresh": ["aws", "sso", "login", "--profile", "dev"]
}
```

`awsAuthRefresh` is the command and its arguments, run directly with no shell,
so nothing in it is expanded or quoted. When a Bedrock call fails because the
credentials have expired (an `ExpiredToken` error, or "The security token
included in the request is expired"), the connector runs the command, waits for
it, re-reads the AWS profile files, and sends the same call again, once. If
that call fails too, its error ends the Turn and the command is not run again
for it. Any other error, such as throttling or access denied, never runs the
command.

Calls that expire while the command is running, in any session, wait for that
same run and are each sent again once when it finishes, so parallel work opens
one sign-in, not several. For 30 seconds after a run finishes, the command is
not run again. A call that expires in that window after a successful run is
sent again once on the renewed credentials; after a failed run it ends with its
expiry error, so a command that fails instantly cannot be re-run by every call.

The command's stdout is discarded, and nothing it prints reaches the relay or
the phone. If it exits non-zero, is killed, or runs past its 5-minute limit,
the Turn ends with the original expiry error, and the connector's log records
the exit status and the end of its stderr, with credential-looking values
redacted. The command needs no terminal: its stdin is closed.

It is accepted only with `"harness": "pi"` and `provider.type` `bedrock`;
anywhere else the connector refuses to start. Subagents do not renew
credentials: they never run the command, and each one uses the credentials
current when it starts, so an expiry inside a subagent is not rescued. The
connector still re-reads the AWS profile files before every Bedrock Turn, so
credentials renewed outside the connector are picked up without it.

### Anthropic provider (claude.ai subscription or API key)

```json
{
  "connectorCredential": "YOUR_CONNECTOR_CREDENTIAL",
  "projectDir": "",
  "provider": {
    "type": "anthropic"
  }
}
```

Uses whatever login `claude login` or `claude setup-token` stored. To use a
specific API key from an environment variable instead:

```json
"provider": { "type": "anthropic", "apiKeyEnv": "ANTHROPIC_API_KEY" }
```

### Bedrock provider <a name="bedrock"></a>

```json
"provider": {
  "type": "bedrock",
  "region": "us-east-1",
  "model": "arn:aws:bedrock:us-east-1:YOUR_ACCOUNT_ID:application-inference-profile/PROFILE_ID"
}
```

Both `region` and `model` are optional. Omitted (or empty), each falls back to
the ambient environment — `AWS_REGION`/`AWS_DEFAULT_REGION` and
`ANTHROPIC_MODEL` respectively — so a shell already set up for Bedrock works
with nothing but:

```json
"provider": { "type": "bedrock" }
```

A missing model falls through to the SDK's own default. A missing region has no
default, so the connector warns at startup if it can't resolve one from the
environment.

AWS credentials are resolved from the normal SDK chain (`AWS_PROFILE`,
environment variables, SSO, instance profile, or `AWS_BEARER_TOKEN_BEDROCK`).
The connector never manages credentials itself, except that Pi can run a
command you configure to renew expired ones (see
[Renewing expired Bedrock credentials](#renewing-expired-bedrock-credentials)).
Configure them before starting:

```bash
aws configure           # static keys
# or
aws sso login           # SSO / IAM Identity Center
```

### Claude Code executable

On either Claude provider, `claudeExecutable` runs an installed Claude Code
binary instead of the one bundled with the Agent SDK — for instance when your
registry mirror lacks the SDK's per-platform Claude Code package:

```json
"provider": { "type": "anthropic", "claudeExecutable": "/usr/local/bin/claude" }
```

It is used for every Turn and for the startup probes that fill the "/" menu.
There is no environment variable for it. It is only allowed on the Claude
Harness: a `pi` or `copilot` harness with it set, or an empty value, is rejected
at startup. The path itself is not checked at startup, so a wrong one shows up
as each Turn failing with the SDK's error.

The example config carries it as `"//claudeExecutable"`, which the connector
ignores; drop the `//` to turn it on.

### Copilot provider <a name="copilot"></a>

```json
"provider": { "type": "copilot" }
```

Drives a GitHub Copilot agent instead of Claude. Both fields are optional:

- `model` — a Copilot model id. Defaults to `auto`, which lets Copilot pick
  one per Turn.
- `cliPath` — the `copilot` executable to run. Defaults to the one on the
  `PATH`.

By default the connector runs the installed Copilot CLI, and uses your own
login:

```bash
npm install -g @github/copilot
copilot login
```

On a machine where nobody can log in interactively, set `COPILOT_GITHUB_TOKEN`
instead. The connector then uses the Copilot SDK's bundled runtime with that
token, and ignores `cliPath`. A classic `ghp_` token is refused by Copilot.

If Copilot isn't signed in, or policy forbids a session, `rc-agent run` stops
before printing a phone URL, with Copilot's own message.

Without a [Harness setup](docs/harness-setup.md), the "/" menu lists the project's
Skills (from `.claude/skills` and `.github/skills`, plus your own
`~/.copilot/skills`) and Copilot's own Local
commands, plus a `/clear` the connector supplies, since Copilot has none of
its own: it empties the Conversation, and leaves the model and Background
tasks as they were. The connector also supplies `/model` and `/effort`, in
place of Copilot's own `/model`, which switches nothing for the connector.
`/model` alone asks which model to use, offering those your plan allows, then
the effort when the model takes a choice of levels; `/model <model> [effort]`
switches straight away, and `/effort [level]` changes only the effort. The
choice lasts for the session until the connector restarts, which reopens it
on the model in your config, and is never saved to your Copilot settings.
Your personal `~/.claude/skills`, written for Claude, are not handed to
Copilot.

Detached shells and background agents are Background tasks: each gets a card
and a place in the tray, and Kill ends one. Foreground shells, which Copilot
also lists, never show. When a detached shell finishes after the Turn that
started it, Copilot goes back to work on its own; the phone says "working
again: *<shell>* finished" and offers the brake, without a push. Stop, and
stopping the connector, end any detached shells still running, since Copilot
would otherwise leave them behind.

## Harness setup

Declaring the Skills, MCP servers and instruction files a Harness gets is covered in [Harness setup](docs/harness-setup.md).

## Run

```bash
rc-agent start            # background (recommended)
rc-agent status           # is it running? is the session alive?
rc-agent qr               # print the pairing QR (--share for the share link)
rc-agent qr --relay       # same, but the QR encodes the relay URL instead of the Netlify Control link
rc-agent stop             # stop it, leaving the session resumable
rc-agent stop --end       # stop it and end the session (destroys the conversation)

rc-agent check            # try the config's Harness setup, without a session

rc-agent run              # foreground, Ctrl-C to stop
```

### Claude and Copilot in the same directory

A directory can have one running connector per Harness: a Claude one and a
Copilot one, each with its own session and phone URL. Give the second one its
own config file and pass it to every command:

```bash
rc-agent start                                   # Claude, from ./connector.config.json
rc-agent start --config ./connector.copilot.json # Copilot, same projectDir
rc-agent stop --config ./connector.copilot.json  # stops only the Copilot one
```

State, logs and Memories live in `~/.rc-agent`. Earlier versions used
`~/.claude-remote-control`, which is moved across on the first run. While a
connector is still running from the old folder, it stays in use, so stop them
all to complete the move.

Both agents edit the same files, so don't point them at the same work.
