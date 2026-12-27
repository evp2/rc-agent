# Engine contract

What an Adapter must provide so that the Connector can drive a new Engine, and what else to change in this repository.

`src/engine/types.ts` is the authority on shape: names, parameters and fields. The shared guarantee suite, `runEngineGuaranteeSuite`, is the authority on behaviour. This document states the rules and the reasons that neither one spells out.

The worked example is the fake Engine in `src/engine/fakeEngine.ts`. It implements this interface with no SDK behind it. The test that uses it scripts what the Engine announces and what each Turn does; the queue, Steer, Stop, Kill and event stream are real.

## Terms

- **Connector**: the program in this repository. It runs on a developer's machine, takes instructions sent from a phone, has an Engine carry them out, and reports back.
- **Relay**: the hosted service between the Connector and the phone.
- **Engine**: an agent SDK the Connector can drive, such as Claude, Copilot or Pi.
- **Adapter**: the code that makes one Engine meet this contract.
- **Provider**: the account that hosts the model, such as Anthropic or Amazon Bedrock. One Engine may run on several.
- **Engine session**: what `open` returns. The Connector opens one and keeps it for its whole life.
- **Conversation**: what the Engine remembers. It has an id, and can be resumed after the Connector restarts.
- **Command**: one instruction for the Engine, as text.
- **Turn**: one stretch of the Engine working, from `turn_started` to `turn_ended`.
- **Steer**: a Command that cuts the running Turn short and then runs as a Turn of its own.
- **Stop**: the human's request to end the running Turn.
- **Background task**: work the Engine started that runs on its own and may outlive the Turn, such as a dev server.
- **Kill**: the human's request to end one Background task.
- **Question**: something the human must answer before the Turn can go on.
- **Local command**: a slash command, such as `/compact`, that is carried out without being given to the model as a prompt.
- **Skill**: a named capability the human can invoke with a slash command, which the model does carry out.
- **Auto-compact**: a `/compact` that the Connector submits itself after a configured idle time.
- **Context percentage**: how full the model's context window is.
- **Memory**: a short note, kept in files by the Connector, that later sessions are told about.
- **Dispatch**: an instruction one session sends to another. It runs only if a human accepts it there.

## How to read the rules

There are three groups:

