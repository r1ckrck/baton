# Constraints

Claude Code 2.1.353 mod engine, as tested. Read before changing `hooks/register.ts`.

- **Some sessions require a hand-back.** A server-side switch, off when `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC` is set, gives background agents a `SubagentHandback` tool (`{ message }`). With it on, final text is not delivered: the notice says the agent "ended without delivering a report", and the engine starts more turns with no new user row. baton calls the tool as the agent's own call (`$.agent.call`); it is refused where the agent has none. The report then arrives as the agent's message, and the notice only points at it. The tool is not in `$.tool.list()`, and `tool.offer` is never asked for an agent whose steps make no request, so the tool can't be hidden.
- **`$.tool.list()` carries no input schema for a plugin's tools**, so roster's version comes from `~/.claude/plugins/installed_plugins.json`. That file shows what's installed, not what this session loaded: a session still running a roster older than 0.4.8 after an update on disk would deliver a mirror as a message.
- **Real-configuration checks:** `E2E_LIKE_REAL=1` runs auto mode, roster on, the switch reachable, and the real main model. The stripped e2e can't see the hand-back requirement, and auto mode's checks need a real main model.
- **Spawner:** `agent.spawn`'s `parentAgentId` is absent only when main's own loop spawns. The `description` a hook passes to `next` is what the row shows. The agent type's `model` takes a non-Claude id (Pi's model); nothing resolves it, since no request is made, and the view's header shows it.
- **Thinking chunks' text counts as the agent's tokens** in the row and the notice. baton's heartbeat carries a single space.
- **Start through the Agent tool only.** An agent started by the mod's own `$.agent.spawn` finishes, but main gets no completion notice. baton never spawns; the model does.
- **A step answered without `next` makes no request.** The engine records it with `answeredWithoutRequest: true`. A single yielded step ran 15 min with no timeout while it yielded a chunk at least every 60 s; baton keeps a 30 s heartbeat.
- **`$.clock.sleep` counts against the hook's budget; waits on `$` calls and yields don't.** Wait on Pi's output; schedule delays with `$.clock.after`.
- **Lines typed into a running agent's view are queued.** They never pass `prompt.submit`. They arrive after the step ends, wrapped as "The user sent a new message while you were working: …", and start a new turn (`followUpText` unwraps them).
- **A resume of a busy agent passes `agent.spawn`** with `e.resume.agentId`. The one-at-a-time check must let it through, or questions can't be answered.
- **Display:** `$.session.append` system notices show only in the detailed view (ctrl+o). Thinking chunks show as the spinner and a token count, never as text. The step's final text draws as an assistant reply.
- **A stopped step's `$` rejects every call**, a timer started from it included. The report of a stopped handoff is built by a worker that `session.start` starts with its own `$`. `$` can't be stored in a variable, only passed to a function declared at the top of the file.
- **Two Agent calls in one message** both reach `agent.spawn` before either agent's first step. The one-at-a-time slot is taken before `next`.
- **A reload kills held children** (`$.process.open`). The old copy's read rejects without the step's signal aborting; that tells a reload from a cancel.
- **Engine model requests pass `http.fetch`** with origin `engine`. A background agent gets a Haiku progress-label request ("progress label for a background agent", `<task>` holding its latest user text), mostly on follow-up turns. Session-title requests belong to main, not baton.
- **Pi rpc:** split stdout on LF only (JSON strings may hold U+2028). The guard's live-command ask arrives as a `confirm` titled "Goes live", because rpc mode has `ctx.hasUI` true. Don't pass `--thinking`: pi-kit's mode router sets the level per prompt.
- **Cortex is shared with pi-kit's scored suites.** Run real-Pi checks only after pi-kit sends "gap open", keep them short, and send "done".
