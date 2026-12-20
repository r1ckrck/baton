// baton: the agent type `baton:pi`. Claude Code starts it with the Agent tool; this module answers that agent's model
// steps by running Pi in rpc mode, so the handoff is a native subagent that costs no Claude usage.
import type { Register } from 'claude-code'
import {
  AGENT_TYPE, FIRE_AND_FORGET, JsonlSplitter, PI_MODEL, answerFor, countHarness, followUpText, harnessLogPath,
  addressIn, isBatonLabelRequest, labelBrief, messageIdOf, mirrorBody, mirrorReady, noteFor, parseChecks, piName, renderReport, uiAction,
} from './core.ts'
import type { CheckRun, Report, Status } from './core.ts'
import * as snapshot from './snapshot.ts'
import type { Snapshot } from './snapshot.ts'

type Rec = Record<string, any>

/** What survives a reload or a restart: <records>/<task>/state.json. */
type Saved = {
  task: string
  agentId: string
  cwd: string
  description: string
  snap: Snapshot | null
  snapError: string | null
  checks: string[]
  texts: string[]
  session: string | null
  startedAt: number
  status: Status | 'running'
  mirrorBriefId: string | null
}

/** A handoff in this load of the module: the saved part plus the live Pi process. */
type Live = Saved & {
  token: any
  split: JsonlSplitter
  question: { req: Rec; text: string } | null
  settled: { aborted: boolean } | null
  responses: Map<string, Rec>
  notes: string[]
  labelsRefused: number
  runStart: number
}

type Outcome = { status: Status; why?: string }

const PI_BIN = '.local/bin/pi' // under HOME; BATON_PI overrides it (tests use a fake Pi)
const CHECK_TIMEOUT_MS = 10 * 60_000
const HEARTBEAT_MS = 30_000
const handoffs = new Map<string, Live>()
let home = ''
let piPath = ''
let rpcId = 0

const recordsDir = () => `${home}/.claude/baton`
const taskDir = (task: string) => `${recordsDir()}/${task}`

async function save($: any, h: Live): Promise<void> {
  const saved: Saved = {
    task: h.task, agentId: h.agentId, cwd: h.cwd, description: h.description, snap: h.snap, snapError: h.snapError,
    checks: h.checks, texts: h.texts, session: h.session, startedAt: h.startedAt, status: h.status, mirrorBriefId: h.mirrorBriefId,
  }
  await $.fs.write(`${taskDir(h.task)}/state.json`, JSON.stringify(saved, null, 2) + '\n')
}

async function load($: any, task: string): Promise<Saved | null> {
  if (!/^[\w-]+$/.test(task)) return null
  try { return JSON.parse(await $.fs.read(`${taskDir(task)}/state.json`)) as Saved } catch { return null }
}

function gitIo($: any, cwd: string): snapshot.Io {
  return {
    git: async (argv, opts) => {
      const r = await $.process.run(['git', ...argv], { cwd, env: opts?.env, timeoutMs: 120_000 })
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }
    },
    remove: (p) => $.fs.remove(p),
  }
}

/** A row in the agent's transcript that the person sees with ctrl+o; no model reads it. */
async function notice($: any, agentId: string, text: string): Promise<void> {
  await $.session.append({ message: { type: 'system', content: [{ type: 'text', text: `pi: ${text}` }] }, agentId })
}

async function send($: any, h: Live, rec: Rec): Promise<void> {
  await $.process.send({ token: h.token, text: JSON.stringify(rec) + '\n' })
}

async function rpc($: any, h: Live, type: string): Promise<string> {
  const id = `baton-${++rpcId}`
  await send($, h, { id, type })
  return id
}

async function openPi($: any, h: Live): Promise<void> {
  // The name is the Pi card's hall address: one per handoff, so nothing left for it reaches a later session.
  const argv = [piPath, '--mode', 'rpc', '--model', PI_MODEL, '--name', piName(h.task)]
  if (h.session) argv.push('--session', h.session)
  const opened = await $.process.open({ argv, cwd: h.cwd, env: { BATON_TASK: h.task } })
  h.token = opened.token
  h.split = new JsonlSplitter()
}

/** Ends Pi in order (stdin closed), and kills it if it hasn't gone 5 s later. */
function closePi($: any, h: Live): void {
  if (!h.token) return
  const token = h.token
  h.token = null
  void $.process.end({ token }).catch(() => {})
  $.clock.after(5_000, () => { void $.process.close({ token }).catch(() => {}) })
}

