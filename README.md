# baton

A Claude Code mod that hands a task to axon, a coding agent built on [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), as a native Claude Code subagent. Claude Code writes the brief, axon does the work on a local model, and Claude Code reviews what comes back. The handoff makes no Claude model call.

To Claude Code a handoff is an ordinary background subagent:
- it has a row in the tasks list under the prompt, `baton:axon  local agent · <task>` (arrow down, Enter to open it, Esc back);
- `x` on the row stops it;
- a completion notice brings its result into the conversation.

## Install

```
/plugin marketplace add r1ckrck/r1ckrck-claude-mods
/plugin install baton@r1ckrck-claude-mods
```

Choose the **user** scope; then start a new session. Update with `claude plugin marketplace update r1ckrck-claude-mods` and `claude plugin update baton@r1ckrck-claude-mods`.

Needs:
- **Claude Code 2.1.358 or later.** The mod API is early access, and baton depends on how this version runs subagents.
- **axon** with a model it can reach: any provider Pi supports. axon is the author's own build of Pi. Plain Pi works too: put its path in the axon setting and its model in the model setting. Only axon counts harness events, stops the jobs it started when a handoff ends, and has the guard that declines going-live commands.
- **git**, for the diff and the revert. Outside a repository the handoff still runs, without either.
- **roster** (optional, same marketplace): with it, each handoff's brief and result are also recorded in hall, roster's message hub, for viewing.

## Settings

Set them in `/plugin` → baton → configure.

| Setting | Default | Is |
|---|---|---|
| axon | `~/.local/bin/axon` (`~/bin/axon.cmd` on Windows) | The axon command baton runs, or the path of plain Pi |
| Model | `cortex/local/main` | The model a handoff runs on, as axon names it (`provider/model`) |
| Your name | `r1ckrck` | Who the brief is labelled as coming from |

## Using it

Ask Claude Code to hand something off, or let it decide: the agent type `baton:axon` is listed for it with when to use it. The brief is the Agent call's prompt:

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
1. baton snapshots the working tree (untracked files included, your index untouched) under `refs/baton/<task>`, and deletes its snapshots older than 14 days. It starts axon with the brief, labelled as your request. axon's words and one row per tool call (`baton - axon`) show in the agent's view as it works.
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
| A line is typed in the agent's view, or Claude Code messages it, while it runs or after it finished | A follow-up prompt to the same axon session |
| axon's guard asks to run a command that goes live | Declined: nobody is watching to approve it |

Records, the full patch included, live in `~/.claude/baton/<task>/`. A handoff's record is deleted 14 days after its last write, once it has ended.

## Limits
- **Started from the main session only.** A handoff started from inside another subagent is refused, so no Claude agent sits between you and axon.
- **One handoff at a time.** A second is refused while one runs. A handoff left waiting on a question is dropped when a new one starts.
- **The diff and the revert cover the whole working tree.** Edits made in the project while a handoff runs show up as axon's. Files git ignores are in neither. Revert refuses when HEAD moved, which means something committed, and when the snapshot is older than 14 days and deleted.
- **A typed line can't steer axon mid-run.** Claude Code holds it until the current run ends, then it becomes the next prompt.
- **The tokens the row counts are axon's words**, not Claude usage. Claude Code's own small-model call that labels a background agent's progress is refused for baton's agents.
- **axon runs in the session's project folder**, or the Agent call's `cwd`. Worktree isolation is not supported.
- **Tested in the terminal**, mostly on macOS. On Windows, stopping a handoff is tested; baton refuses an axon path with a space there. The desktop app is not tested.

## Development

| Check | Command |
|---|---|
| Validate | `claude plugin validate .` |
| Unit tests | `claude plugin test .` and `node --test tests/snapshot.node.ts tests/axon.node.ts` |
| End to end | `python tests/e2e/run.py`: a real Claude Code session, off-screen, against a fake axon (`tests/fixtures/fake-axon.mjs`). Needs `pexpect` and `pyte`. A test-only mod plays the main model, so it makes no model call. |

How it works: [`docs/architecture.md`](docs/architecture.md). Engine facts it relies on: [`docs/constraints.md`](docs/constraints.md).

## License

GPL-3.0. See [LICENSE](LICENSE).
