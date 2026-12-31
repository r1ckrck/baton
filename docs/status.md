# Status

- **Known limit, a follow-up while the last axon is still ending:** its step waits for that end, up to about 21 s when axon hangs. A Claude Code build that gives a hook only 10 s of its own time (`docs/constraints.md`) drops the step: the agent fails, and the follow-up has to be sent again.
- **Not seen in a test:** the spawn check's cleanup of a handoff whose agent ended unseen (`turn.complete` catches the case first).
- **Windows:** `npm run dev` started by axon has not been stopped through baton; only `./serve.sh` has (pi-kit's own tests cover npm servers).
- **Windows, once in 5 runs of 0.2.9's real-axon stop:** the test's Claude Code session ended right after TaskStop, before axon's normal exit, with no crash record. baton signals nothing in that window. Possible causes: pi-kit's shutdown kill, or someone closing it by hand. If it recurs, record the exit code.
- **Known limit, sparse checkout:** a new file outside the chosen folders makes `git add` fail, so that handoff has no snapshot, diff or revert; the report says so.
- **Known limit, revert while another git command holds `index.lock`:** it removes the files axon added, then fails before it restores the changed ones. Running the revert again once the lock is gone restores them.
- **Known limit, a stop whose diff takes long:** Claude Code tells main at once that the agent was stopped, without baton's report; `result.md` has it once the diff is done (seen with a diff of 45 s).
- **Known limit, a reload during a check:** it frees the slot while the check still runs, so a new handoff can start beside it.
- **Known limit, a stop during the diff after axon asked a question:** axon stays open until the next handoff starts.
- **Known limit, the session closed during a check:** the record says done.
- **Out of v1:** axon escalating to Claude Code, the desktop app.
