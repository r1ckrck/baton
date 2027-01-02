# Constraints

Claude Code's mod engine (2.1.353), axon's rpc mode and Windows, as tested. Read before you change `hooks/register.ts`.

## The agent and its steps
- **A step answered without `next` makes no request**, and has no timeout while it yields a chunk at least every 60 s (seen for 15 min). baton yields every 30 s.
- **Start through the Agent tool only.** Main gets no completion notice for an agent the mod starts with `$.agent.spawn`.
- **`agent.spawn`:** `parentAgentId` is absent only when main spawns. The `description` passed to `next` is what the row shows. Two Agent calls in one message both arrive before either agent's first step. A resume of a busy agent passes here too, with `e.resume.agentId`; let it through, or questions can't be answered.
- **The agent type's `model` takes a non-Claude id**, since no request is made; the view's header shows it.
- **Some sessions require a hand-back.** A server-side switch gives background agents a `SubagentHandback` tool (`{ message }`); final text is then not delivered, and the engine starts more turns with no new user row. baton calls it as the agent's own call (`$.agent.call`), which is refused where the agent has none. The tool can't be listed or hidden. `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` turns the switch off, so the plain e2e never sees it; `E2E_LIKE_REAL=1` does.
- **A stop can land between two steps**: x while the row tool's call waits on auto mode's classifier. No step signal fires and no `turn.step` follows, but `turn.complete` still comes.
- **A message typed to a running agent** never passes `prompt.submit`. The engine folds it into the next step, wrapped as "The user sent a new message while you were working: …", or starts a new turn with it if no step follows. baton reads the agent's user rows at the end of a run to find it.
- **The engine asks Haiku for a progress label** for a background agent, through `http.fetch` with origin `engine`. Session-title requests come the same way and belong to main.

## `$`
- **A stopped step's `$` rejects every call**, a timer started from it included, and a timer of a hook that ended may never fire. Work that outlives a step goes to the worker started at `session.start`.
- **`$` can't be stored in a variable**, only passed to a function declared at the top of the file.
- **What main sends to a running agent isn't in `$.session.messages`.** The engine folds it into the agent's next step and raises `session.receive` with the agent's id; after the last step it starts a new turn, whose `turn.start` text holds it, wrapped ("The coordinator sent a message while you were working:"). A line typed in the agent's view is in `$.session.messages`, and raises no `session.receive`.
- **A Bash call at its time limit isn't ended but moved to the background**, with a `backgroundTaskId`. `TaskStop` on that id ends it.
- **A hook has 40 s of its own time per step, 10 s in some builds** (`HookBudget` in the engine's types). `$.clock` waits and waits on a plain promise, such as the worker's, count; yields and other `$` calls in flight don't. Past it the engine drops baton's step and asks Claude's API for axon's model. So a step runs the diff, the checks and the report itself, and leaves the copy to hall to the worker. Schedule delays with `$.clock.after`.
- **A reload kills held children** (`$.process.open`). The old copy's read rejects without the step's signal aborting, which tells a reload from a cancel.
- **`$.tool.list()` has no input schema for a plugin's tools**, so roster's version comes from `installed_plugins.json`. That is what's installed, not what the session loaded: one still running a roster before 0.4.8 would deliver a mirror as a message.

## Display
- `$.session.append` notices show only in the detailed view (ctrl+o). Thinking chunks show as the spinner. Text chunks draw as replies, and count as the agent's tokens in the row.
- A `tool` chunk to a registered tool draws as a row with its result. The transcript gets a step only when it ends.
- Each block in a step needs its own `index` (text 0, tool 1, heartbeat 2); a shared one makes the call unparsable.
- The block of older prompts in some views is the engine's: it copies the coordinator's typed prompts into every agent's transcript. baton can't change it.

## axon
- **rpc:** split stdout on LF only, because JSON strings may hold U+2028. The guard's live-command question arrives as a `confirm` titled "Goes live".
- Don't pass `--thinking`: axon sets the level per prompt.
- **Ending axon:** axon stops what axon's shell started, at axon's exit and at SIGTERM. axon needs up to axon's `EXIT_GRACE_MS` for this, which `AXON_EXIT_GRACE_MS` mirrors (`tests/axon.node.ts` compares them where axon is beside baton); a kill sooner leaves a dropped turn in the model server's line. Groups still in `running.json` belong to an axon killed before its cleanup, and baton ends them. A stop is reported at once, so an aborted axon may still be ending beside a new handoff; a follow-up on the same session waits for it.
- At session end only `$.process.close` runs. It ends axon's tree; jobs outside that tree are axon's exit handler's.
- **Real axon shares cortex with axon's scored suites.** Run real-axon checks only after axon sends "gap open", keep them short, and send "done".

## Windows
- There is no HOME; use USERPROFILE.
- Node can't start a `.cmd` without a shell, so baton runs `axon.cmd` under `cmd.exe /d /s /c`. `/s` strips the wrong quotes around a path with a space, so baton refuses such a path.
- A signal ends `cmd.exe` at once, after which `taskkill /T` can't reach axon under it, so taskkill runs first. `tasklist` says whether the pid is still axon's.
- `$.process.signal` has no groups, and `taskkill /T` misses jobs started through Git Bash. axon's shell ends those itself, or lists them in `running.json`.

## Known limits
- A follow-up while the last axon is still ending waits for that end, up to about 21 s if axon hangs. In a build with the 10 s hook budget the step is dropped: the agent fails and the follow-up must be sent again.
- In a sparse checkout, a new file outside the chosen folders makes `git add` fail: that handoff has no snapshot, diff or revert, and the report says so.
- A revert while another git command holds `index.lock` removes the files axon added, then fails before it restores the changed ones. Run it again once the lock is gone.
- A stop whose diff takes long: main hears at once that the agent stopped, without baton's report; `result.md` has it once the diff is done.
- A reload during a check frees the slot while the check runs, so a new handoff can start beside it.
- A stop during the diff after axon asked a question leaves axon open until the next handoff starts.
- A session closed during a check records the handoff as done.
