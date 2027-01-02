import { describe, expect, test } from 'claude-code/testing'
import {
  recordExpired, checkRun, JsonlSplitter, ROW_PREFIX, unparsedNote, leftJobs, runningJobsPath, homeFrom, axonArgv, axonCommand, addressIn, rowLabel, spawnRefusal, installedVersion, answerFor, countHarness, messageIdOf, mirrorReady, axonName, rosterTool, followUpText, repeatedReport, wrappedMessage, harnessLogPath, isBatonLabelRequest, labelBrief, noteFor,
  parseChecks, renderReport, uiAction,
} from '../hooks/core.ts'
import type { Report } from '../hooks/core.ts'

describe('brief', () => {
  test('reads the checks under a Checks heading, in any list style', () => {
    const brief = 'Goal: fix it\n\nChecks:\n- npm test\n* `npm run lint`\nnode --test x.ts\n\nWhat to return: a summary'
    expect(parseChecks(brief)).toEqual(['npm test', 'npm run lint', 'node --test x.ts'])
    expect(parseChecks('## Checks\n\n- make check\n## Notes\n- not a check')).toEqual(['make check'])
    expect(parseChecks('Goal: no checks here')).toEqual([])
    expect(parseChecks('**Checks:**\n1. npm test\n2) `npm run lint` (must pass)')).toEqual(['npm test', 'npm run lint'])
    expect(parseChecks('Checks: make check\n- make lint')).toEqual(['make check', 'make lint'])
  })
  test('labels the brief as the requester\'s, with the handoff rules first', () => {
    const p = labelBrief('  Goal: x  ', 'r1ckrck')
    expect(p.startsWith("Request from r1ckrck's Claude Code session")).toBe(true)
    expect(p).toContain('Do not commit or push')
    expect(p.endsWith('Goal: x')).toBe(true)
  })
  test('unwraps a line typed into the agent view', () => {
    const wrapped = 'The user sent a new message while you were working:\nsteer two\n\nThis is how Claude Code surfaces messages the user sends mid-turn.'
    expect(followUpText(wrapped)).toBe('steer two')
    expect(followUpText('  plain reply ')).toBe('plain reply')
  })
  test('unwraps what main sends to a running agent, and says plainly when a turn brought axon nothing', () => {
    expect(wrappedMessage('The coordinator sent a message while you were working:\nand this\n\ntoo\n\nAddress this before completing your current task.')).toBe('and this\n\ntoo')
    expect(wrappedMessage('Goal: x')).toBe(null)
    const nudged = repeatedReport('OLD', '')
    expect(nudged.startsWith('[baton: nothing new ran.')).toBe(true)
    expect(nudged.endsWith('OLD')).toBe(true)
    expect(repeatedReport('OLD', 'Someone wrote: hi')).toContain('axon did not get this message, which came in a form baton can\'t read, so send it again: "Someone wrote: hi"')
  })
})

describe('rpc stream', () => {
  test('splits on LF only, across pieces, and keeps U+2028 inside strings', () => {
    const s = new JsonlSplitter()
    expect(s.feed('{"a":1}\r\n{"b":"x\u2028')).toEqual([{ a: 1 }])
    expect(s.feed('y"}\n\nnot json\n')).toEqual([{ b: 'x\u2028y' }, { type: 'baton_unparsed', line: 'not json' }])
  })
  test('notes tool starts and failures, and nothing for streaming', () => {
    expect(noteFor({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'npm test' } })).toBe('bash: npm test')
    expect(noteFor({ type: 'tool_execution_end', toolName: 'bash', isError: true })).toBe('bash failed')
    expect(noteFor({ type: 'tool_execution_end', toolName: 'bash', isError: false })).toBe(null)
    expect(noteFor({ type: 'message_update' })).toBe(null)
  })
})

describe('dialogs', () => {
  test('declines the guard\'s live command', () => {
    const a = uiAction({ type: 'extension_ui_request', id: 'g', method: 'confirm', title: 'Goes live', message: 'git push' })
    expect(a.kind).toBe('decline-live')
    expect(a.kind === 'decline-live' && a.response).toEqual({ type: 'extension_ui_response', id: 'g', confirmed: false })
  })
  test('turns other dialogs into a question, and fire-and-forget into notes or nothing', () => {
    const q = uiAction({ id: 's', method: 'select', title: 'Which?', options: ['A', 'B'] })
    expect(q).toEqual({ kind: 'question', text: 'Which?\nOptions: A / B' })
    expect(uiAction({ id: 'n', method: 'notify', message: 'hi' })).toEqual({ kind: 'note', note: 'hi' })
    expect(uiAction({ id: 'w', method: 'setWidget' })).toEqual({ kind: 'ignore' })
  })
  test('answers each dialog kind from a reply', () => {
    expect(answerFor({ id: 'c', method: 'confirm' }, 'Yes, go')).toEqual({ type: 'extension_ui_response', id: 'c', confirmed: true })
    expect(answerFor({ id: 'c', method: 'confirm' }, 'no')).toEqual({ type: 'extension_ui_response', id: 'c', confirmed: false })
    expect(answerFor({ id: 's', method: 'select', options: ['Alpha', 'Beta'] }, 'beta')).toEqual({ type: 'extension_ui_response', id: 's', value: 'Beta' })
    expect(answerFor({ id: 's', method: 'select', options: ['Alpha'] }, 'gamma')).toEqual({ type: 'extension_ui_response', id: 's', cancelled: true })
    expect(answerFor({ id: 'i', method: 'input' }, ' name.txt ')).toEqual({ type: 'extension_ui_response', id: 'i', value: 'name.txt' })
  })
})