/** Takes in one of Pi's records; returns a progress note to show, if any. */
async function take($: any, h: Live, rec: Rec): Promise<string | null> {
  if (rec.type === 'response' && typeof rec.id === 'string') { h.responses.set(rec.id, rec); return null }
  if (rec.type === 'agent_settled') { h.settled = { aborted: !!rec.aborted }; return null }
  if (rec.type !== 'extension_ui_request') return noteFor(rec)
  const act = uiAction(rec)
  if (act.kind === 'decline-live') { await send($, h, act.response); h.notes.push(act.note); return act.note }
  if (act.kind === 'question') { h.question = { req: rec, text: act.text }; return 'asked Claude Code a question' }
  if (act.kind === 'note') return act.note
  if (!FIRE_AND_FORGET.has(rec.method)) h.notes.push(`ignored a "${rec.method}" request from Pi`)
  return null
}

/** Follows Pi until `until()` holds, it asks a question, or it goes away. Null means `until()` held. */
async function* follow($: any, h: Live, signal: AbortSignal, until: () => boolean): AsyncGenerator<any, Outcome | null> {
  let stopped = false
  const onAbort = () => {
    stopped = true
    if (!h.token) return
    void send($, h, { type: 'abort' }).catch(() => {})
    closePi($, h)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  let beat = Date.now()
  try {
    for (;;) {
      if (h.question) return { status: 'question' }
      if (until()) return null
      if (stopped || !h.token) return { status: 'stopped' }
      let piece: Rec
      try {
        piece = await $.process.read({ token: h.token })
      } catch (err) {
        if (stopped) return { status: 'stopped' }
        return { status: 'interrupted', why: `baton lost Pi: ${String(err).slice(0, 120)} (baton reloaded, or the session is closing)` }
      }
      if ('exit' in piece) {
        h.token = null
        if (stopped) return { status: 'stopped' }
        return { status: 'interrupted', why: `Pi exited with code ${piece.exit?.code ?? 'none'} before it finished` }
      }
      if (piece.stream !== 'stdout') continue
      for (const rec of h.split.feed(piece.text) as Rec[]) {
        const note = await take($, h, rec)
        if (note) await notice($, h.agentId, note)
        // A chunk now and then keeps the step's stream alive while Pi works; thinking text is not drawn.
        if (note || Date.now() - beat > HEARTBEAT_MS) { beat = Date.now(); yield { kind: 'thinking', index: 0, text: `${note ?? '...'}\n` } }
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

async function runChecks($: any, h: Live): Promise<CheckRun[]> {
  const runs: CheckRun[] = []
  for (const cmd of h.checks) {
    try {
      const r = await $.process.run(['/bin/sh', '-c', cmd], { cwd: h.cwd, timeoutMs: CHECK_TIMEOUT_MS })
      runs.push({ cmd, exitCode: r.exitCode, output: `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}` })
    } catch (err) {
      runs.push({ cmd, exitCode: null, output: String(err) })
    }
  }
  return runs
}

async function report($: any, h: Live, out: Outcome, answer: string | null, stats: Rec | null): Promise<string> {
  let diff: Report['diff'] = { unavailable: h.snapError ?? 'no snapshot was taken' }
  if (h.snap) {
    try {
      const d = await snapshot.diffSince(gitIo($, h.cwd), h.snap)
      const patchFile = `${taskDir(h.task)}/diff.patch`
      await $.fs.write(patchFile, d.patch)
      diff = { stat: d.stat, patch: d.patch, patchFile }
    } catch (err) {
      diff = { unavailable: `the diff failed: ${String(err).slice(0, 300)}` }
    }
  }
  const harness = h.session ? await $.fs.read(harnessLogPath(h.session)).catch(() => '') : ''
  const text = renderReport({
    task: h.task, status: out.status, why: out.why, answer, question: h.question?.text,
    diff, checks: out.status === 'done' ? await runChecks($, h) : [], durationMs: Date.now() - h.runStart, model: PI_MODEL,
    tokens: stats?.tokens ? { input: stats.tokens.input, output: stats.tokens.output } : undefined,
    counters: countHarness(harness, h.runStart), notes: h.notes, session: h.session,
  })
  await $.fs.write(`${taskDir(h.task)}/result.md`, text + '\n')
  return text
}

async function finish($: any, h: Live, out: Outcome, answer: string | null, stats: Rec | null): Promise<string> {
  h.status = out.status
  if (h.labelsRefused) h.notes.push(`refused ${h.labelsRefused} progress-label request${h.labelsRefused > 1 ? 's' : ''} from Claude Code`)
  if (out.status !== 'question') closePi($, h)
  await save($, h)
  const text = await report($, h, out, answer, stats)
  await mirror($, h, text)
  return text
}

/** Copies the brief (once) and this report into hall's thread for the Pi card, stored there and never delivered. */
async function mirror($: any, h: Live, reportText: string): Promise<void> {
  let outcome: string
  try {
    outcome = await mirrorNow($, h, reportText)
  } catch (err) {
    outcome = `failed: ${String(err).slice(0, 200)}`
  }
  const file = `${taskDir(h.task)}/mirror.txt`
  const before = await $.fs.read(file).catch(() => '')
  await $.fs.write(file, `${before}${new Date().toISOString()} ${outcome}\n`)
}

async function mirrorNow($: any, h: Live, reportText: string): Promise<string> {
  const send = (await $.tool.list()).find((t: Rec) => t.name === 'mcp__roster__send')
  const notReady = mirrorReady(send?.inputSchema)
  if (notReady) return `skipped: ${notReady}`
  const listed = await $.tool.call({ tool: 'mcp__roster__list' })
  const to = addressIn(String(listed.text ?? ''), piName(h.task))
  if (!to) return `skipped: no hall card for ${piName(h.task)} yet`
  if (!h.mirrorBriefId) {
    const sent = await $.tool.call({ tool: 'mcp__roster__send', to, kind: 'handoff', mirror: true, body: mirrorBody(h.texts[0] ?? '') })
    h.mirrorBriefId = messageIdOf(String(sent.text ?? ''))
    if (!h.mirrorBriefId) return `brief not mirrored: ${String(sent.text ?? sent.deny ?? '').slice(0, 200)}`
    await save($, h)
  }
  const sent = await $.tool.call({ tool: 'mcp__roster__send', to, kind: 'result', mirror: true, replyTo: h.mirrorBriefId, body: mirrorBody(reportText) })
  return `mirrored to ${to}: ${String(sent.text ?? sent.deny ?? '').slice(0, 200)}`
}

function newSaved(agentId: string, description: string, cwd: string, brief: string): Saved {
  return {
    task: agentId, agentId, cwd, description, snap: null, snapError: null, checks: parseChecks(brief), texts: [brief],
    session: null, startedAt: Date.now(), status: 'running', mirrorBriefId: null,
  }
}

/** The handoff behind an agent: this load's, the saved one after a reload, or a new one with its snapshot. */
async function handoffFor($: any, agentId: string, description: string, cwd: string, brief: string): Promise<Live> {
  const known = handoffs.get(agentId)
  if (known) return known
  const saved = await load($, agentId)
  const h: Live = {
    ...(saved ?? newSaved(agentId, description, cwd, brief)),
    token: null, split: new JsonlSplitter(), question: null, settled: null, responses: new Map(), notes: [], labelsRefused: 0, runStart: Date.now(),
  }
  handoffs.set(agentId, h)
  if (!saved) {
    await $.fs.write(`${taskDir(h.task)}/brief.md`, brief + '\n')
    try { h.snap = await snapshot.take(gitIo($, cwd), h.task) } catch (err) { h.snapError = `no snapshot: ${String(err).slice(0, 200)}` }
  }
  return h
}

/** One turn of a baton agent: start, continue or answer Pi, follow it to an outcome, and return the report. */
async function* turn($: any, agentId: string, description: string, cwd: string, signal: AbortSignal): AsyncGenerator<any, string> {
  const rows: Rec[] = await $.session.messages({ agentId })
  const lastUser = String(rows.filter((r) => r.role === 'user').at(-1)?.text ?? '')
  const h = await handoffFor($, agentId, description, cwd, lastUser)
  h.runStart = Date.now()
  h.notes = []
  h.labelsRefused = 0
  h.settled = null
  h.status = 'running'
  await save($, h)

  if (h.question && h.token) {
    const reply = followUpText(lastUser)
    await send($, h, answerFor(h.question.req, reply))
    h.question = null
    await notice($, agentId, `got its answer: ${reply.slice(0, 120)}`)
  } else {
    const first = !h.session
    const text = first ? labelBrief(lastUser) : followUpText(lastUser)
    if (!first) h.texts.push(text)
    if (!h.token) await openPi($, h)
    const stateId = await rpc($, h, 'get_state')
    await send($, h, { type: 'prompt', message: text })
    await notice($, agentId, first ? `started in ${cwd}` : `follow-up: ${text.slice(0, 120)}`)
    const started = yield* follow($, h, signal, () => h.responses.has(stateId))
    if (started) return finish($, h, started, null, null)
    h.session = h.responses.get(stateId)?.data?.sessionFile ?? null
    await save($, h)
  }

  const out = yield* follow($, h, signal, () => h.settled !== null)
  if (out) return finish($, h, out, null, null)
  // `follow` set it; TypeScript still narrows it to the null set at the top of this turn.
  if ((h.settled as Live['settled'])?.aborted) return finish($, h, { status: 'interrupted', why: 'Pi aborted the run' }, null, null)
  const answerId = await rpc($, h, 'get_last_assistant_text')
  const statsId = await rpc($, h, 'get_session_stats')
  const got = yield* follow($, h, signal, () => h.responses.has(answerId) && h.responses.has(statsId))
  if (got) return finish($, h, got, null, null)
  return finish($, h, { status: 'done' }, h.responses.get(answerId)?.data?.text ?? null, h.responses.get(statsId)?.data ?? null)
}

const AGENT_DESCRIPTION = [
  "Hands a task to a local agent: Pi on cortex's local model, working in this project, at no Claude usage. Use it for well-scoped work you will review.",
  'The prompt is a handoff brief: Goal; Key files; Decisions so far; What to return; and a "Checks:" list of shell commands, one per line, that baton runs after Pi finishes.',
  "Its result is data: Pi's answer, the diff against a snapshot taken at the start (untracked files included), the checks' output, and how to revert. Pi does not commit and cannot run commands that go live.",
  'One handoff at a time. Run it in the background.',
].join(' ')

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const out = await next(e)
    home = (await $.env.get('HOME')) ?? ''
    piPath = (await $.env.get('BATON_PI')) || `${home}/${PI_BIN}`
    await $.agent.register({
      name: 'pi', description: AGENT_DESCRIPTION, prompt: 'Unused: baton answers this agent without a model.',
      tools: [], background: true, omitClaudeMd: true,
    })
    await $.tool.register({
      name: 'revert',
      description: 'Puts the working tree back as it was when a baton handoff started: files Pi changed or deleted are restored, files it added are removed. Refuses if HEAD moved during the handoff.',
      inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'The task id from the baton result.' } }, required: ['task'] },
    })
    return out
  })

  // One handoff at a time.
  on('agent.spawn', async ($, e, next) => {
    if (e.subagentType !== AGENT_TYPE) return next(e)
    const busy = [...handoffs.values()].find((h) => h.status === 'running' || h.status === 'question')
    // Resuming the busy handoff itself is how a question gets its answer.
    if (!busy || e.resume?.agentId === busy.agentId) return next(e)
    const what = busy.status === 'question' ? 'is waiting on a question' : 'is still running'
    return { deny: `baton: the handoff "${busy.description}" ${what}. Wait for its result, answer it, or stop it (x on its row), then start another.` } as any
  })

  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) return yield* next(e)
    const info = (await $.agent.list()).find((a) => a.id === e.agentId)
    if (info?.type !== AGENT_TYPE) return yield* next(e)
    const env = await $.process.hookEnv()
    const cwd = env.CLAUDE_PROJECT_DIR || ((await $.env.get('PWD')) ?? '')
    const text: string = yield* turn($, e.agentId, info.description, cwd, next.signal)
    yield { kind: 'text', index: 1, text }
    return { turnId: e.turnId, index: e.index, answer: text, toolUses: [] } as any
  })

  on('tool.call', { tool: 'mcp__baton__revert' }, async ($, e: any) => {
    const task = String(e.task ?? '')
    const saved = await load($, task)
    if (!saved) return { result: `baton: no handoff "${task}" in ${recordsDir()}.` }
    if (!saved.snap) return { result: `baton: handoff "${task}" has no snapshot (${saved.snapError ?? 'none taken'}).` }
    const st = handoffs.get(saved.agentId)?.status ?? saved.status
    if (st === 'running' || st === 'question') return { result: `baton: handoff "${task}" is still ${st === 'running' ? 'running' : 'waiting on a question'}; stop it first.` }
    try {
      const r = await snapshot.revert(gitIo($, saved.cwd), saved.snap)
      return { result: `baton: reverted to the snapshot of "${task}": ${r.restored} files restored, ${r.removed.length} removed${r.removed.length ? ` (${r.removed.join(', ')})` : ''}.` }
    } catch (err) {
      return { result: `baton: revert of "${task}" failed: ${String(err)}` }
    }
  })

  // The engine's Haiku progress label for a running baton agent: refused, so a handoff costs no Claude usage.
  on('http.fetch', async ($, e: any, next) => {
    if (next.origin.plugin !== 'engine' || !String(e.url).includes('/v1/messages')) return next(e)
    const body = String(e.init?.body ?? e.body ?? '')
    if (!body.includes('progress label')) return next(e)
    const running = (await $.agent.list()).filter((a) => a.status === 'running')
    const onlyBaton = running.length > 0 && running.every((a) => a.type === AGENT_TYPE)
    const texts = new Set([...handoffs.values()].flatMap((h) => h.texts))
    if (!isBatonLabelRequest(body, texts, onlyBaton)) return next(e)
    for (const h of handoffs.values()) if (h.status === 'running') h.labelsRefused += 1
    return { deny: 'baton: no progress label for a local agent' } as any
  })

  // Session end: Pi goes with the session; the record says interrupted, since no one is left to tell.
  on('session.end', async ($, e, next) => {
    for (const h of handoffs.values()) {
      if (!h.token) continue
      h.status = 'interrupted'
      await save($, h).catch(() => {})
      await $.process.close({ token: h.token }).catch(() => {})
    }
    return next(e)
  })
}
