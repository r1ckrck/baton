# SPIKE: baton as a native subagent (not the product)

Trial of one question: can a Claude Code mod make a local agent behave as a native subagent? It registers an agent type and answers that agent's model step itself (`turn.step` without `next`), so no Claude model call happens. A fake Pi stands in for `pi --mode rpc`. Findings go to local-AI-plan; the product is built separately once the design settles.

| Path | What |
|---|---|
| `mod/` | The trial mod `baton-spike`. It registers `baton-spike:pi` and the command `/spike-start <minutes> [everySeconds]`. It answers the agent's step by running the fake Pi, and also answers main's steps without a model. It logs and refuses every engine request to `/v1/messages`. |
| `fake-pi/fake-pi.mjs` | Prints rpc-like JSON events on a timer. Reads `steer` and `abort` on stdin. Logs its life to `$SPIKE_LOG/fake-pi.log`. |
| `driver/tui.py` | Runs a command in an off-screen pseudo-terminal and renders the screen with pyte. Takes `keys`, `dump` and `quit` lines on a FIFO. |

Run (needs `pexpect` and `pyte` in a scratch venv; never global):
`SPIKE_LOG=<dir> python driver/tui.py <dir> 160 50 -- claude --plugin-dir spike/mod --permission-mode default --settings '{"enabledPlugins":{"roster@r1ckrck-claude-mods":false}}'`
The mod writes `<dir>/mod-<load time>.jsonl`, one file per load.