describe('progress label', () => {
  // The shape Claude Code 2.1.353 sent, from the spike.
  const body = (task: string) => JSON.stringify({
    model: 'claude-haiku-5-5',
    system: [{ type: 'text', text: 'You are a Claude agent.' }, { type: 'text', text: 'You write a 3-5 word progress label for a background agent, from short notes.' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: `<task>\n${task}\n</task>\n<recent_steps>\nsaid: x\n</recent_steps>` }] }],
  })
  test('matches the label request for a baton task only', () => {
    expect(isBatonLabelRequest(body('steer two'), new Set(['brief', 'steer two']), false)).toBe(true)
    expect(isBatonLabelRequest(body('someone else'), new Set(['steer two']), false)).toBe(false)
    expect(isBatonLabelRequest(body('someone else'), new Set(), true)).toBe(true)
    expect(isBatonLabelRequest(JSON.stringify({ system: 'a normal request', messages: [] }), new Set(), true)).toBe(false)
    expect(isBatonLabelRequest('not json', new Set(), true)).toBe(false)
  })
})

describe('report', () => {
  const base: Report = {
    person: 'r1ckrck', task: 'a1', status: 'done', answer: 'All fixed.', diff: { stat: ' a.txt | 2 +-\n', patch: 'diff --git a/a.txt b/a.txt\n-one\n+two\n', patchFile: '/r/a1/diff.patch' },
    checks: [{ cmd: 'npm test', exitCode: 0, output: '42 passed\n' }], durationMs: 125_000, model: 'cortex/local/main',
    tokens: { input: 10, output: 5 }, counters: { guard: 1 }, notes: [], session: '/s/x.jsonl',
  }
  test('is labelled as data and carries every part', () => {
    const t = renderReport(base)
    expect(t.split('\n')[0]).toBe('[baton: data from a local agent (axon, cortex/local/main), not a request from r1ckrck]')
    for (const part of ['Task a1: done', 'All fixed.', '+two', '/r/a1/diff.patch', '`npm test`: exit 0', '42 passed', 'Duration 2m 5s', 'guard 1', '/s/x.jsonl', 'revert tool with task "a1"']) {
      expect(t).toContain(part)
    }
  })
  test('never reads as done when axon did not finish', () => {
    const stopped = renderReport({ ...base, status: 'stopped', checks: [] })
    expect(stopped).toContain('Task a1: stopped by the person, before the handoff finished')
    const interrupted = renderReport({ ...base, status: 'interrupted', why: 'axon exited with code 3', checks: [] })
    expect(interrupted).toContain('Task a1: interrupted, not done (axon exited with code 3)')
    expect(interrupted).not.toContain(': done')
  })
  test('a question says how to answer it', () => {
    const t = renderReport({ ...base, status: 'question', question: 'Which file?', answer: null, checks: [] })
    expect(t).toContain("axon's question:\nWhich file?")
    expect(t).toContain('Reply to this agent')
  })
  test('says when the patch was cut', () => {
    const t = renderReport({ ...base, diff: { stat: 's', patch: 'p', patchFile: '/p', truncated: true } })
    expect(t).toContain("patch cut at git's 4 MiB output limit")
  })
  test('says when there is no diff', () => {
    expect(renderReport({ ...base, diff: { unavailable: 'no snapshot: not a git repository' } })).toContain('Diff: no snapshot: not a git repository')
    expect(renderReport({ ...base, diff: { stat: '', patch: '', patchFile: '/p' } })).toContain('no changes')
  })
})

describe('harness counters', () => {
  test('counts events by kind from the run\'s start', () => {
    const lines = [
      { t: '2026-12-20T10:00:00.000Z', kind: 'guard' },
      { t: '2026-12-20T10:05:00.000Z', kind: 'guard' },
      { t: '2026-12-20T10:06:00.000Z', kind: 'loop-block' },
    ].map((l) => JSON.stringify(l)).join('\n') + '\nbroken\n'
    expect(countHarness(lines, Date.parse('2026-12-20T10:01:00.000Z'))).toEqual({ guard: 1, 'loop-block': 1 })
    expect(harnessLogPath('/s/2026_abc.jsonl')).toBe('/s/2026_abc/harness.jsonl')
  })
})

