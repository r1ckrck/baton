# Status

- **Checks that take over about 40 s lose the report** (seen on 2.1.358 with the fake axon: 30 s passes, 45 s fails). The engine gives up on the step while baton waits for its report worker, and asks Claude's API for a model named `cortex/local/main`; main gets a failed agent, though `result.md` is written. Running the checks in the step's own hook before the worker's job passed with a 100 s check.
- **Not seen in a test:** the spawn check's cleanup of a handoff whose agent ended unseen (`turn.complete` catches the case first).
- **Windows:** `npm run dev` started by axon has not been stopped through baton; only `./serve.sh` has (pi-kit's own tests cover npm servers).
- **Windows, once in 5 runs of 0.2.9's real-axon stop:** the test's Claude Code session ended right after TaskStop, before axon's normal exit, with no crash record. baton signals nothing in that window. Possible causes: pi-kit's shutdown kill, or someone closing it by hand. If it recurs, record the exit code.
- **Known limit, sparse checkout:** a new file outside the chosen folders makes `git add` fail, so that handoff has no snapshot, diff or revert; the report says so.
- **Known limit, revert while another git command holds `index.lock`:** it removes the files axon added, then fails before it restores the changed ones. Running the revert again once the lock is gone restores them.
- **Out of v1:** axon escalating to Claude Code, the desktop app.
