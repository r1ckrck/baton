# Architecture

baton makes a Pi run a native Claude Code subagent. That Pi is axon, the household's Pi, started by the command `axon`; what people read says axon, and these docs and the code say Pi. It registers the agent type `baton:pi`. When Claude Code's model starts one with the Agent tool, baton answers that agent's model step itself (`turn.step` with no `next`). It runs Pi in rpc mode and follows it, then hands back a report as the step's text. No Claude request is made for the agent. To Claude Code it is an ordinary background subagent: a row in the tasks list, Enter to open it, a completion notice with the result.

## Parts

| File | Does |
|---|---|
| `hooks/core.ts` | Pure logic: brief parsing (`Checks:`), the label on the brief, the rpc record splitter, progress notes, dialog handling (decline "Goes live", turn others into questions), the progress-label matcher, the report text, harness counters, the spawn check (`spawnRefusal`) and row label, the hall mirror helpers, the home folder and Pi command by platform, the `ps` and `running.json` readers. |
| `hooks/snapshot.ts` | Git snapshot of the working tree, untracked files included, built in a throwaway index. Diff since the snapshot, revert to it, and the deletion of old ones. Pure: the caller passes git, copy and remove. |
| `hooks/register.ts` | The hooks and all I/O: agent and tool registration, the spawn check, the `turn.step` driver, the report worker (reports, and ending Pi: `endPi`, `endLeftJobs`), the hall mirror, the revert tool, the progress-label refusal, the stop of a run that ends outside a step (`turn.complete`), session end. |

## A handoff

1. The model calls Agent with `subagent_type: "baton:pi"`, the brief as `prompt`, `run_in_background: true`.
2. `agent.spawn` (`spawnRefusal` in `core.ts`): refused when it comes from inside another agent (`parentAgentId` set) and is not a resume, so only main's own Agent call starts one. The row is relabelled `local agent · <description>`. One slot, taken before the spawn goes on, so two calls in one message can't both pass. It is refused while another handoff is running or starting; a handoff counts as running only while its agent does, and one whose agent ended unseen is stopped (Pi ended, a stopped report) with one notice line, and the spawn goes on. A resume of that same agent passes. A handoff left waiting on a question is dropped (interrupted) when a new one starts.
3. First step: baton takes the snapshot (`refs/baton/<task>`), deletes its own older than 14 days (a failure is a note in the report), opens Pi (`BATON_PI`, else the `piPath` setting, else `~/.local/bin/axon`, or `~\bin\axon.cmd` under `cmd.exe` on Windows) with `--mode rpc --model <model setting> --name baton-<task, first 8>` (the name is the Pi card's hall address, one per handoff) in the project, with `BATON_TASK=<task>` and `PI_KIT_STOP_JOBS=1` (pi-kit's shell then stops the jobs it started when Pi ends and lists the live ones in `<session>/jobs/running.json`), sends `get_state` and then the labelled brief as `prompt`.
4. Following Pi:
   - Pi's own words (`text_delta`) are held until a tool call follows, then shown as the step's text (what it writes after its last tool call is its answer, which the report carries once), and each Pi tool call ends the step with a call to baton's no-op `mcp__baton__pi` tool (input `text`: Pi's tool and its argument, in one line). The engine records it as a row and starts the next step, which carries on with the same run (`Live.following`; records read ahead wait in `Live.queue`). The view shows Pi's text and one row per tool call;
   - compaction, a retry, a failed tool or a notify become notices in the transcript (ctrl+o);
   - a message typed to the agent while it runs reaches Pi as a follow-up prompt when the run settles, before the report;
   - a thinking chunk every 30 s at most keeps the step's stream alive;
   - a "Goes live" confirm is answered `confirmed: false`;
   - any other dialog ends the step as a question, with Pi kept alive.