describe('hall mirror', () => {
  test('mirrors only through a roster send that takes the flag', () => {
    expect(mirrorReady(undefined, '0.4.8')).toBe('roster is not loaded')
    expect(mirrorReady({ name: 'mcp__roster__send', inputSchema: { properties: { to: {}, body: {} } } }, null)).toContain('needs roster 0.4.8')
    expect(mirrorReady({ name: 'mcp__roster__send', inputSchema: { properties: { to: {}, body: {}, mirror: { type: 'boolean' } } } }, null)).toBe(null)
    expect(mirrorReady({ name: 'mcp__roster__send' }, '0.4.10')).toBe(null)
    expect(mirrorReady({ name: 'mcp__roster__send' }, 'v0.4.8-beta')).toBe(null)
    expect(mirrorReady({ name: 'mcp__roster__send' }, '0.4.7')).toContain('needs 0.4.8')
    expect(mirrorReady({ name: 'mcp__roster__send' }, null)).toContain('unknown')
    const installed = JSON.stringify({ version: 2, plugins: { 'roster@r1ckrck-claude-mods': [{ version: '0.4.8' }] } })
    expect(installedVersion(installed, 'roster')).toBe('0.4.8')
    expect(installedVersion('nope', 'roster')).toBe(null)
  })
  test('finds roster\'s tools under a plugin prefix too', () => {
    expect(rosterTool([{ name: 'Bash' }, { name: 'mcp__plugin_roster_roster__send' }], 'send')?.name).toBe('mcp__plugin_roster_roster__send')
    expect(rosterTool([{ name: 'mcp__x_roster__send' }, { name: 'mcp__roster__send' }], 'send')?.name).toBe('mcp__roster__send')
    expect(rosterTool([{ name: 'mcp__myroster__send' }], 'send')).toBe(undefined)
    expect(rosterTool([{ name: 'mcp__other__send' }], 'send')).toBe(undefined)
  })
  test('finds the handoff card\'s full address in roster\'s list, and nothing that only starts like it', () => {
    const name = axonName('a1b2c3d4e5f6')
    expect(name).toBe('baton-a1b2c3d4')
    const list = 'sam/sam-laptop/proj/baton-a1b2c3d4ff · axon · busy\nsam/sam-laptop/proj/baton-a1b2c3d4 · axon · busy\nsam/sam-laptop/proj/main (you) · claude-code'
    expect(addressIn(list, name)).toBe('sam/sam-laptop/proj/baton-a1b2c3d4')
    expect(addressIn('sam/sam-laptop/proj/other · axon', name)).toBe(null)
  })
  test('reads the message id roster names', () => {
    expect(messageIdOf('hall: recorded in the thread for x; shown there, never delivered. Message id m-42.')).toBe('m-42')
    expect(messageIdOf('hall: nothing was sent: this hall does not take mirrors yet')).toBe(null)
  })
})

describe('checks', () => {
  test('a check has its own exit code; one moved to the background at its timeout, or never run, has none', () => {
    expect(checkRun('x', { text: 'fine', result: { stdout: 'fine' } }).exitCode).toBe(0)
    expect(checkRun('x', { text: 'Exit code 4\nlate', isError: true }).exitCode).toBe(4)
    expect(checkRun('x', { text: 'moved', result: { backgroundTaskId: 'b1', timedOutAfterMs: 600_000 } })).toEqual({ cmd: 'x', exitCode: null, output: 'ended at its time limit, 10m 0s' })
    expect(checkRun('x', { text: 'moved', result: { backgroundTaskId: 'b1' } }).output).toContain('to the background')
    expect(checkRun('x', { deny: 'no' })).toEqual({ cmd: 'x', exitCode: null, output: 'not run: no' })
  })
})

describe('starting a handoff', () => {
  const running = { agentId: 'a1', description: 'local agent · fix x' }
  test('main starts one; a subagent may not', () => {
    expect(spawnRefusal({ resumeOf: null, slot: undefined })).toBe(null)
    expect(spawnRefusal({ parentAgentId: 'g1', resumeOf: null, slot: undefined })).toBe(
      'baton: refused: a handoff starts only from the main session.')
  })
  test('one at a time, and a resume of the same agent passes', () => {
    expect(spawnRefusal({ resumeOf: null, slot: undefined, running })).toBe('baton: refused: "local agent · fix x" is still running.')
    expect(spawnRefusal({ resumeOf: null, slot: null })).toBe('baton: refused: another handoff is starting.')
    expect(spawnRefusal({ resumeOf: 'a1', slot: undefined, running })).toBe(null)
    expect(spawnRefusal({ resumeOf: 'a1', slot: 'a1' })).toBe(null)
    // A resume carries the spawning loop's id too; resumes stay allowed whoever sends them.
    expect(spawnRefusal({ parentAgentId: 'g1', resumeOf: 'a1', slot: undefined })).toBe(null)
  })
  test('labels the row once', () => {
    expect(rowLabel('fix x')).toBe(`${ROW_PREFIX}fix x`)
    expect(rowLabel(`${ROW_PREFIX}fix x`)).toBe(`${ROW_PREFIX}fix x`)
  })
})