1. [Always required](#always-required): the operations, the events and the seven guarantees.
2. [Required when the callback is supplied](#required-when-the-callback-is-supplied): the Connector's own tools and the startup text.
3. [Opt-outs](#opt-outs): `capabilities.steer` and `capabilities.memory`, and no others.

Each rule ends with the title of the shared test that enforces it, or with **Not enforced**. "Not enforced" means the shared suite has no test for the rule, so a passing suite says nothing about it: test it in the Adapter's own tests. When the suite runs, it puts the Engine's name and a colon in front of each title.

## Always required

### Operations on the Engine

**`kind`** is the Engine's entry in `ENGINE_KINDS`. **`capabilities`** holds the two [opt-outs](#opt-outs).

**`verify()`** checks that the Engine can run at all.

- It throws, with a message that tells the human what to fix, when nobody is signed in or the Engine cannot start. The Connector calls it before it creates a relay session, so a Connector that could never answer fails before it prints a phone URL. **Not enforced.**
- It may leave a licence or policy refusal for `open` to report. **Not enforced.**
- If it throws, it leaves no process running. **Not enforced.**

**`open(options)`** starts the Engine session, in `options.projectDir`.

- It opens a fresh Conversation when the one named by `options.resume` is missing. It throws when a fresh one could not work either. See [Conversation](#4-conversation).
- If it throws, it leaves no process running. **Not enforced.**
- Before it resolves, it calls none of the callbacks except `startupText`. The Connector is not ready to serve the others until it has the session. **Not enforced.**
- It runs the Engine with every permission granted. Nobody can answer a permission prompt, so a Turn that raised one would hang. **Not enforced.**

### Operations on the Engine session

**`send(text)`** starts a Turn, or queues the text behind the running one. See [Queueing](#2-queueing-and-turns-the-engine-starts-itself).

- It may be called at any time and does not throw. Text that cannot be run is reported as a Turn that ends with `outcome: "error"`. **Not enforced.**
- After `close()` it does nothing. **Not enforced.**

**`steer(text)`** cuts the running Turn short. See [Steering](#3-steering).

**`stop()`** interrupts the running Turn. It returns at once, and the events report the result.

- The running Turn ends with `outcome: "stopped"`. So does each Command queued behind it: each is reported as a `turn_started` and a `turn_ended`, so that whoever sent it hears how it ended. Test: `Stop also ends a Command queued behind the stopped Turn, pairing its Turn as stopped`.
- Every live Background task is ended, and settles once as `stopped`, before the Turn's `turn_ended`. Tests: `Stop ends every running Background task`; `Stop settles every live Background task stopped before the Turn's end, once`. Both run a single task, so settling several is **not enforced**.
- A task that a Stop ended does not wake the Engine into a new Turn. The human has just asked for that work to stop. **Not enforced.**
- A pending Question is withdrawn. See [Questions](#5-questions). Test: `Stop aborts a pending Question's signal, and its Turn ends as stopped`.
- A Steer that has not started yet is discarded. The Adapter may report it as a stopped Turn, but does not have to. **Not enforced.**
- Text sent after the call runs normally, even if the stopped Turn has not finished ending. **Not enforced.**
- It is idempotent, and does nothing when there is nothing to stop. **Not enforced.**

**`killTask(taskId)`** ends one Background task. It may be called during a Turn or between Turns.

- The task settles once, as `stopped`, and a running Turn carries on. Test: `Kill ends one Background task and the Turn keeps running`.
- An unknown or already settled id does nothing. Test: `Kill of an unknown or already settled task id does nothing`.
- It does not reject when the SDK refuses the request. **Not enforced.**

**`close()`** ends the Engine session. The Connector calls it once, when it shuts down.

- A Turn still running gets its `turn_ended`, then the event stream ends. Commands still queued need not be reported. **Not enforced**, except that the stream of an idle session ends. Test: `an ordinary Turn starts and ends exactly once`.
- The event stream ends even if part of the cleanup fails. The Connector waits for the end of the stream before it exits, so a stream that stays open hangs the shutdown. **Not enforced.**
- Background tasks are ended, because nothing would be left to report on them. They need not be reported as settled: the Connector reports any it still counts as running as interrupted when it next starts. **Not enforced.**

### Events

**`events`** is one stream for the whole Engine session, read by one reader.

- Events are kept from the moment the session exists, because the Connector starts reading only after `open` resolves. `AsyncQueue` in `src/asyncQueue.ts` does this. **Not enforced.**
- The stream ends only after `close()`. The Connector does not open a second session, so an earlier end would leave it with an Engine it can't hear. After the SDK's process dies, the stream stays open and later Commands are still reported. **Not enforced.**

`turn_started` and `turn_ended` mark a Turn's edges. `assistant_text`, `tool_use` and `tool_result` belong inside a Turn. The other events may also arrive between Turns.

| Event | When to emit it |
| --- | --- |
| `conversation` | Once the Conversation's id can be resumed, which may be as late as the first Turn. Again if the id changes. The Connector saves the latest id and passes it as `resume` after a restart. |
| `announce` | When the model is known, and whenever it changes. `permissionMode` is the `PERMISSION_MODE` constant's value. Repeating it is harmless: the Connector shows it only when it differs from the last one or after an hour without one. |
| `menu` | Soon after the session opens, and whenever the lists change. Each one replaces the last. Names have no leading slash. |
| `turn_started` | When a Turn begins. `cause` is `command` for text from `send`, `steer` for text from `steer`, and `engine` for a Turn nobody sent. The Connector matches a Command to its Turn by cause, so a wrong cause leaves that Command waiting. |
| `assistant_text` | For each piece of text the model writes to the human. Each event is a whole piece, not a fragment to be joined to the next. |
| `tool_use` | When a tool call starts, except a call to the Engine's own question tool. |
| `tool_result` | When that call returns, with the same `toolUseId`. |
| `status` | For a line the human should see that the model did not write, such as a Local command's output. |
| `compacting` | Before the Engine compacts on its own, with `trigger: "auto"`. The phone shows this as the context window having filled up. `trigger: "manual"` is optional and is not shown. |
| `compacted` | After a compaction succeeds, with the token counts the Engine knows. Report a failed one with `status`. |
| `task_started` | Once per Background task. `toolUseId` is the tool call that started it, when known. Set `ambient` for the Engine's own housekeeping, which gets no card in the phone's transcript. |
| `task_settled` | Once per started task, when it is over for any reason, including the SDK's process dying. The phone shows a task as running until this arrives. The one exception is `close()`. |
| `tasks_changed` | Whenever the set of live Background tasks changes, with the whole set. Each one replaces the last. |
| `turn_ended` | When a Turn is over. See below. |

The shared suite checks these parts of the table. Everything else in it is **Not enforced**.

- The order and pairing of `turn_started`, `turn_ended`, `task_started` and `task_settled`, in the tests named elsewhere in this document.
- `conversation` for a missing Conversation. Test: `a missing Conversation opens fresh and is reported as lost`.
- Each `cause` of a `turn_started`. Tests: `send() queues behind a running Turn and starts once it ends`; `a delivered Steer ends the Turn, then starts a fresh one with cause "steer"`; `a Background task finishing after the Turn opens a Turn caused by the Engine, paired start to end`.
- That a Local command is on the `menu`, and that its output is a `status` inside its Turn. Test: `a Local command sent as text runs as one ordinary paired Turn, and the menu lists it`.
- That a call to the question tool has no `tool_use`. Test: `the question tool produces no tool_use`.
- One `compacted` for a compaction. Its token counts are not checked. Test: `a compaction carries the Context percentage when the Engine knows it, and never the one from before`.

`turn_ended` carries:

- `outcome`: `success`, `error` or `stopped`.
- `errors`: what the human should read when the outcome is `error`. Without it, the phone says only that the Turn failed. **Not enforced.**
- `durationMs`: how long the Turn took. **Not enforced.**
- `usage`: what this Turn alone used, whatever its outcome, when the Engine reports it. `inputTokens` leaves out cached tokens, which have their own fields. Leave out `costUsd` when the Engine doesn't report a cost in dollars. **Not enforced.**
- `contextPercentage`: see [Context percentage](#6-context-percentage).

### The seven guarantees

#### 1. Turn pairing

Every `turn_started` is followed by exactly one `turn_ended`. The Connector runs a Command, then waits for its Turn to end before it takes the next. A missing end would block the session for good.

- An ordinary Turn. Test: `an ordinary Turn starts and ends exactly once`.
- An SDK error or the SDK's process dying ends the Turn with `outcome: "error"`. Test: `a Turn that fails still ends exactly once`.
- A Stop. Test: `a Stopped Turn still ends exactly once`.
- A Command that was accepted but never reached the model, for example because the process died first, still gets a `turn_started` and a `turn_ended`. **Not enforced**, except for a Command queued when a Stop lands.

#### 2. Queueing, and Turns the Engine starts itself

- Text sent during a Turn waits, and its Turn starts after the running one ends. Test: `send() queues behind a running Turn and starts once it ends`.
- Several waiting texts run in the order they were sent, each as its own Turn. **Not enforced.**
- The Engine may start a Turn that nobody sent, for example when a Background task finishes. It is reported with `cause: "engine"` and paired like any other. Test: `a Background task finishing after the Turn opens a Turn caused by the Engine, paired start to end`.
- When a Background task wakes the Engine, its `task_settled` comes before the `turn_started`. The phone uses it to say what woke the Engine. **Not enforced.**
- A Stop ends a Turn the Engine started, just as it ends a Command's. **Not enforced.**

#### 3. Steering

A Steer truncates. A tool call that is already running finishes, the Turn ends there, and the Steer's text is the next thing the model acts on. An SDK mode that adds the message to the running Turn and lets the rest of that Turn carry on is not a Steer. Neither is cancelling the running tool call, which could leave an edit half done.

- A delivered Steer is reported as the running Turn's `turn_ended`, then `turn_started` with `cause: "steer"`, with no event between them. Test: `a delivered Steer ends the Turn, then starts a fresh one with cause "steer"`.
- A tool call that is already running is left to finish. **Not enforced.**
- The Turn that was cut short does not end as `stopped`. The Connector reads `stopped` as a Stop, which discards the Steer. **Not enforced.**
- `steer` throws when no Turn is running, or when it can't deliver the text for any other reason. A throw means that the Engine never received the text, and the Connector then runs it as an ordinary Command. **Not enforced.**
- Once `steer` has returned, the Steer gets a paired Turn even if the running Turn finished first or the SDK then refused the text. The exception is a Stop. **Not enforced.**
- The Connector sends at most one Steer into each Turn, and none while a Question is pending. The Steer's own Turn can be Steered again.

#### 4. Conversation

- `open` does not throw because the Conversation to resume is missing. It opens a fresh one and emits `conversation` with `resumed: false` and `lostPrevious: true`, so the human is told that the Engine has forgotten what came before. Test: `a missing Conversation opens fresh and is reported as lost`.
- A Conversation that was resumed is reported with `resumed: true`. A fresh one that replaces nothing has `resumed: false` and no `lostPrevious`. **Not enforced.**
- `open` throws, with the Engine's own message, for a sign-in, licence or managed-settings failure. A fresh Conversation would fail in the same way, and at this point the Connector can still exit before it prints a phone URL. **Not enforced.**

#### 5. Questions

The Engine asks the human through `onQuestion`, which resolves with the answer. If the SDK has no question tool, the Adapter registers one. If the SDK's tool has another shape, the Adapter converts it.

- `onQuestion` is called only inside a Turn, and the Turn goes on once it resolves. Test: `a Question is asked inside its Turn, and the Answer lets the Turn continue`.
- It is called for one Question at a time. If the model asks several at once, the Adapter waits for each answer before it asks the next. One call may hold several entries in `questions`. The phone shows only the latest Question, so an earlier one could never be answered. **Not enforced.**
- The Engine's question tool produces no `tool_use` event. The Question is what the phone shows. Test: `the question tool produces no tool_use`.
- The `signal` passed to `onQuestion` aborts on `stop()` and on `close()`. The promise then rejects, and the Turn ends as `stopped`. Test: `Stop aborts a pending Question's signal, and its Turn ends as stopped`. The `close()` case is **not enforced**.
- A rejection means that the Question went unanswered. It must not leave the Turn hanging. **Not enforced**, except after a Stop.
- `answers` is keyed by the text of each question. Test: `a Question is asked inside its Turn, and the Answer lets the Turn continue`.
- `response` is what the human typed in their own words, if anything. **Not enforced.**
- A Question that the Adapter asks itself, while it runs a Local command, has a `toolUseId` that starts with `CONNECTOR_QUESTION_ID_PREFIX`. After a Stop, the Connector tells the model about the Question it left unanswered. The prefix keeps out the ones the model never asked. **Not enforced.**

#### 6. Context percentage

The Adapter computes it, as a whole number, against the Engine's own limit. The Connector compares it with a configured threshold to decide when to warn the human.

- It is attached to a `turn_ended` whose outcome is `success`, when the Engine has a reading. Test: `a successful Turn ends with the Context percentage, against the Engine's own limit`.
- It is attached to `compacted`, when the Engine has a reading taken after the compaction. Test: `a compaction carries the Context percentage when the Engine knows it, and never the one from before`.
- It is left out when there is no such reading. An out-of-date number could raise a false warning. The same test covers `compacted`. The `turn_ended` case is **not enforced**.

#### 7. Local commands

- A Local command arrives through `send` as text, such as `/compact`, and runs as an ordinary paired Turn with `cause: "command"`. If the SDK would hand that text to the model instead, the Adapter recognises it and runs the command itself. Test: `a Local command sent as text runs as one ordinary paired Turn, and the menu lists it`.
- `/compact` works on every Engine, because Auto-compact sends it. If the SDK has no such command, the Adapter supplies one. **Not enforced.**
- A Local command passed to `steer` is not given to the model as a prompt. The Adapter runs it, or throws so that it is queued. **Not enforced.**
- `menu` lists only commands that the Engine can run from the phone. A command that needs the SDK's own terminal is left out. **Not enforced**, except that the same test checks that the menu lists the command it runs.

## Required when the callback is supplied

The Connector supplies each of these as an optional member of `OpenOptions`. When a callback is present, the Adapter offers the matching tool to the model. When it is absent, the tool is not offered. **Not enforced** for the absent case.

### The Connector's tools

The Adapter registers the tool, passes each call to the callback, and returns the outcome to the model as text. The Connector does everything else, such as reading the file and uploading it.

| Tool | Callback | Text returned on success | Shared module in `src/engine/` |
| --- | --- | --- | --- |
| `show_image` | `onShowImage` | `IMAGE_SHOWN` | `showImageTool.ts` |
| `archive_file` | `onArchiveFile` | `archivedText(...)` | `archiveFileTool.ts` |
| `list_siblings` | `onListSiblings` | `siblingsText(...)` | `dispatchTools.ts` |
| `send_dispatch` | `onSendDispatch` | `DISPATCH_HELD` | `dispatchTools.ts` |
| `remember` | `onRemember` | `rememberedText(...)` | `memoryTools.ts` |
| `forget` | `onForget` | `forgottenText(...)` | `memoryTools.ts` |

`show_image` shows the human a picture. `archive_file` gives them a file to download. `list_siblings` lists the other sessions that `send_dispatch` can send a Dispatch to. `remember` and `forget` save and remove a Memory.

These rules apply to all six:

- Take the descriptions and result texts from the shared module, so that the model sees the same tool on every Engine. The tests below check the result texts. The descriptions are **not enforced**.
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

An Engine may opt out of two things, and declares each one in `capabilities`.

**`steer`**

- `true`: the Engine Steers as described in [Steering](#3-steering).
- `false`: it cannot truncate a Turn that way. The operation still exists, but the Connector never calls it, and a Command sent during a Turn waits for the Turn to end. Declare `false` rather than offer an SDK's additive mode. The shared Steer test passes without checking anything in this case. **Not enforced.**

**`memory`**

- `true`: the Engine takes the Connector's Memory. The Connector supplies `onRemember`, `onForget` and `startupText`, and the rules for them apply.
- `false`: the Engine keeps a memory of its own, and the Connector supplies none of the three. Two memories side by side could disagree. **Not enforced** by the shared suite.

## Wiring checklist

These are the changes outside the Adapter. The type checker reports the ones marked *(checked)* if they are missing once the new kind or provider type is declared.

- [ ] **Engine kind**: add it to `ENGINE_KINDS` in `src/engine/types.ts`.
- [ ] **Factory**: add a case to `createEngine` in `src/engine/create.ts` *(checked)*.
- [ ] **Accepted providers**: list the provider types the Engine runs on in `ENGINE_PROVIDERS` in `src/config.ts` *(checked)*.
- [ ] **Config parsing**: make `loadConfig` in `src/config.ts` read any setting only this Engine has, and reject it for the others. Cover it with config tests.
- [ ] **Provider type**, only if the Engine needs a new one:
  - Define its config type and add it to `ProviderConfig` in `src/provider.ts`.
  - Add it to `PROVIDER_TYPES` in `src/config.ts`, and to the error message that names the accepted types. The type checker does not catch these.
  - Give it a branch in `loadConfig`. The last branch there treats any remaining type as Copilot, so the type checker does not catch this either.
  - Add it to `impliedEngine`, which picks the Engine when the config names none *(checked)*.
  - Add it to `relayProvider`, which says what the relay is told *(checked)*.
- [ ] **Display name**: add it to `ENGINE_LABEL` in `src/cli/commands.ts` *(checked)*.
- [ ] **SDK dependency**: pin it to an exact version in `package.json`, with no `^` or `~`, so that people run the version that was tested. If it can't be bundled, list it under `external` in `build.mjs`.
- [ ] **Guarantee-suite harness**: supply an `EngineGuaranteeHarness`, which builds the Adapter on a scripted SDK for each situation the suite tests, and run the suite with it. Supply every hook this contract calls for. A test whose hook is missing is skipped, and a skipped test proves nothing, so a separate test goes through `ENGINE_KINDS` and fails for a kind whose harness is missing or incomplete. It holds the fake Engine's harness, `test/fakeHarness.ts`, to every hook. Register the new harness with it. The Memory hooks are needed only when `capabilities.memory` is `true`.
- [ ] **Translation tests**: feed the Adapter input recorded from the real SDK, and check the events that come out. Cover the rules marked "Not enforced" here too.
- [ ] **Contract test**: add a `test/contract/*.contract.ts` file that runs the Adapter against the real, pinned SDK, and run it with `npm run test:contract` after every version bump. With no credential it must skip, not pass, so that nobody mistakes an unchecked version for a checked one.
- [ ] **README**: document how to configure and sign in to the Engine.
- [ ] **Relay and phone client**: they must also accept the new Engine. That is a separate change, outside this repository.
