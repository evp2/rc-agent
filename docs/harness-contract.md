# Harness contract

What an Adapter must provide so that the Connector can drive a new Harness, and what else to change in this repository.

`src/harness/types.ts` is the authority on shape: names, parameters and fields. The shared guarantee suite, `runHarnessGuaranteeSuite`, is the authority on behaviour. What a declared Harness setup gives the model is the one thing a scripted SDK can't show, so a second shared suite, the exactness suite, checks that on each real SDK runtime. This document states the rules and the reasons that neither one spells out.

The worked example is the fake Harness in `src/harness/fakeHarness.ts`. It implements this interface with no SDK behind it. The test that uses it scripts what the Harness announces and what each Turn does; the queue, Steer, Stop, Kill and event stream are real.

## Terms

- **Connector**: the program in this repository. It runs on a developer's machine, takes instructions sent from a phone, has a Harness carry them out, and reports back.
- **Relay**: the hosted service between the Connector and the phone.
- **Harness**: an agent SDK the Connector can drive, such as Claude, Copilot or Pi.
- **Adapter**: the code that makes one Harness meet this contract.
- **Provider**: the account that hosts the model, such as Anthropic or Amazon Bedrock. One Harness may run on several.
- **Harness session**: what `open` returns. The Connector opens one and keeps it for its whole life.
- **Conversation**: what the Harness remembers. It has an id, and can be resumed after the Connector restarts.
- **Command**: one instruction for the Harness, as text.
- **Turn**: one stretch of the Harness working, from `turn_started` to `turn_ended`.
- **Steer**: a Command that cuts the running Turn short and then runs as a Turn of its own.
- **Stop**: the human's request to end the running Turn.
- **Background task**: work the Harness started that runs on its own and may outlive the Turn, such as a dev server.
- **Kill**: the human's request to end one Background task.
- **Question**: something the human must answer before the Turn can go on.
- **Local command**: a slash command, such as `/compact`, that is carried out without being given to the model as a prompt.
- **Skill**: a named capability the human can invoke with a slash command, which the model does carry out.
- **Auto-compact**: a `/compact` that the Connector submits itself after a configured idle time.
- **Context percentage**: how full the model's context window is.
- **Memory**: a short note, kept in files by the Connector, that later sessions are told about.
- **Harness setup**: the Skills, subagent definitions, instruction files and MCP servers a developer declared for one Harness, already found on this machine, with secrets expanded. `HarnessSetup` in `src/harness/types.ts`.
- **Exact**: what a Harness is when a session with a declared Harness setup has that setup, what the project itself carries, and nothing else found on the machine.
- **Dispatch**: an instruction one session sends to another. It runs only if a human accepts it there.

## How to read the rules

There are three groups:

