# Architecture

baton makes axon run a native Claude Code subagent. axon is a coding agent built on Pi, started by the command `axon`; plain Pi works in its place, without what axon adds.

baton registers the agent type `baton:axon`. When Claude Code's model starts one with the Agent tool, baton answers that agent's model step itself (`turn.step` without calling `next`): it runs axon in rpc mode, follows it, and hands back a report as the agent's result.

`hooks/core.ts` is pure logic, `hooks/snapshot.ts` the git snapshot, diff and revert (git passed in), and `hooks/register.ts` the hooks and all I/O.

## Rules
- Claude Code orchestrates and reviews; axon does the work. No Claude model is called for a handoff, so the engine's own progress label for the agent is refused too.
- Only main's own Agent call starts a handoff, never another subagent, and one runs at a time per session.
- The brief is labelled as a request from the `person` setting's Claude Code session. The report, and any question axon asks, is labelled as data.
- axon never runs a command that goes live: its guard's question is answered no.
- A reload, crash or session end is reported as interrupted, never as done.
- Brief and result pass locally, so a handoff works without hall. hall only gets a copy for viewing.
- The diff and the revert cover the whole working tree, so main doesn't edit while a handoff runs.

## A handoff
1. **Spawn** (`agent.spawn`). Refused from inside another agent or while another handoff runs or starts. The slot is taken before the spawn goes on, so two calls in one message can't both pass. A handoff waiting on a question is dropped as interrupted when a new one starts. One whose agent ended unseen is stopped, and the spawn goes on.
2. **Start.** baton takes the snapshot, then opens axon in the project with `--mode rpc`, the model setting and the name `baton-<task, first 8>`, and sends the labelled brief. `BATON_TASK` tells roster-axon to offer no hall tools and take no messages. `AXON_STOP_JOBS=1` has axon's shell stop the jobs it started when axon ends, and list the live ones in `<session>/jobs/running.json`.
3. **Follow.** Each axon tool call ends the step with a call to baton's no-op tool `mcp__baton__axon`, because the engine draws a step only when it ends. The next step carries on with the same run. The view so shows axon's text and one row per tool call. Compactions, retries and failed tools become notices (ctrl+o).
4. **Settle.** baton takes axon's answer and counters and ends axon (`endAxon`). The step then takes the diff, runs the brief's checks as main's own Bash calls, so Claude Code's permission rules apply (10 minutes each; one still running then is ended), and writes the report. The handoff keeps the slot until the checks end. A stopped step can't call the engine any more, so a worker started at `session.start` makes its report.
5. **Hand back**, through the agent's `SubagentHandback` tool where the session gives it one, else as the step's final text. A later engine turn with no new user line gets the same report, and axon doesn't run.

A message to the agent while axon runs, typed in its view or sent by main, reaches axon when the run settles, before the report. One that comes later in the run, such as during a check, starts a turn of its own after the report and goes to axon as a follow-up. A message axon didn't get is named in the report, and a turn that brings axon nothing repeats the last report under a line that says so. A later message answers axon's question if it has one open; otherwise it is a follow-up, for which baton reopens the same axon session. The diff stays cumulative from the first snapshot.

| Outcome | How baton knows | Report |
|---|---|---|
| done | axon settled, not aborted | answer, diff, checks |
| stopped | the step's signal aborted (x on the row), or the agent's run ended while axon still ran (`turn.complete`, spawn check) | diff so far, and the checks that had run |
| interrupted | axon exited before settling, refused the prompt or aborted by itself; a read failed without an abort (a baton reload); baton threw | never says done |
| question | a dialog other than "Goes live", without a timeout; axon answers one with a timeout itself | the question and how to answer; axon stays alive |

## The snapshot
- It is a commit under `refs/baton/<task>`, untracked files included, ignored files left out. The first handoff after 14 days deletes it, and that handoff can't be reverted any more.
- It is built in a copy of the project's index set back to HEAD, so git reads again only changed files and the person's staged changes stay as they are. Without a usable index, or with a file list over 4 MiB, git reads every file. Untracked files are always read.
- The copy keeps the index's modification time. A newer one hides a change made in the second the index was written.
- Assume-unchanged and skip-worktree marks are cleared in the copy, so changes to such files are in the diff and the revert.
- A file whose `.gitattributes` rule changed after git last read it is stored as git has it until the file itself changes.
- Revert refuses until the handoff has ended (axon, checks and report), when HEAD moved, and when the snapshot was deleted.

## Where data lives
| Data | Place |
|---|---|
| Records | `~/.claude/baton/<task>/`: `brief.md`, `state.json` (what survives a reload), `result.md`, `diff.patch` (the report's diff is cut at 12,000 characters), `mirror.txt`. The task id is the agent id. The first handoff after 14 days deletes the record of an ended handoff last written before then. |
| axon's session and harness log | axon's own session folder; the report gives the path |
| hall's copy | Once the report is handed over, from the worker: the brief (once, kind `handoff`) and the report (kind `result`, in its thread), sent to the axon card's address with roster's `mirror: true`: stored, never delivered. Skipped without roster 0.4.8 or when the card isn't listed; `mirror.txt` says why. |
