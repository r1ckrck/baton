# Status

- Stop an `npm run dev` that axon started on Windows, through baton; only `./serve.sh` has been tested there.
- Test the spawn check's cleanup of a handoff whose agent ended unseen; `turn.complete` has always caught the case first.
- If a real-axon stop on Windows ends the test's Claude Code session right after TaskStop again (once in 5 runs of 0.2.9, no crash record), record the exit code.
- Undecided: axon escalating to Claude Code; the desktop app.