1. [Always required](#always-required): the operations, the events and the eight guarantees.
2. [Required when the callback is supplied](#required-when-the-callback-is-supplied): the Connector's own tools and the startup text.
3. [Opt-outs](#opt-outs): `capabilities.steer` and `capabilities.memory`, and no others.

Each rule ends with the title of the shared test that enforces it, or with **Not enforced**. "Not enforced" means the shared suite has no test for the rule, so a passing suite says nothing about it: test it in the Adapter's own tests. When the suite runs, it puts the Harness's name and a colon in front of each title.

"Exactness test" names a test of the exactness suite instead, which `npm run test:setup` runs. Its titles start with the Harness's kind.

## Always required

### Operations on the Harness

**`kind`** is the Harness's entry in `HARNESS_KINDS`. **`capabilities`** holds the two [opt-outs](#opt-outs).

**`verify(setup?)`** checks that the Harness can run at all.

- It throws, with a message that tells the human what to fix, when nobody is signed in or the Harness cannot start. The Connector calls it before it creates a relay session, so a Connector that could never answer fails before it prints a phone URL. **Not enforced.**
- It may leave a licence or policy refusal for `open` to report. **Not enforced.**
- If it throws, it leaves no process running. **Not enforced.**
- With a Harness setup, which the Connector passes when one is declared, it runs nothing a session opened with that setup would leave out. **Not enforced.**
- It throws a `HarnessSetupError` for an item that only a running Harness can tell it won't take. The Connector then reports it as it does a setup that could not be built. **Not enforced.**

**`checkSetup(setup)`** is the setup check. It returns the items of a Harness setup that the Harness can't honour, each with a reason, or an empty list. See [Harness setup](#8-harness-setup).

- `item` names the item so that the developer can find it in the declaration, such as `MCP server 'old'`, or the path of a file. `reason` says what is wrong and, where possible, what to do. Test: `a declared item the Harness can't honour is refused by name, by checkSetup() and by open()`. It checks that there is a reason, not what it says.
- It returns every problem, not only the first. Where the SDK drops an item by rules that can be read from its pinned runtime, it applies those rules itself. **Not enforced.**
- It opens no session, starts no process and calls no model. The Connector calls it before `verify()` and before it creates a relay session, and only when something is declared. `rc-agent check` calls it beside a running Connector. **Not enforced.**

**`open(options)`** starts the Harness session, in `options.projectDir`.

- It takes `options.setup`, or refuses it. See [Harness setup](#8-harness-setup).
- It opens a fresh Conversation when the one named by `options.resume` is missing. It throws when a fresh one could not work either. See [Conversation](#4-conversation).
- If it throws, it leaves no process running. **Not enforced.**
- Before it resolves, it calls none of the callbacks except `startupText`. The Connector is not ready to serve the others until it has the session. **Not enforced.**
- It runs the Harness with every permission granted. Nobody can answer a permission prompt, so a Turn that raised one would hang. **Not enforced.**

### Operations on the Harness session

**`send(text)`** starts a Turn, or queues the text behind the running one. See [Queueing](#2-queueing-and-turns-the-harness-starts-itself).

- It may be called at any time and does not throw. Text that cannot be run is reported as a Turn that ends with `outcome: "error"`. **Not enforced.**
- After `close()` it does nothing. **Not enforced.**

**`steer(text)`** cuts the running Turn short. See [Steering](#3-steering).

**`stop()`** interrupts the running Turn. It returns at once, and the events report the result.

- The running Turn ends with `outcome: "stopped"`. So does each Command queued behind it: each is reported as a `turn_started` and a `turn_ended`, so that whoever sent it hears how it ended. Test: `Stop also ends a Command queued behind the stopped Turn, pairing its Turn as stopped`.
- Every live Background task is ended, and settles once as `stopped`, before the Turn's `turn_ended`. Tests: `Stop ends every running Background task`; `Stop settles every live Background task stopped before the Turn's end, once`. Both run a single task, so settling several is **not enforced**.
- A task that a Stop ended does not wake the Harness into a new Turn. The human has just asked for that work to stop. **Not enforced.**
- A pending Question is withdrawn. See [Questions](#5-questions). Test: `Stop aborts a pending Question's signal, and its Turn ends as stopped`.
- A Steer that has not started yet is discarded. The Adapter may report it as a stopped Turn, but does not have to. **Not enforced.**
- Text sent after the call runs normally, even if the stopped Turn has not finished ending. **Not enforced.**
- It is idempotent, and does nothing when there is nothing to stop. **Not enforced.**

**`killTask(taskId)`** ends one Background task. It may be called during a Turn or between Turns.

- The task settles once, as `stopped`, and a running Turn carries on. Test: `Kill ends one Background task and the Turn keeps running`.
- An unknown or already settled id does nothing. Test: `Kill of an unknown or already settled task id does nothing`.
- It does not reject when the SDK refuses the request. **Not enforced.**

**`close()`** ends the Harness session. The Connector calls it once, when it shuts down.

- A Turn still running gets its `turn_ended`, then the event stream ends. Commands still queued need not be reported. **Not enforced**, except that the stream of an idle session ends. Test: `an ordinary Turn starts and ends exactly once`.
- The event stream ends even if part of the cleanup fails. The Connector waits for the end of the stream before it exits, so a stream that stays open hangs the shutdown. **Not enforced.**
- Background tasks are ended, because nothing would be left to report on them. They need not be reported as settled: the Connector reports any it still counts as running as interrupted when it next starts. **Not enforced.**

### Events

**`events`** is one stream for the whole Harness session, read by one reader.

- Events are kept from the moment the session exists, because the Connector starts reading only after `open` resolves. `AsyncQueue` in `src/asyncQueue.ts` does this. **Not enforced.**
- The stream ends only after `close()`. The Connector does not open a second session, so an earlier end would leave it with a Harness it can't hear. After the SDK's process dies, the stream stays open and later Commands are still reported. **Not enforced.**

`turn_started` and `turn_ended` mark a Turn's edges. `assistant_text`, `tool_use` and `tool_result` belong inside a Turn. The other events may also arrive between Turns.

| Event | When to emit it |
| --- | --- |
| `conversation` | Once the Conversation's id can be resumed, which may be as late as the first Turn. Again if the id changes. The Connector saves the latest id and passes it as `resume` after a restart. |
| `announce` | When the model is known, and whenever it changes. `permissionMode` is the `PERMISSION_MODE` constant's value. Repeating it is harmless: the Connector shows it only when it differs from the last one or after an hour without one. |
| `menu` | Soon after the session opens, and whenever the lists change. Each one replaces the last. Names have no leading slash. |
| `turn_started` | When a Turn begins. `cause` is `command` for text from `send`, `steer` for text from `steer`, and `harness` for a Turn nobody sent. The Connector matches a Command to its Turn by cause, so a wrong cause leaves that Command waiting. |
| `assistant_text` | For each piece of text the model writes to the human. Each event is a whole piece, not a fragment to be joined to the next. |
| `tool_use` | When a tool call starts, except a call to the Harness's own question tool. |
| `tool_result` | When that call returns, with the same `toolUseId`. |
| `status` | For a line the human should see that the model did not write, such as a Local command's output. |
| `mcp_servers_unavailable` | At most once, soon after the session opens, when declared MCP servers didn't connect or need sign-in. Names every one of them, each with a `reason` for the human. Leave out a server that fails later. The Connector prints it and shows it on the phone, with secrets masked in the reasons. |
| `compacting` | Before the Harness compacts on its own, with `trigger: "auto"`. The phone shows this as the context window having filled up. `trigger: "manual"` is optional and is not shown. |
| `compacted` | After a compaction succeeds, with the token counts the Harness knows. Report a failed one with `status`. |
| `task_started` | Once per Background task. `toolUseId` is the tool call that started it, when known. Set `ambient` for the Harness's own housekeeping, which gets no card in the phone's transcript. |
| `task_settled` | Once per started task, when it is over for any reason, including the SDK's process dying. The phone shows a task as running until this arrives. The one exception is `close()`. |
| `tasks_changed` | Whenever the set of live Background tasks changes, with the whole set. Each one replaces the last. |
| `turn_ended` | When a Turn is over. See below. |

The shared suite checks these parts of the table. Everything else in it is **Not enforced**.

- The order and pairing of `turn_started`, `turn_ended`, `task_started` and `task_settled`, in the tests named elsewhere in this document.
- `conversation` for a missing Conversation. Test: `a missing Conversation opens fresh and is reported as lost`.
- Each `cause` of a `turn_started`. Tests: `send() queues behind a running Turn and starts once it ends`; `a delivered Steer ends the Turn, then starts a fresh one with cause "steer"`; `a Background task finishing after the Turn opens a Turn caused by the Harness, paired start to end`.
- That a Local command is on the `menu`, and that its output is a `status` inside its Turn. Test: `a Local command sent as text runs as one ordinary paired Turn, and the menu lists it`.
- That a call to the question tool has no `tool_use`. Test: `the question tool produces no tool_use`.
- One `mcp_servers_unavailable` that names the server that didn't connect and leaves out the one that did. Test: `a declared MCP server that doesn't connect is reported by name, once, and the session still opens and answers`.
- One `compacted` for a compaction. Its token counts are not checked. Test: `a compaction carries the Context percentage when the Harness knows it, and never the one from before`.

`turn_ended` carries:

- `outcome`: `success`, `error` or `stopped`.
- `errors`: what the human should read when the outcome is `error`. Without it, the phone says only that the Turn failed. **Not enforced.**
- `durationMs`: how long the Turn took. **Not enforced.**
- `usage`: what this Turn alone used, whatever its outcome, when the Harness reports it. `inputTokens` leaves out cached tokens, which have their own fields. Leave out `costUsd` when the Harness doesn't report a cost in dollars. **Not enforced.**
- `contextPercentage`: see [Context percentage](#6-context-percentage).

### The eight guarantees

#### 1. Turn pairing

Every `turn_started` is followed by exactly one `turn_ended`. The Connector runs a Command, then waits for its Turn to end before it takes the next. A missing end would block the session for good.

- An ordinary Turn. Test: `an ordinary Turn starts and ends exactly once`.
- An SDK error or the SDK's process dying ends the Turn with `outcome: "error"`. Test: `a Turn that fails still ends exactly once`.
- A Stop. Test: `a Stopped Turn still ends exactly once`.
- A Command that was accepted but never reached the model, for example because the process died first, still gets a `turn_started` and a `turn_ended`. **Not enforced**, except for a Command queued when a Stop lands.

#### 2. Queueing, and Turns the Harness starts itself

- Text sent during a Turn waits, and its Turn starts after the running one ends. Test: `send() queues behind a running Turn and starts once it ends`.
- Several waiting texts run in the order they were sent, each as its own Turn. **Not enforced.**
- The Harness may start a Turn that nobody sent, for example when a Background task finishes. It is reported with `cause: "harness"` and paired like any other. Test: `a Background task finishing after the Turn opens a Turn caused by the Harness, paired start to end`.
- When a Background task wakes the Harness, its `task_settled` comes before the `turn_started`. The phone uses it to say what woke the Harness. **Not enforced.**
- A Stop ends a Turn the Harness started, just as it ends a Command's. **Not enforced.**

#### 3. Steering

A Steer truncates. A tool call that is already running finishes, the Turn ends there, and the Steer's text is the next thing the model acts on. An SDK mode that adds the message to the running Turn and lets the rest of that Turn carry on is not a Steer. Neither is cancelling the running tool call, which could leave an edit half done.

- A delivered Steer is reported as the running Turn's `turn_ended`, then `turn_started` with `cause: "steer"`, with no event between them. Test: `a delivered Steer ends the Turn, then starts a fresh one with cause "steer"`.
- A tool call that is already running is left to finish. **Not enforced.**
- The Turn that was cut short does not end as `stopped`. The Connector reads `stopped` as a Stop, which discards the Steer. **Not enforced.**
- `steer` throws when no Turn is running, or when it can't deliver the text for any other reason. A throw means that the Harness never received the text, and the Connector then runs it as an ordinary Command. **Not enforced.**
- Once `steer` has returned, the Steer gets a paired Turn even if the running Turn finished first or the SDK then refused the text. The exception is a Stop. **Not enforced.**
- The Connector sends at most one Steer into each Turn, and none while a Question is pending. The Steer's own Turn can be Steered again.

#### 4. Conversation

- `open` does not throw because the Conversation to resume is missing. It opens a fresh one and emits `conversation` with `resumed: false` and `lostPrevious: true`, so the human is told that the Harness has forgotten what came before. Test: `a missing Conversation opens fresh and is reported as lost`.
- A Conversation that was resumed is reported with `resumed: true`. A fresh one that replaces nothing has `resumed: false` and no `lostPrevious`. **Not enforced.**
- `open` throws, with the Harness's own message, for a sign-in, licence or managed-settings failure. A fresh Conversation would fail in the same way, and at this point the Connector can still exit before it prints a phone URL. **Not enforced.**

#### 5. Questions

The Harness asks the human through `onQuestion`, which resolves with the answer. If the SDK has no question tool, the Adapter registers one. If the SDK's tool has another shape, the Adapter converts it.

- `onQuestion` is called only inside a Turn, and the Turn goes on once it resolves. Test: `a Question is asked inside its Turn, and the Answer lets the Turn continue`.
- It is called for one Question at a time. If the model asks several at once, the Adapter waits for each answer before it asks the next. One call may hold several entries in `questions`. The phone shows only the latest Question, so an earlier one could never be answered. **Not enforced.**
- The Harness's question tool produces no `tool_use` event. The Question is what the phone shows. Test: `the question tool produces no tool_use`.
- The `signal` passed to `onQuestion` aborts on `stop()` and on `close()`. The promise then rejects, and the Turn ends as `stopped`. Test: `Stop aborts a pending Question's signal, and its Turn ends as stopped`. The `close()` case is **not enforced**.
- A rejection means that the Question went unanswered. It must not leave the Turn hanging. **Not enforced**, except after a Stop.
- `answers` is keyed by the text of each question. Test: `a Question is asked inside its Turn, and the Answer lets the Turn continue`.
- `response` is what the human typed in their own words, if anything. **Not enforced.**
- A Question that the Adapter asks itself, while it runs a Local command, has a `toolUseId` that starts with `CONNECTOR_QUESTION_ID_PREFIX`. After a Stop, the Connector tells the model about the Question it left unanswered. The prefix keeps out the ones the model never asked. **Not enforced.**

#### 6. Context percentage

The Adapter computes it, as a whole number, against the Harness's own limit. The Connector compares it with a configured threshold to decide when to warn the human.

- It is attached to a `turn_ended` whose outcome is `success`, when the Harness has a reading. Test: `a successful Turn ends with the Context percentage, against the Harness's own limit`.
- It is attached to `compacted`, when the Harness has a reading taken after the compaction. Test: `a compaction carries the Context percentage when the Harness knows it, and never the one from before`.
- It is left out when there is no such reading. An out-of-date number could raise a false warning. The same test covers `compacted`. The `turn_ended` case is **not enforced**.

#### 7. Local commands

- A Local command arrives through `send` as text, such as `/compact`, and runs as an ordinary paired Turn with `cause: "command"`. If the SDK would hand that text to the model instead, the Adapter recognises it and runs the command itself. Test: `a Local command sent as text runs as one ordinary paired Turn, and the menu lists it`.
- `/compact` works on every Harness, because Auto-compact sends it. If the SDK has no such command, the Adapter supplies one. **Not enforced.**
- A Local command passed to `steer` is not given to the model as a prompt. The Adapter runs it, or throws so that it is queued. **Not enforced.**
- `menu` lists only commands that the Harness can run from the phone. A command that needs the SDK's own terminal is left out. **Not enforced**, except that the same test checks that the menu lists the command it runs.

#### 8. Harness setup

A developer can declare the Skills, plugins, instruction files and MCP servers each Harness gets. The Connector reads the declaration, fetches what is missing and passes the result as `options.setup`. An Adapter never reads the declaration. It gives the Harness what the setup names, or refuses it, so that a developer never works with less than they asked for without knowing.

There is no opt-out. A Harness that can't take some kind of item refuses each one from `checkSetup`. The one exception is subagent definitions: the Connector leaves them out of the setup of a Harness that has none, before the Adapter sees it.

What the setup names arrives:

- The model gets every declared Skill and instruction file, in a resumed Conversation as well as a new one. Exactness test: `a declared Skill and instruction file reach the model, in a new Conversation and a resumed one`.
- The Connector reads a declared plugin itself, so `HarnessSetup` has no field for one. Its Skills are in `skills` and its subagent definitions in `agents`, each with the plugin's name. An Adapter never gives its SDK the plugin's own folder, which could bring the plugin's hooks and MCP servers. Exactness test: `a declared plugin brings its Skills and subagents, and no hook or MCP server, in a new Conversation and a resumed one`.
- On Claude, `${CLAUDE_PLUGIN_ROOT}` in a plugin's Skill or subagent definition leads to the plugin's own folder. The Adapter fills it in, because Claude leaves it as it is in a Skill under a bare name, and elsewhere would give a generated folder. Exactness test, on Claude: `${CLAUDE_PLUGIN_ROOT} in a plugin's Skill or subagent leads to the plugin's own folder, and a Skill keeps its files, in a new Conversation and a resumed one`.
- A subagent is called `<plugin>:<name>`. A Harness that has no subagent definitions, today Pi, is `false` in `TAKES_SUBAGENTS` in `src/harnessSetup.ts` and always gets an empty `agents`. The same test checks both, by whether the rig has `agents`. A name is read as YAML, so it may take up two lines. It may have spaces and most other characters; one that couldn't be part of a file's name is replaced by the name of the definition's file. Exactness test, for a Harness whose rig has `agents`: `a plugin's subagent answers to the name it gives itself, spaces and all, or to its file's if that one can't be used`.
- A relative path in a Skill that leads elsewhere in its plugin or repository leads to the real file, from the folder the model is told is the Skill's, and nothing it passes on the way is loaded. Give the SDK the Skill's own folder where it takes one, as Copilot and Pi do. Claude takes a bare name only from a `.claude/skills` folder, so its Adapter generates one that holds a copy of the SKILL.md and links to the rest of the Skill's folder, and nothing from outside it. In the copy, a path that leads out of the Skill's folder to something that exists is made absolute, and a note names the real folder. Exactness test: `a path that leads out of a declared Skill's folder leads to the real file, and brings in nothing else, in a new Conversation and a resumed one`.
- What a declaration names is only read. Nothing in a Skill's folder, or around it, is written to or has its permissions changed. The same test checks both, and so does this one, on Claude: `files and folders around a declared Skill keep their modes and contents, whatever they are called`.
- What lies beside a declared Skill is never offered, even if it turns into a Skill during the session. Exactness test, on Claude: `no Skill beside a declared one is offered, however its folder's name is written, or when it is added during the session`.
- The model can use the tools of every declared MCP server, in a resumed Conversation as well as a new one, and each secret reaches its server. Exactness test: `declared MCP servers answer with their secrets and no others start, in a new Conversation and a resumed one`. It covers `stdio` and `http`. A working `sse` server is **not enforced**.
- The setup's values are used as they are. Secrets are already expanded, so an SDK that expands `$NAME` by itself must be kept from doing it again. **Not enforced.**
- Subagents get the declared Skills and instruction files where the SDK allows it. Exactness test, only for a Harness whose rig has `subagent`, today Pi: `a subagent gets the session's Skills and instructions and no MCP server, in a new Conversation and a resumed one`. For the others it is **not enforced**.

What can't be honoured is refused:

- `checkSetup` returns the item, and `open` throws an error that names it. `open` checks for itself, with `refuseUnsupported` in `src/harnessSetup.ts`, so that the guarantee doesn't depend on the caller. Every Harness shows this for one item, even one that supports every kind of item, such as an MCP server whose name the Harness keeps for itself. Test: `a declared item the Harness can't honour is refused by name, by checkSetup() and by open()`.
- An item that the SDK would drop silently is refused, not left out. **Not enforced** beyond that one item.

An MCP server that will not connect is reported, not refused:

- `open` doesn't throw for it or wait for it, and Turns run without it. The first Turn may wait until every server has connected or failed, so that it has their tools. Exactness test: `an MCP server that never answers doesn't hold up the start of a session`. The Adapter emits one `mcp_servers_unavailable` that names it, with a reason. Test: `a declared MCP server that doesn't connect is reported by name, once, and the session still opens and answers`. Naming several is **not enforced**.
- A server that needs sign-in is reported in the same event, with a `reason` that says so. **Not enforced.**
- The Adapter only emits the event. The Connector masks the secrets in it, prints it and shows it on the phone. **Not enforced.**
- What a server logs may hold a secret, so it is not written anywhere unmasked. Exactness test, for the generated folder: `declared MCP servers answer with their secrets and no others start, in a new Conversation and a resumed one`.

Nothing else gets in. With a setup, even an empty one:

- The Harness gets the declared MCP servers and the Connector's own, and no server the user or the project configured. Exactness test: `declared MCP servers answer with their secrets and no others start, in a new Conversation and a resumed one`. The SDK's built-in servers stay out too, unless `setup.builtInMcpServers` is `true`. **Not enforced.** Copilot's GitHub server needs a login, so Copilot's contract tests check that one both ways. Claude and Pi have none.
- The project's own instruction files and Skills still load, and its commands and subagent definitions where the Harness reads them. "Project" means inside the Worktree, which is the git checkout that holds `projectDir`, or `projectDir` alone outside one.
- A declared Skill beats a project Skill of the same name. On Claude it is then called `declared:<name>`, and the bare name is turned off.
- The user's own Skills and instruction files, and anything above the Worktree, stay out.
- No hook or extension from a file runs. A Harness that can't turn one off refuses the setup and names the file. The refusal is **not enforced**.
- The project's settings can't redirect model requests or run a credential helper. A Harness that has to turn off the developer's own helper for that refuses the setup and names it. Exactness tests, on Claude: `the developer's own model and provider settings apply, over the project's, with no value on a command line`, `a project that starts redirecting model requests during a session is ignored, and says so`, and `every variable that Claude's host-managed mode ignores in settings is one the connector pins`. The last one fails when an SDK bump adds such a variable.
- The SDK's built-in Skills stay, unless `setup.builtInSkills` is `false`. A declared Skill beats a built-in one of the same name. Exactness tests, on Claude: `built-in Skills stay beside the declared ones, whatever the project says, and a declared or project Skill beats one of its name` and `built-in tools, subagents and Claude's own memory remain, beside the connector's tools, but no built-in Skill when they are declared off`; and on Copilot: `built-in Skills stay beside the declared ones, and a declared Skill beats one of its name` and `with built-in Skills declared off, the declared Skills are the only ones, in a new Conversation and a resumed one`. Copilot's bundled runtime offers no built-in Skills, so its two prove something only on an installed CLI. Pi has none.
- The Connector's own tools, Memory and Background tasks, and the developer's own model, provider and effort settings, work as they do without a setup. **Not enforced.**
- A Local command that reloads the Harness's files keeps the setup. **Not enforced.**

The four rules from the project's own files to hooks share one exactness test, run only for a Harness whose rig has `foundFiles`, today all of them: `the project's own files load and nobody else's do, in a new Conversation and a resumed one`.

Where things are kept:

- Any files the Adapter generates go in `setup.generatedDir`, which it empties on each `open`, and never in the project directory or the Harness's home folder. **Not enforced.**
- The values in `setup.secrets` stay off command lines wherever the SDK allows it. Exactness test: `declared MCP servers answer with their secrets and no others start, in a new Conversation and a resumed one`.

With no setup, nothing changes:

- Without `options.setup`, the Adapter gives the SDK what it would if Harness setups didn't exist, and the Harness takes whatever it finds for itself. Tests: `with no Harness setup declared, the SDK is given what it always was`; and the exactness test `without the declaration, neither reaches the model`. For a Harness whose SDK can't be scripted, today Pi, the first checks what reaches the model.

Current limits. An Adapter author should not copy these:

- **For Claude, the project includes the main clone.** In a linked Worktree, the main clone's `settings.local.json` applies, and its Skills, commands and subagents load when the Worktree has none. Exactness tests: `accepted leak: a Worktree with none of its own gets the main clone's Skills, commands and subagents`, and `accepted leak: the main clone's settings.local.json applies in a Worktree, but can't redirect model requests`.
- **On Claude, a variable that a project's settings set to redirect model requests is empty for the commands Claude runs too**, if the developer has no value for it. **Not enforced.**
- **A plugin brings only its Skills and subagent definitions.** Its commands, hooks and MCP servers are left out, and nothing says so.
- **On Claude, a path out of a Skill's folder that is written in one of its other files works only if the model follows the note** in the SKILL.md that names the real folder. The exactness test checks that the note is right, not that a model follows it.
- **On Claude, an edit to a declared SKILL.md applies from the next `open`**, because the session has a copy. **Not enforced.**
- **On Claude, a plugin whose Skills call each other as `<plugin>:<name>` breaks**, because declared Skills have bare names. **Not enforced.**
- **On Copilot, a subagent keeps the model its definition names**, even one that only Claude has, such as `sonnet`. **Not enforced.**
- **Signing in to an MCP server is not supported on any Harness.** A server that needs OAuth is reported as unavailable. A token given as a declared secret in `headers` works.
- **Managed policy still applies on every Harness.** Nothing the Adapter passes can turn it off. **Not enforced.**
- **Copilot organization instructions may still reach the model.** **Not enforced.**
- **On Copilot, an MCP server added to the user's configuration while a session is being created starts.** Exactness test: `accepted leak: an MCP server added to the user's configuration while a session is being created starts`.
- **The Harness's shell can read a declared secret**, because the Harness runs with the Connector's environment. Exactness test, on Copilot and Pi: `accepted leak: the Harness's shell can read a secret from the connector's environment`.
- **On Copilot, `checkSetup` can miss a Skill that the runtime drops**: one whose frontmatter nests more than about 128 levels or expands its aliases too far, or one that an installed CLI drops by rules the pinned runtime doesn't have. `verify` and `open` still refuse it. Exactness test for the rules it does apply: `the runtime loads and drops the same SKILL.md files as checkSetup() takes it to`.
- **A server that hangs holds up the first Turn on Claude and Copilot**, for as long as the SDK waits: about 30 seconds on Claude, and on Copilot about 65 seconds for `stdio` and 3 minutes for `http`. Copilot's bundled runtime then tries it once more. **Not enforced.**

## Required when the callback is supplied

The Connector supplies each of these as an optional member of `OpenOptions`. When a callback is present, the Adapter offers the matching tool to the model. When it is absent, the tool is not offered. **Not enforced** for the absent case.

### The Connector's tools

The Adapter registers the tool, passes each call to the callback, and returns the outcome to the model as text. The Connector does everything else, such as reading the file and uploading it.

| Tool | Callback | Text returned on success | Shared module in `src/harness/` |
| --- | --- | --- | --- |
| `show_image` | `onShowImage` | `IMAGE_SHOWN` | `showImageTool.ts` |
| `archive_file` | `onArchiveFile` | `archivedText(...)` | `archiveFileTool.ts` |
| `list_siblings` | `onListSiblings` | `siblingsText(...)` | `dispatchTools.ts` |
| `send_dispatch` | `onSendDispatch` | `DISPATCH_HELD` | `dispatchTools.ts` |
| `remember` | `onRemember` | `rememberedText(...)` | `memoryTools.ts` |
| `forget` | `onForget` | `forgottenText(...)` | `memoryTools.ts` |

`show_image` shows the human a picture. `archive_file` gives them a file to download. `list_siblings` lists the other sessions that `send_dispatch` can send a Dispatch to. `remember` and `forget` save and remove a Memory.

These rules apply to all six:

- Take the descriptions and result texts from the shared module, so that the model sees the same tool on every Harness. The tests below check the result texts. The descriptions are **not enforced**.
- A failed outcome is returned as a tool error whose text is the outcome's `reason`, so that the model can act on it. The tests below check this.
- Call the callback through the module's `forward...` function, which turns a thrown error into a failed outcome. **Not enforced.**
- Where the callback takes a `toolUseId`, pass the SDK's own id for the call. The phone uses it to put the picture or file where the call was made. The tests below check this for the four tools that have one.
- The `signal` aborts when the Turn is stopped or the session closes, so that nothing is sent to the phone after a Stop. **Not enforced.**

`show_image` tests:

- `a show_image call reaches onShowImage, and its success comes back as the tool result`
- `a show_image call reaches onShowImage, and its failure comes back as the tool result`

`archive_file` tests:

- `an archive_file call reaches onArchiveFile, and its success comes back as the tool result`
- `an archive_file call reaches onArchiveFile, and its failure comes back as the tool result`

`list_siblings` tests:

- `a list_siblings call reaches onListSiblings, and its list comes back as the tool result`
- `a list_siblings call reaches onListSiblings, and its empty list comes back as the tool result`
- `a list_siblings call reaches onListSiblings, and its failure comes back as the tool result`

`send_dispatch` tests:

- `a send_dispatch call reaches onSendDispatch, and its held confirmation comes back as the tool result`
- `a send_dispatch call reaches onSendDispatch, and its refusal comes back as the tool result`

A Dispatch that a human has accepted arrives through `send`, as text that begins by naming the session it came from. The Adapter gives the model that text unchanged. Test: `a promoted Dispatch's framing reaches the model whole, naming the session that sent it`.

`remember` tests:

- `a remember call reaches onRemember, and its success comes back as the tool result`
- `a remember call reaches onRemember, and its replacement success comes back as the tool result`
- `a remember call reaches onRemember, and its failure comes back as the tool result`
- `a remember call the store refuses comes back as the shared refusal and writes nothing`
- `a remember call into a folder that is not writable fails plainly, writes nothing, and is not reported as saved`

`forget` tests:

- `a forget call reaches onForget, and its success comes back as the tool result`
- `a forget call reaches onForget, and its failure comes back as the tool result`
- `a forget call against the store drops a Project memory from its index and keeps its file aside`
- `a forget call for a name that exists only in the other scope changes nothing`
- `a forget call against an unreadable memory folder fails plainly, changes nothing, and is not reported as forgotten`

### The startup text

`startupText()` resolves with text that tells the model which Memories exist and how to use them. The Adapter calls it while opening, and adds the text to what the model is given at the start, for example in the system prompt.

- The model is given the text whole. Test: `the memory text is given to the model at the start of a Session`.
- That applies to a resumed Conversation as well as a fresh one. **Not enforced** for a resumed one.
- If `startupText()` resolves with `undefined`, the Adapter adds nothing. **Not enforced.**
- The session still opens and answers when the Memory files can't be read. Tests: `a Session starts and answers with the memory folder missing, with no Memories`; `a Session starts and answers with the memory folder in a file's place, with no Memories`; `a Session starts and answers with the memory folder unreadable, with no Memories`.
- The text covers the Memories that apply to `projectDir`, and one unreadable scope doesn't hide the other. Tests: `a Project memory is told to Sessions in any worktree of its repository, beside the Global ones, and to no other repository`; `an unreadable project memory folder still leaves the global memories in the startup text`; `an unreadable global memory folder still leaves the project memories in the startup text`.

## Opt-outs

A Harness may opt out of two things, and declares each one in `capabilities`. Taking a [Harness setup](#8-harness-setup) is not one of them.

**`steer`**

- `true`: the Harness Steers as described in [Steering](#3-steering).
- `false`: it cannot truncate a Turn that way. The operation still exists, but the Connector never calls it, and a Command sent during a Turn waits for the Turn to end. Declare `false` rather than offer an SDK's additive mode. The shared Steer test passes without checking anything in this case. **Not enforced.**

**`memory`**

- `true`: the Harness takes the Connector's Memory. The Connector supplies `onRemember`, `onForget` and `startupText`, and the rules for them apply.
- `false`: the Harness keeps a memory of its own, and the Connector supplies none of the three. Two memories side by side could disagree. **Not enforced** by the shared suite.

## Wiring checklist

These are the changes outside the Adapter. The type checker reports the ones marked *(checked)* if they are missing once the new kind or provider type is declared.

- [ ] **Harness kind**: add it to `HARNESS_KINDS` in `src/harness/types.ts`.
- [ ] **Factory**: add a case to `createHarness` in `src/harness/create.ts`, and a provider to `DEFAULT_PROVIDERS` there, which `rc-agent check` uses when the config is for another Harness *(checked)*.
- [ ] **Accepted providers**: list the provider types the Harness runs on in `HARNESS_PROVIDERS` in `src/config.ts` *(checked)*.
- [ ] **Config parsing**: make `loadConfig` in `src/config.ts` read any setting only this Harness has, and reject it for the others. Cover it with config tests.
- [ ] **Provider type**, only if the Harness needs a new one:
  - Define its config type and add it to `ProviderConfig` in `src/provider.ts`.
  - Add it to `PROVIDER_TYPES` in `src/config.ts`, and to the error message that names the accepted types. The type checker does not catch these.
  - Give it a branch in `loadConfig`. The last branch there treats any remaining type as Copilot, so the type checker does not catch this either.
  - Add it to `impliedHarness`, which picks the Harness when the config names none *(checked)*.
  - Add it to `relayProvider`, which says what the relay is told *(checked)*.
- [ ] **Subagents**: say in `TAKES_SUBAGENTS` in `src/harnessSetup.ts` whether the Harness takes subagent definitions *(checked)*.
- [ ] **Display name**: add it to `HARNESS_LABEL` in `src/cli/commands.ts` *(checked)*.
- [ ] **SDK dependency**: pin it to an exact version in `package.json`, with no `^` or `~`, so that people run the version that was tested. If it can't be bundled, list it under `external` in `build.mjs`.
- [ ] **Guarantee-suite rig**: supply a `HarnessGuaranteeRig`, which builds the Adapter on a scripted SDK for each situation the suite tests, and run the suite with it. Supply every hook this contract calls for. A test whose hook is missing is skipped, and a skipped test proves nothing, so a separate test goes through `HARNESS_KINDS` and fails for a kind whose rig is missing or incomplete. It holds the fake Harness's rig, `test/fakeRig.ts`, to every hook. Register the new rig with it. The Memory hooks are needed only when `capabilities.memory` is `true`. Every other hook is needed for every kind, the three for a Harness setup included: `makeRefusingHarness`, `makeUnreachableServerHarness` and `makeUndeclaredHarness`.
- [ ] **Exactness rig**: supply an `ExactnessRig`, which runs the Adapter on the real, pinned SDK runtime with a throwaway home and a local fake model. Include `foundFiles`, which puts files everywhere the Harness looks by itself, `agents` if the Harness has subagent definitions, and `subagent` if the Harness's subagents are processes of their own. Run the suite with it from `test/setup/<kind>.setup.ts`, and register it in `test/setup/rigs.setup.ts`. `npm run test:setup` fails for a kind with no rig, no such file or no `foundFiles`. It needs no credential, so nothing in it may skip.
- [ ] **Translation tests**: feed the Adapter input recorded from the real SDK, and check the events that come out. Cover the rules marked "Not enforced" here too.
- [ ] **Contract test**: add a `test/contract/*.contract.ts` file that runs the Adapter against the real, pinned SDK, and run it with `npm run test:contract` after every version bump. With no credential it must skip, not pass, so that nobody mistakes an unchecked version for a checked one. Include a Turn with a declared setup on the stored login, using `answersFromDeclaredSetup` in `test/contract/declaredSetup.ts`.
- [ ] **README**: document how to configure and sign in to the Harness.
- [ ] **Relay and phone client**: they must also accept the new Harness. That is a separate change, outside this repository.
