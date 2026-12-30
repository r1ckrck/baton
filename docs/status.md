# Status

- **roster-pi under `BATON_TASK`** (no hall tools, no message turns): in roster 0.4.8; reaches Pi when pi-kit copies it into the package.
- **Not seen in a test:** the engine's block of older prompts that r1ckrck saw in a view (not reproduced for baton or a general-purpose agent), and the gate's cleanup of a record whose agent ended unseen (`turn.complete` catches the case first).
- **Windows:** `npm run dev` started by Pi has not been stopped through baton; only `./serve.sh` has (pi-kit's own runs covered npm servers).
- **Windows, once in 5 runs of 0.2.9's real-Pi stop:** the test's Claude Code session ended right after TaskStop, before Pi's normal exit, with no crash record. baton signals nothing in that window. Open: pi-kit's shutdown kill, or a hand close; me-and-ai-PC records the exit code if it recurs.
- **Known limit, sparse checkout:** a new file outside the chosen folders makes `git add` fail, so that handoff has no snapshot, diff or revert; the report says so.
- **Known limit, revert while another git command holds `index.lock`:** it removes the files Pi added, then fails before it restores the changed ones. Running the revert again once the lock is gone restores them.
- **Out of v1:** Pi escalating to Claude Code, the desktop app.