5. `agent_settled`: baton asks Pi for `get_last_assistant_text` and `get_session_stats`, closes Pi's stdin (the report worker gives Pi up to 10 s to exit, then SIGTERM to its group and another 10 s, then SIGKILL, or `taskkill /T` on Windows; then the groups `running.json` still lists, SIGTERM and SIGKILL a second apart), runs the brief's checks as main's own Bash calls (`$.agent.call`, so Claude Code's permission rules and dialogs apply; 10 min each), diffs against the snapshot and writes the report. A worker started at `session.start` does this work, so it also runs for a stopped step.
6. baton hands the report back: through the agent's `SubagentHandback` tool where the session gives it one, otherwise as the step's final text. Main gets it as the agent's message, or inside the `<task-notification>`. A later engine turn with no new user line gets the same report again, and Pi doesn't run.

A later turn of the same agent comes from a line typed in its view, or a SendMessage to it. If Pi is waiting on a question, that turn answers the question. Otherwise it is a follow-up prompt: baton reopens Pi with `--session <file>`, and the diff stays cumulative from the first snapshot.

| Outcome | How baton knows | Report |
|---|---|---|
| done | `agent_settled`, not aborted | answer, diff, checks |
| stopped | the step's signal aborted (x on the row); the agent's run ended while Pi still ran (`turn.complete`, a stop between steps); or the spawn check found its agent gone | diff so far, no checks |
| interrupted | Pi exited before settling; a read failed without an abort (a baton reload); Pi aborted on its own or refused the prompt; baton itself threw | never says done |
| question | an input, select, editor or other confirm dialog with no timeout (one with a timeout Pi answers itself; it becomes a note) | the question and how to answer |

## The snapshot

- The throwaway index starts as a copy of the project's own index, set back to HEAD (`read-tree --reset`), so git reads again only files that changed. Without an index git can use, or with a file list over 4 MiB, it starts from HEAD alone and git reads every file. Both give the same tree, but for the line-ending case below.
- The copy keeps the index's modification time. Git compares it with each file's time to know which files to read again; a newer time hides a change made in the second the index was written.
- Assume-unchanged and skip-worktree marks are cleared in the copy, so changes to such files are in the diff and the revert.
- A file whose line-ending or filter rule (`.gitattributes`) changed after git last read it is stored as git has it, not converted, until the file itself changes.
- Untracked files are in no index, so git reads them all for the snapshot and again for the diff.

## Where data lives

| Data | Place |
|---|---|
| Handoff records | `~/.claude/baton/<task>/`: `brief.md`, `state.json` (what survives a reload), `result.md`, `diff.patch`, `mirror.txt`. The task id is the agent id. |
| Snapshot | `refs/baton/<task>` in the project's repository, for 14 days by the commit's date; the first handoff after that deletes it. Git frees the space at its own gc. |
| Pi's session and harness log | Pi's own session folder. The path is in the report; counters come from `<session>/harness.jsonl`. |

## Features
- Native subagent row (`baton:pi  local agent · <task>`), view, completion notice and cancel. The agent type carries Pi's model, so the view's header names it, not a Claude model. One handoff at a time, started only from main.
- Brief labelled as a request from the `person` setting's Claude Code session; report labelled as data.
- Report: status, Pi's answer, diff against the snapshot (cut at 12 k chars, full patch on disk), the brief's checks with output, duration, model, tokens, harness counters, notes, session path.
- Revert tool `mcp__baton__revert {task}`. It refuses while this session holds the handoff's Pi, if HEAD moved, or if the snapshot was deleted for its age. The diff and the revert cover the whole working tree, so edits main makes during a handoff are in them too; ignored files are in neither.
- Pi's questions go to Claude Code as data; the reply goes back into Pi's dialog.
- Claude Code's Haiku progress label for a baton agent is refused, and the report counts the refusals.
- hall: Pi's roster-pi card (rpc mode, named `baton-<task>`) is the handoff's address. After each report, baton mirrors the brief (once, kind `handoff`) and the report (kind `result`, threaded on the brief) with `mcp__roster__send` and `mirror: true`. hall stores them and never delivers them. Mirroring is skipped when roster's send has no `mirror` field (before roster 0.4.8), or when the card isn't in roster's list yet. roster itself refuses a mirror to a hall older than 0.2.0. The outcome goes to `mirror.txt` in the task's records.
