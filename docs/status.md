# Status

- **hall mirror of brief and result:** hall 0.2.0 has `mirror: true` (ef9ea2f; deploying it is r1ckrck's go-ahead). It waits on roster's send tool passing `mirror` and returning the message id (asked of roster). Then baton sends the brief (kind `handoff`) and the result (kind `result`, threaded on the brief) with `$.tool.call('mcp__roster__send', …)`.
- **roster-pi under `BATON_TASK`** (no hall tools, no message turns): done in roster 446aaf7, unpushed; reaches Pi when pi-kit takes it into the package.
- **Real-Pi check against cortex:** waits for pi-kit's "gap open".
- **Install for r1ckrck's sessions:** his step, after he has seen it.
- **For r1ckrck to judge by eye:** how the row and the view look in his terminal, and whether brief plus spinner, with ctrl+o for progress, is enough.
- **Out of v1:** Pi escalating to Claude Code, Windows, the desktop app.
