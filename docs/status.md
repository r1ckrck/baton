# Status

- **Not seen in a test:** the spawn check's cleanup of a handoff whose agent ended unseen (`turn.complete` catches the case first).
- **Windows:** `npm run dev` started by Pi has not been stopped through baton; only `./serve.sh` has (pi-kit's own tests cover npm servers).
- **Windows, once in 5 runs of 0.2.9's real-Pi stop:** the test's Claude Code session ended right after TaskStop, before Pi's normal exit, with no crash record. baton signals nothing in that window. Possible causes: pi-kit's shutdown kill, or someone closing it by hand. If it recurs, record the exit code.
- **Known limit, sparse checkout:** a new file outside the chosen folders makes `git add` fail, so that handoff has no snapshot, diff or revert; the report says so.
- **Known limit, revert while another git command holds `index.lock`:** it removes the files Pi added, then fails before it restores the changed ones. Running the revert again once the lock is gone restores them.
- **Out of v1:** Pi escalating to Claude Code, the desktop app.
