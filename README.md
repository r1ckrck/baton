# baton

A Claude Code mod that hands a task to axon, a local [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) agent, as a native Claude Code subagent. Claude Code writes the brief, axon does the work on a local model, and Claude Code reviews what comes back. The handoff makes no Claude model call.

To Claude Code a handoff is an ordinary background subagent:
- it has a row in the tasks list under the prompt, `baton:pi  local agent · <task>` (arrow down, Enter to open it, Esc back);
- `x` on the row stops it;
- a completion notice brings its result into the conversation.

Behind the row, baton runs `axon --mode rpc` in the project and follows it.

## Install

```
/plugin marketplace add r1ckrck/r1ckrck-claude-mods
/plugin install baton@r1ckrck-claude-mods
```

Choose the **user** scope; then start a new session. Update with `claude plugin marketplace update r1ckrck-claude-mods` and `claude plugin update baton@r1ckrck-claude-mods`.

Needs:
- **Claude Code 2.1.353 or later.** The mod API is early access, and baton depends on how this version runs subagents.
- **axon** with a model it can reach: any provider Pi supports. axon is the author's Pi: the command `axon` starts Pi with his own package (extensions, a guard, model settings) on a local model server. Neither is needed: with a Pi of your own, put its path in the axon setting.
- **git**, for the diff and the revert. Outside a repository the handoff still runs, without either.
- **roster** (optional, same marketplace): with it, each handoff's brief and result are also recorded in hall, roster's message hub, for viewing.

## Settings

Set them in `/plugin` → baton → configure.

| Setting | Default | Is |
|---|---|---|
| axon | `~/.local/bin/axon` (`~/bin/axon.cmd` on Windows) | The axon command baton runs, or the path of another Pi |
| Model | `cortex/local/main` | The model a handoff runs on, as axon names it (`provider/model`) |
| Your name | `r1ckrck` | Who the brief is labelled as coming from |

## Using it

Ask Claude Code to hand something off, or let it decide: the agent type `baton:pi` is listed for it with when to use it. The brief is the Agent call's prompt:

```
Goal: add a --dry-run flag to scripts/sync.sh
Key files: scripts/sync.sh, tests/sync.bats
Decisions so far: dry run prints the rsync command and exits 0
What to return: what changed and why
Checks:
- bats tests/sync.bats
- shellcheck scripts/sync.sh
```

What happens:
1. baton snapshots the working tree (untracked files included, your index untouched) under `refs/baton/<task>`, and deletes its snapshots older than 14 days. It starts axon with the brief, labelled as your request. axon's own words and its tool calls show in the agent's view as it works.
2. When axon finishes, baton runs the `Checks:` commands as Claude Code's own Bash calls, under your permission rules. It diffs the tree against the snapshot and returns a report, labelled as data, not as a request from you:
   - axon's answer
   - the diff
   - each check's output
   - duration, model and tokens
   - axon's harness events
   - the axon session file
3. Claude Code reviews it. It undoes the work with the `revert` tool (`mcp__baton__revert`, with the task id) or sends a follow-up.

| Event | Result |
|---|---|
| axon finishes | `done`, with the full report |
| You press `x` on the row | `stopped`, with the diff so far |
| axon crashes, baton reloads, or axon refuses the prompt | `interrupted, not done` |
| axon asks a question (a dialog) | `waiting on a question`. Claude Code answers by messaging the agent, and axon carries on. |
| A line is typed in the agent's view, or Claude Code messages it after it finished | A follow-up prompt to the same axon session |
| axon's guard asks to run a command that goes live | Declined: nobody is watching to approve it |

Records live in `~/.claude/baton/<task>/`: the brief, the result, the full patch, the state and the hall mirror's outcome.

## Limits
- **Started from the main session only.** A handoff started from inside another subagent is refused, so no Claude agent sits between you and axon.
- **One handoff at a time.** A second is refused while one runs. A handoff left waiting on a question is dropped when a new one starts.
- **The diff and the revert cover the whole working tree.** Edits made in the project while a handoff runs show up as axon's. Files git ignores are in neither. Revert refuses when HEAD moved, which means something committed, and when the snapshot is older than 14 days and deleted.
- **A typed line can't steer axon mid-run.** Claude Code holds it until the current run ends, then it becomes the next prompt.
- **The view follows axon.** It shows the brief, axon's text as it writes it, one row per tool call (`baton - pi`), and then the report. The tokens the row counts are axon's words, not Claude usage.
- **axon runs in the session's project folder**, or the Agent call's `cwd`. Worktree isolation is not supported.
- **Tested on macOS in the terminal.** Windows and the desktop app are not tested.
- Claude Code's own small-model call that labels a background agent's progress is refused for baton's agents, so a handoff costs no Claude usage.

## Development

| Check | Command |
|---|---|
| Validate | `claude plugin validate .` |
| Unit tests | `claude plugin test .` and `node --test tests/snapshot.node.ts` |
| End to end | `python tests/e2e/run.py`: a real Claude Code session, off-screen, against a fake Pi (`tests/fixtures/fake-pi.mjs`). Needs `pexpect` and `pyte`. A test-only mod plays the main model, so it makes no model call. |

How it works: `docs/architecture.md`. Engine facts it relies on: `docs/constraints.md`.

## License

GPL-3.0. See [LICENSE](LICENSE).
