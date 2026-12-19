# Spike findings (Claude Code 2.1.353, macOS, terminal)

The test session ran off-screen in a pseudo-terminal. All the screen text below was read from it, rendered by pyte.

| Question | Result |
|---|---|
| Row in the tasks list | Yes. `◯ baton-spike:pi  fake pi 5 30  2m 39s · ↑ 25 tokens` under `⏺ main`, with `↓ to manage` in the footer. Down from an empty prompt selects it (`enter to view · x to stop`). Enter opens its transcript with its own prompt, `Message @baton-spike:pi…`. Selecting `main` and pressing Enter returns. A finished agent's row stays while it is viewed and is gone once the view is back on main. It is kept under `/tasks` → Completed. |
| Start path | The agent must be started by an `Agent` tool call in main's loop. Agents started by the mod's `$.agent.spawn` finished (`finished: true` in their meta) but sent main no notice. |
| Long step | 1, 5 and 15 minutes in one yielded step: no timeout, no hook-budget failure. |
| Model calls | The agent's step is recorded with `answeredWithoutRequest: true, isUnmetered: true`. The status line read `$ 0.00` throughout. One engine request was seen in all the runs: Claude Code's own progress label for a background agent (`claude-haiku-5-5`, "a 3-5 word progress label"). It fired 30 s into a follow-up turn, never in a first turn. The spike refused it and nothing broke. |
| Completion notice | `<task-notification>` with `<status>completed</status>`, `<result>` = Pi's final text, and `<usage>`. It reached main as a new turn the moment the agent finished. |
| Cancel | `x` on the row: `next.signal` aborts, the child's pipes close and it exits. The row shows `stopped`. Main gets `<status>killed</status>`, "was stopped by user". |
| Typed line while running | It doesn't pass `prompt.submit`. It shows as `1 queued` on the row and is delivered only after the step ends, as an `isMeta` user row ("The user sent a new message while you were working: …"). That row starts a new turn, so it is a follow-up, not a steer. Main got a notice for each turn. |
| Progress display | `$.session.append` system notices are hidden in the normal view and shown in the detailed transcript (ctrl+o). Streamed `thinking` chunks show only as the spinner ("thinking") and the token count; their text is not drawn. The final text draws as an assistant reply (`⏺ fake pi done …`). |
| Mod reload mid-run | The child is killed. The old copy's step catches the abort and answers what it has. The agent then ends as `completed`, so a reload looks like a normal finish unless baton says otherwise. |

Not checked: the desktop app, VS Code, Windows, a real terminal emulator's drawing (only pyte's rendering), an agent started while main is mid-turn, and auto mode's report review (the review was `off` in default mode).
