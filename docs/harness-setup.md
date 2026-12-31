# Harness setup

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

## The declaration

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

## Built-in Skills

The Skills that come with Claude Code and Copilot stay in a declared setup. Pi
has none. To leave them out:

```json
"harnessSetup": { "builtInSkills": false }
```

A declared Skill, or one of the project's, beats a built-in one of the same name.
Which Skills are built in depends on the version of the Harness, so an update can
add some. Copilot's CLI updates on its own.

## Built-in MCP servers

Copilot has one, its GitHub server, which acts on GitHub with your Copilot login.
A declared setup leaves it out. To keep it:

```json
"harnessSetup": { "builtInMcpServers": true }
```

Claude and Pi have no built-in servers, so there it changes nothing. A server you
declare under the name `github-mcp-server` takes the built-in one's place.

## Sources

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

## Secrets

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

## Checking it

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

## Starting with it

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

## What a declared setup leaves out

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

## Limits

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
  for the model, effort, memory, transcript clean-up and commit and PR
  attribution do.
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
