# rc-agent

Drive a headless coding agent from your phone. The connector runs locally
next to a real project directory, picks up Commands from the relay, hands them
to an agent SDK, and streams the output back to your phone. The agent is either
Claude, through the [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript),
GitHub Copilot, through the [Copilot SDK](https://github.com/github/copilot-sdk),
or the [Pi coding agent](https://github.com/earendil-works/pi), through its SDK.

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
deployed `claude-remote-control` relay stack (see the relay's README for how a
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

To check an install end to end, follow [Verify an install](#verify-an-install).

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

Without a [Harness setup](#harness-setup), the "/" menu lists the project's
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

By default a Harness uses whatever it finds on the machine: your own Skills, MCP
servers, instruction files and hooks, and the project's. To give it the same
things on every machine, declare them under `harnessSetup` in the connector
config:

```json
"harnessSetup": {
  "skills": [{ "path": "skills/release-notes" }],
  "instructions": [{ "path": "house-rules.md" }]
}
```

A relative path starts from the config file's folder. Each config declares what
its own Harness gets, so an item that two connectors should both have is written
in both.

Try it with `rc-agent check`, then start the connector as usual. Without
`harnessSetup`, nothing changes.

### The declaration

Everything in it is optional:

```json
"harnessSetup": {
  "instructions": [{ "path": "house-rules.md" }],
  "plugins": [{ "github": "mattpocock/skills", "ref": "558baad362af1352fb24c7998d758ba15ed8d581" }],
  "skills": [
    {
      "git": "git@github.com:mattpocock/skills.git",
      "ref": "558baad362af1352fb24c7998d758ba15ed8d581",
      "dir": "skills/engineering/tdd"
    }
  ],
  "mcpServers": {
    "docs": {
      "type": "http",
      "url": "https://mcp.example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }
    },
    "notes": {
      "type": "stdio",
      "command": "./tools/notes-server",
      "args": ["--read-only"],
      "env": { "NOTES_KEY": "${NOTES_KEY}" }
    }
  }
}
```

It can hold:

- **`skills`**: a list of sources, each one folder with a `SKILL.md` in it.
- **`plugins`**: a list of sources, each one plugin folder with a manifest,
  `.claude-plugin/plugin.json` or `plugin.json`. The Harness gets the Skills the
  manifest lists, or those in the plugin's `skills` folder if it lists none.
  Claude and Copilot also get its subagent definitions, as `<plugin>:<name>`.
  A subagent whose own name can't be part of a file's name goes by its file's.
  The plugin's commands, hooks and MCP servers are left out, without a message.
  A Skill can refer to files elsewhere in its plugin, such as
  `../../shared/notes.md`, including those that aren't offered.
- **`instructions`**: a list of sources, each one file.
- **`mcpServers`**: servers by name. A `stdio` server takes `command`, `args`
  and `env`; an `http` or `sse` server takes `url` and `headers`. `type` is
  required. Pi can't use `sse`. A `command` with no slash in it is looked up on
  the `PATH`, and a relative one with a slash starts from the config file's
  folder. `args` are passed on as written, and the program runs in the project.
- **`builtInSkills`**: `false` leaves out the Harness's [own Skills](#built-in-skills).
- **`builtInMcpServers`**: `true` keeps the Harness's
  [own MCP servers](#built-in-mcp-servers).

A mistake in its structure, such as an unknown key, stops the connector. The
declaration doesn't cover the model, provider, hooks or tool limits.

### Built-in Skills

The Skills that come with Claude Code and Copilot stay in a declared setup. Pi
has none. To leave them out:

```json
"harnessSetup": { "builtInSkills": false }
```

A declared Skill, or one of the project's, beats a built-in one of the same name.
Which Skills are built in depends on the version of the Harness, so an update can
add some. Copilot's CLI updates on its own.

### Built-in MCP servers

Copilot has one, its GitHub server, which acts on GitHub with your Copilot login.
A declared setup leaves it out. To keep it:

```json
"harnessSetup": { "builtInMcpServers": true }
```

Claude and Pi have no built-in servers, so there it changes nothing. A server you
declare under the name `github-mcp-server` takes the built-in one's place.

### Sources

| Source | Where it comes from |
|---|---|
| `{ "path": "..." }` | A folder or file on this machine, read at each start. `~` works, and a relative path starts from the config file's folder. |
| `{ "github": "owner/repo", "ref": "..." }` | That repository, over `https://github.com/`. |
| `{ "git": "...", "ref": "..." }` | Any clone URL, such as an SSH one, or the absolute path of a local repository. |

Any of them can add `dir`, a path inside the source. `ref` must be a full
40-character commit SHA, not a tag or a branch.

A repository is fetched when the connector starts, and only if the Harness being
started needs it. The fetch uses this machine's `git` and the access it already
has, never prompts, and gives up after five minutes. The download is kept in
`~/.rc-agent/repositories` for every project and Harness, so it is
fetched once. Nothing deletes old downloads. Submodules aren't fetched, and no
build step is run.

### Secrets

Write `${NAME}` in a value of a server's `env` or `headers`, and the connector
fills it in from its own environment. Anywhere else, `${...}` is an error. A
variable that is unset or empty stops the connector, which names it. Set the
variables in the shell that runs `rc-agent start`:

```bash
export DOCS_TOKEN=... NOTES_KEY=...
rc-agent start
```

The connector keeps the values off command lines and masks them in what it
prints about a server. The Harness's own shell tool can still read them, because
the Harness runs in the connector's environment.

**The connector can't sign in to an MCP server that needs OAuth.** The session
starts without such a server and reports it as unavailable. If the server also
accepts a token, put one in `headers`, as `docs` does above.

### Checking it

```bash
rc-agent check                           # ./connector.config.json
rc-agent check --config <another config> # that connector's Harness
```

This fetches what is missing, lists what the config's Harness would get and from where,
and lists every problem it finds. It also connects to each MCP server, which
runs the declared `stdio` programs. It starts no session and is safe beside a
running connector.

It exits non-zero only for a problem that would stop the connector. A server
that doesn't connect is shown as failed but doesn't count. One that answers
`401 Unauthorized` needs a sign-in or a valid `Authorization` header.

A pass doesn't prove that the Harness itself will connect to a server, and says
nothing about whether you are signed in to the Harness.

### Starting with it

The declaration is read only when the connector starts. After changing it, run
`rc-agent stop && rc-agent start`: the session and its conversation carry on.
`/clear`, and Pi's `/reload`, don't read it again.

If something can't be fetched, found or used by the Harness, the connector stops
and names it. For a new session, that happens before a phone URL is printed. For
an existing one, the reason also appears on the phone, and the next good start
resumes the session.

An MCP server that doesn't connect doesn't stop the session. It is named in the
connector's log and on the phone.

While a new connector is still fetching, `rc-agent stop` can't find it, and
Ctrl-C on `rc-agent start` leaves it running.

### What a declared setup leaves out

With `harnessSetup` set, a Harness gets what is declared for it, what the project
carries and what is built in, apart from the exceptions below. That also holds
for an empty `harnessSetup`. "The project" is the git
checkout holding `projectDir`, uncommitted files included, or `projectDir` alone
outside one.

| Kept | Left out |
|---|---|
| The project's instruction files and Skills | Your own Skills, instruction files and MCP servers |
| The project's commands, prompt templates and subagent definitions, where the Harness reads them | Anything in folders above the project |
| Built-in tools and subagents, the connector's own tools, and Memory | The project's MCP servers, and hooks and extensions from any file |
| Built-in Skills, unless [declared off](#built-in-skills) | Built-in MCP servers, such as Copilot's GitHub server, unless [declared on](#built-in-mcp-servers) |
| Your model, provider and effort settings | |

The setup writes nothing to the project or to the Harness's own folder in your
home. Generated files go in `~/.rc-agent/harness-setups`.

Names:

- Two declared items of one kind can't share a name for one Harness, whether they
  come from `skills` or from a plugin. One Skill can't be left out of a plugin,
  so a clash means dropping the plugin or the other item.
- A Skill can't be called `clear`, `compact`, `model`, `effort`, `session`,
  `name`, `reload` or `export`, and an MCP server can't be called `rc-agent`.
- A declared Skill beats a project Skill of the same name.

### Limits

On every Harness:

- Managed policy set by an organization still applies.
- If a server's token stops working during a session, the Harness may suggest a
  sign-in command of its own. That is the wrong one: set a new token and restart
  the connector.

Claude:

- In a linked git worktree, the project includes the main clone: its
  `.claude/settings.local.json` applies, and its Skills, commands and subagents
  load when the worktree has none.
- The project's other Claude settings, such as `permissions` and `outputStyle`,
  still apply. Of your own `~/.claude/settings.json`, only `env` and the settings
  for the model, effort, memory and transcript clean-up do.
- A project can't redirect model requests or run a credential helper. A variable
  it sets for that takes your value instead, or is empty if you have none, for
  the commands Claude runs too. A credential helper in your own settings, such as
  `apiKeyHelper`, stops the connector.
- Declared Skills have bare names, so a plugin whose Skills call each other as
  `<plugin>:<name>` breaks. A declared Skill that shares a project Skill's name is
  called `declared:<name>`.
- `${CLAUDE_PLUGIN_ROOT}` is filled in only on Claude, and only in a plugin's
  `SKILL.md` files and subagent definitions. In a Skill's other files, and on
  Copilot and Pi, it stays as written.
- Claude gets a copy of each declared `SKILL.md`, written when the session opens,
  so an edit to one applies from the next start. A Skill's other files are the
  real ones.
- In that copy, a path that leads out of the Skill's folder to something that
  exists, such as `../../shared/notes.md`, becomes absolute. In a Skill's other
  files such a path stays as written, and works only if Claude follows the note
  in the copy that says where the Skill's real folder is.
- A plugin called `declared` that has subagents is refused, because the connector
  uses that name.
- A declared instruction file can't import another file with `@`. That stops the
  connector; declare the other file too, and remove the `@`.
- An MCP server can't be called `ide`, `computer-use` or `claude-in-chrome`.
- An MCP server that hangs holds up the first answer for about 30 seconds.

Copilot:

- An MCP server added to your Copilot configuration while a session is being
  created gets through. An organization's instructions may too.
- A user hook, in `~/.copilot/hooks` or your Copilot settings, stops the
  connector, because it can't be turned off.
- Outside a git repository, an instruction file in a folder above the project
  stops the connector. `git init` in the project solves it.
- The project's commands and subagents are called `project-<name>`. Only commands
  directly in `.claude/commands` load.
- The `explore`, `task` and `code-review` subagents, and those from a project or
  plugin, get no instruction files.
- A subagent keeps the model its definition names, even one that only Claude has.
- An MCP server that hangs holds up the first answer for about 65 seconds if it
  is `stdio`, or 3 minutes if it is `http`. With `COPILOT_GITHUB_TOKEN`, it can
  take twice as long.

Pi:

- Pi has no subagent definitions, so it gets only a plugin's Skills.
- The subagents that the connector's `subagent` tool starts get the session's
  Skills and instruction files, but no MCP servers.
- Two MCP servers can't have names that differ only in `-` and `_`.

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

## Verify an install

Run every step in order. Each one has a pass/fail check; fix a failing
check and re-run it before moving to the next step.

### Step 1 — Node.js version

```bash
node --version
```

**Pass:** printed version is `v22.19` or higher.
**Fail:** install Node.js 22.19+ before continuing. Do not proceed with an older version.

**Running Node 24 in cluster:** set `NODE_USE_ENV_PROXY=1` in the environment
now, before any later step talks to the relay. Without it, cluster's proxy
setup makes those requests come back `HTTP 403`.

### Step 2 — Provider CLI installed and on PATH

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

### Step 3 — Provider authenticated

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

### Step 4 — npm install

```bash
npm install
```

**Pass:** exits 0. Ignore audit warnings.
**Fail:** show the error and stop. Do not proceed with a broken install.

### Step 5 — TypeScript typecheck

```bash
npm run typecheck
```

**Pass:** exits 0 with no output (or only informational lines).
**Fail:** show the TypeScript errors and fix them before continuing.

### Step 6 — Build

```bash
npm run build
```

**Pass:** exits 0, and `dist/index.js` exists, is executable, and starts with
`#!/usr/bin/env node`. Check with:
```bash
head -1 dist/index.js && test -x dist/index.js && echo "executable: yes"
```

**Fail:** show the build error and fix it.

### Step 7 — Config file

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
- `provider` — already set to `{"type":"anthropic"}`; change to the [Bedrock](#bedrock) or [Copilot](#copilot) shape if needed
- `inactivityCompact` — off unless added. Set `{"afterMinutes":30}` to have the connector submit
  its own `/compact` after 30 minutes with no real Command completing (5 minutes minimum).
- `harnessSetup` — off unless added. Declares the Harness's Skills, plugins,
  MCP servers and instruction files. If it is set, `npm run start -- check --config connector.config.json`
  must exit 0. See [Harness setup](#harness-setup).

`permissionMode` is not a field any more. If an existing config still has one,
it is ignored and the connector warns at startup; remove it.

If **exists**: validate that none of the fields still contain `REPLACE_ME` or
`/path/to/`:
```bash
grep -E "REPLACE_ME|/path/to/" connector.config.json && echo "NEEDS EDITING" || echo "ok"
```

### Step 8 — Relay reachability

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

### Step 9 — Relay auth smoke test (create + end a session)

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

### Step 10 — Global install (optional but recommended)

If the user wants `rc-agent` on their PATH:

```bash
npm install -g .
rc-agent help 2>&1 | head -3
```

**Pass:** `rc-agent` runs without "command not found".

### Step 11 — Start it and verify the round trip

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

### Summary of pass criteria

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