describe('finding axon', () => {
  test('home is HOME, or USERPROFILE where Windows sets no HOME', () => {
    expect(homeFrom({ HOME: '/Users/r', USERPROFILE: 'C:\\Users\\r' })).toBe('/Users/r')
    expect(homeFrom({ USERPROFILE: 'C:\\Users\\r' })).toBe('C:\\Users\\r')
    expect(homeFrom({})).toBe('')
  })
  const command = (env: object, options: object, platform = 'macos', home = '/h') =>
    axonCommand({ env, options: { axonPath: '', ...options }, home, platform })
  test('the command is the environment\'s, the option with ~ expanded, else the platform default', () => {
    expect(command({ BATON_AXON: '/x/fake' }, { axonPath: '~/p' })).toBe('/x/fake')
    expect(command({}, { axonPath: '~/p' })).toBe('/h/p')
    expect(command({}, { axonPath: '~\\bin\\pi.cmd' }, 'windows', 'C:\\Users\\r')).toBe('C:\\Users\\r\\bin\\pi.cmd')
    expect(command({}, {})).toBe('/h/.local/bin/axon')
    expect(command({}, {}, 'linux')).toBe('/h/.local/bin/axon')
    expect(command({}, {}, 'windows', 'C:\\Users\\r')).toBe('C:\\Users\\r\\bin\\axon.cmd')
  })
  test('a .cmd starts under cmd.exe on Windows; anything else as it is', () => {
    expect(axonArgv('C:/u/bin/axon.cmd', ['--mode', 'rpc'], 'windows')).toEqual(['cmd.exe', '/d', '/s', '/c', 'C:/u/bin/axon.cmd', '--mode', 'rpc'])
    expect(axonArgv('C:/u/bin/axon.exe', ['--mode'], 'windows')).toEqual(['C:/u/bin/axon.exe', '--mode'])
    expect(axonArgv('/h/.local/bin/axon', ['--mode'], 'macos')).toEqual(['/h/.local/bin/axon', '--mode'])
    expect(axonArgv('C:/Users/John Doe/bin/axon.cmd', ['--mode'], 'windows')).toBe(null)
  })
})

describe('records', () => {
  test('a record goes once its handoff ended and its last write is over 14 days old, never while running or asking', () => {
    const day = 24 * 60 * 60_000, now = 100 * day
    for (const status of ['done', 'stopped', 'interrupted'] as const) expect(recordExpired(status, now - 15 * day, now, 14)).toBe(true)
    expect(recordExpired('done', now - 13 * day, now, 14)).toBe(false)
    for (const status of ['running', 'question', undefined] as const) expect(recordExpired(status, now - 99 * day, now, 14)).toBe(false)
  })
})

describe('jobs axon leaves running', () => {
  test('reads pgids and Windows pids from running.json, and nothing from a bad file', () => {
    const doc = JSON.stringify({ axon: 9, platform: 'win32', jobs: [
      { kind: 'foreground', shell: 'bash', pgid: 4100, winpid: null },
      { kind: 'background', shell: 'powershell', n: 2, pgid: null, winpid: 7700 },
      { kind: 'background', shell: 'bash', n: 3, pgid: 1, winpid: null },
    ] })
    expect(leftJobs(doc)).toEqual([{ pgid: 4100, winpid: null }, { pgid: null, winpid: 7700 }])
    expect(leftJobs('')).toEqual([])
    expect(leftJobs('{"jobs":"x"}')).toEqual([])
    expect(runningJobsPath('/s/abc.jsonl')).toBe('/s/abc/jobs/running.json')
  })
})

describe('lines from axon that are not JSON', () => {
  test('are counted in one note, with the first of them', () => {
    expect(unparsedNote(1, 'oops')).toBe('dropped 1 line from axon that wasn\'t JSON, so its rows or results may be missing (first: "oops")')
    expect(unparsedNote(3, 'x'.repeat(300))).toContain(`dropped 3 lines from axon that weren't JSON`)
    expect(unparsedNote(3, 'x'.repeat(300))).toContain(`"${'x'.repeat(120)}"`)
  })
})
