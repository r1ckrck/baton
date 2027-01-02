// baton: the agent type `baton:axon`. Claude Code starts it with the Agent tool; this module answers that agent's model
// steps by running axon in rpc mode, so the handoff is a native subagent that costs no Claude usage.
import type { Register } from 'claude-code'
import {
  AGENT_TYPE, FIRE_AND_FORGET, JsonlSplitter, addressIn, answerFor, countHarness, followUpText, repeatedReport, wrappedMessage, harnessLogPath,
  checkRun, unparsedNote, homeFrom, leftJobs, runningJobsPath, installedVersion, axonArgv, axonCommand, isBatonLabelRequest, labelBrief, rowLabel, spawnRefusal, messageIdOf, mirrorBody, mirrorReady, noteFor, parseChecks, axonName,
  AXON_EXIT_GRACE_MS, recordExpired, renderReport, rosterTool, uiAction,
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
  briefSent: boolean
  session: string | null
  status: Status | 'running'
  mirrorBriefId: string | null
  /** User rows of the agent's conversation at the last turn baton ran; a turn with no new one carries nothing for axon. */
  userRows: number
  lastReport: string | null
  /** Lines from axon this run that weren't JSON, which baton can't read and so drops, and the first of them. */
  unparsed: { count: number; first: string }
}

/** A handoff in this load of the module: the saved part plus the live axon process. */
type Live = Saved & {
  token: any
  split: JsonlSplitter
  pendingRead: Promise<Rec> | null
  /** axon's records read but not yet taken: a step ends at a tool call, the rest wait for the next step. */
  queue: Rec[]
  /** True between a step that ended at an axon tool call and the step that follows it. */
  following: boolean
  /** axon's process id, for its tree at a stop. */
  pid: number | null
  /** This handoff's runs, counted, and the last one reported: one report per run. */
  run: number
  reportedRun: number
  /** axon has said something this run, and a new message of it has begun: the view separates the two. */
  said: boolean
  /** axon's text since its last tool call, not yet shown. */
  held: string
  gap: boolean
  question: { req: Rec; text: string } | null
  settled: { aborted: boolean } | null
  /** Messages main sent while axon ran, not yet given to axon. */
  inbox: string[]
  /** This run so far: whether axon finished, its answer and counters, the diff, and the checks. */
  axonDone: boolean
  answer: string | null
  stats: Rec | null
  diff: Report['diff'] | null
  checkRuns: CheckRun[]
  responses: Map<string, Rec>
  notes: string[]
  labelsRefused: number
  /** The worker has its report to make. */
  reporting: boolean
  runStart: number
}

type Outcome = { status: Status; why?: string }

const CHECK_TIMEOUT_MS = 10 * 60_000
const HEARTBEAT_MS = 30_000
const handoffs = new Map<string, Live>()
/** The handoff the one-at-a-time rule holds the slot for, from its spawn until its turn ends; agentId null while it spawns. */
let slot: { agentId: string | null } | null = null
const spawnCwd = new Map<string, string>()
const SNAPSHOT_GONE = `snapshot is older than ${snapshot.KEEP_DAYS} days and gone`
const HANDBACK_TOOL = 'SubagentHandback'
const ROW_TOOL = 'mcp__baton__axon' as const
let home = ''
/** From the plugin's options (plugin.json userConfig); BATON_AXON overrides the path, as the tests do with a fake axon. */
let axonPath = ''
let axonModel = ''
let platform = ''
/** Git Bash, where axon's shell runs on Windows: Git for Windows' own install, else a per-user one. */
let gitBash = ''
let person = ''
let rpcId = 0

const recordsDir = () => `${home}/.claude/baton`
const taskDir = (task: string) => `${recordsDir()}/${task}`

async function save($: any, h: Live): Promise<void> {
  const saved: Saved = {
    task: h.task, agentId: h.agentId, cwd: h.cwd, description: h.description, snap: h.snap, snapError: h.snapError,
    checks: h.checks, texts: h.texts, briefSent: h.briefSent, session: h.session, status: h.status,
    mirrorBriefId: h.mirrorBriefId, userRows: h.userRows, lastReport: h.lastReport, unparsed: h.unparsed,
  }
  await $.fs.write(`${taskDir(h.task)}/state.json`, JSON.stringify(saved, null, 2) + '\n')
}

async function load($: any, task: string): Promise<Saved | null> {
  if (!/^[\w-]+$/.test(task)) return null
  try { return JSON.parse(await $.fs.read(`${taskDir(task)}/state.json`)) as Saved } catch { return null }
}

/** Deletes the records of handoffs that ended over KEEP_DAYS ago, as dropOld does their snapshots. */
async function dropOldRecords($: any, now = Date.now()): Promise<void> {
  for (const dir of await $.fs.list(recordsDir())) {
    if (dir.kind !== 'dir' || handoffs.has(dir.name)) continue
    const files: { name: string; mtimeMs: number }[] = await $.fs.list(taskDir(dir.name))
    const saved = await load($, dir.name)
    if (!recordExpired(saved?.status, Math.max(...files.map((f) => f.mtimeMs)), now, snapshot.KEEP_DAYS)) continue
    for (const f of files) await $.fs.remove(`${taskDir(dir.name)}/${f.name}`)
    await $.fs.remove(taskDir(dir.name))
  }
}

function gitIo($: any, cwd: string): snapshot.Io {
  return {
    git: async (argv, opts) => {
      const r = await $.process.run(['git', ...argv], { cwd, env: opts?.env, stdin: opts?.stdin, timeoutMs: 120_000 })
      return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, truncated: r.isStdoutTruncated }
    },
    remove: (p) => $.fs.remove(p),
    copy: (from, to) => $.fs.copy(from, to),
  }
}

/**
 * The worker that session.start starts with its own `$`, which outlives any one hook. It reports a stopped handoff, whose
 * step's `$`, and a timer started from it, reject every call; it ends axon, and copies reports to hall.
 */
type ReportJob = { stop?: boolean; run: number; h: Live; out: Outcome; resolve: (text: string) => void; reject: (err: unknown) => void }
const reportJobs: ReportJob[] = []
/** axon processes to end: the worker's `$` outlives the hook that let go of them, so its timers still fire. */
type AxonEnd = { token: string; pid: number | null; session: string | null; now: boolean }
const axonEnds: AxonEnd[] = []
/** Reports to copy to hall, one after the other: a follow-up's copy needs the brief's message id from the first. */
const hallCopies: { h: Live; text: string }[] = []
/** axon ends still running, by session file: an axon reopened on that session waits, so the old end can't take its jobs. */
const axonEnding = new Map<string, Promise<void>>()
/** What each agent's latest turn began with, by agent id. */
const begins = new Map<string, { turnId: string; text: string }>()
let wakeWorker: (() => void) | null = null
let workerUp = false

async function reportWorker($: any): Promise<void> {
  workerUp = true
  let copying = Promise.resolve()
  for (;;) {
    const end = axonEnds.shift()
    if (end) { void endAxonOnce($, end); continue }
    const copy = hallCopies.shift()
    if (copy) { copying = copying.then(() => mirror($, copy.h, copy.text)); continue }
    const job = reportJobs.shift()
    if (!job) { await new Promise<void>((resolve) => { wakeWorker = resolve }); wakeWorker = null; continue }
    const h = job.h
    // One report per run: a second (a stop heard twice) or one for a run since replaced is dropped.
    if (job.run !== h.run || h.reportedRun === job.run) { h.reporting = false; job.resolve(h.lastReport ?? ''); continue }
    h.reportedRun = job.run
    // A handoff whose agent was stopped outside a step: axon ends first, so the diff is what axon left.
    if (job.stop) {
      if (h.token) await send($, h, { type: 'abort' }).catch(() => {})
      const axon = takeAxon(h)
      if (axon) await endAxonOnce($, { ...axon, now: true })
      h.following = false
    }
    await finishWork($, h, job.out).then(job.resolve, job.reject)
    h.reporting = false
  }
}

const wait = ($: any, ms: number) => new Promise<void>((resolve) => { $.clock.after(ms, () => resolve()) })

/** Runs endAxon, known by its session file until it is done. */
async function endAxonOnce($: any, end: AxonEnd): Promise<void> {
  const ending = endAxon($, end)
  if (!end.session) return ending
  axonEnding.set(end.session, ending)
  await ending.finally(() => { if (axonEnding.get(end.session!) === ending) axonEnding.delete(end.session!) })
}

/**
 * Ends an axon for certain. Its input is closed first: axon then stops, leaves cortex's line and has axon stop the
 * jobs it started (AXON_STOP_JOBS). On Windows that is the only way its cleanup runs, since a signal ends it at once. An axon
 * still there after the grace (for a stop, at once off Windows) gets SIGTERM, which runs the same cleanup, and SIGKILL
 * after a second grace; on Windows `taskkill /T`. Last, the job groups axon still lists, for an axon that died before
 * its cleanup. An axon that exited by itself is not signalled by pid, so no pid it once had is hit after reuse.
 */
async function endAxon($: any, end: AxonEnd): Promise<void> {
  const { token, pid, session } = end
  const windows = platform === 'windows'
  await $.process.end({ token }).catch(() => {})
  let gone = !end.now || windows ? await exited($, token, AXON_EXIT_GRACE_MS) : false
  if (!gone && windows) {
    // A signal ends cmd.exe at once, after which taskkill can no longer walk from it to axon: taskkill only. Only TERM
    // and KILL exist there, so `tasklist` says whether that pid is still axon's cmd.exe (not a reuse).
    const listed: Rec = pid ? await $.process.run(['tasklist', '/NH', '/FI', `PID eq ${pid}`, '/FI', 'IMAGENAME eq cmd.exe']).catch(() => ({})) : {}
    if (pid && String(listed.stdout ?? '').includes(String(pid))) await $.process.run(['taskkill', '/T', '/F', '/PID', String(pid)]).catch(() => {})
  } else if (!gone) {
    gone = !(await $.process.signal({ token, signal: 'SIGTERM', to: 'group' }).then(() => true, () => false))
    if (!gone && !(await exited($, token, AXON_EXIT_GRACE_MS))) await $.process.signal({ token, signal: 'SIGKILL', to: 'group' }).catch(() => {})
  }
  await $.process.close({ token }).catch(() => {})
  if (session) await endLeftJobs($, session)
}

/** Whether axon exits within `ms`: its output ends with the exit, or the token ends with it. */
async function exited($: any, token: string, ms: number): Promise<boolean> {
  const exit = (async () => {
    for (;;) if ('exit' in ((await $.process.read({ token })) as Rec)) return true
  })().catch(() => true)
  return Promise.race([exit, wait($, ms).then(() => false)])
}

/**
 * Ends the job groups axon's shell still lists for an axon session, then removes the list, so a later run never acts on
 * an old one: SIGTERM, then SIGKILL a second later (KILL first leaves an `npm run` server listening). On Windows through
 * Git Bash, whose groups taskkill can't see; a job with a Windows pid alone (PowerShell), or one whose Git Bash call
 * failed, by taskkill. "No such process" (exit 1) is the normal answer for a group already gone.
 */
async function endLeftJobs($: any, session: string): Promise<void> {
  const file = runningJobsPath(session)
  const jobs = leftJobs(await $.fs.read(file).catch(() => ''))
  await $.fs.remove(file).catch(() => {})
  const groups = jobs.flatMap((j) => (j.pgid ? [`-${j.pgid}`] : []))
  const windows = platform === 'windows'
  let bashFailed = false
  const kill = async (sig: string) => {
    if (!groups.length) return
    if (!windows) { await $.process.run(['kill', `-${sig}`, '--', ...groups]).catch(() => {}); return }
    // Git Bash takes the command from an env var, as Pi runs it: passed as an argument it exits 127 here.
    const ran: Rec | null = await $.process.run([gitBash, '-c', 'eval "$PI_BASH_COMMAND"'], { env: { PI_BASH_COMMAND: `kill -${sig} -- ${groups.join(' ')}` } }).catch(() => null)
    if (!ran || ran.exitCode > 1) bashFailed = true
  }
  await kill('TERM')
  if (groups.length) await wait($, 1_000)
  await kill('KILL')
  if (windows) {
    for (const j of jobs) if (j.winpid && (!j.pgid || bashFailed)) await $.process.run(['taskkill', '/T', '/F', '/PID', String(j.winpid)]).catch(() => {})
  }
}

/** Marks a handoff stopped from outside its steps and has the worker stop axon and write the report. */
function stopHandoff(h: Live, why?: string): void {
  h.status = 'stopped'
  freeSlot(h)
  h.reporting = true
  reportJobs.push({ stop: true, run: h.run, h, out: { status: 'stopped', why }, resolve: () => {}, reject: () => {} })
  wakeWorker?.()
}

async function finishWork($: any, h: Live, out: Outcome): Promise<string> {
  await save($, h)
  h.diff ??= await takeDiff($, h)
  const text = await report($, h, out)
  h.lastReport = text
  await save($, h)
  hallCopies.push({ h, text })
  wakeWorker?.()
  return text
}

/** A row in the agent's transcript that the person sees with ctrl+o; no model reads it. */
async function notice($: any, agentId: string, text: string): Promise<void> {
  await $.session.append({ message: { type: 'system', content: [{ type: 'text', text: `axon: ${text}` }] }, agentId })
}

async function send($: any, h: Live, rec: Rec): Promise<void> {
  await $.process.send({ token: h.token, text: JSON.stringify(rec) + '\n' })
}

async function rpc($: any, h: Live, rec: Rec): Promise<string> {
  const id = `baton-${++rpcId}`
  await send($, h, { ...rec, id })
  return id
}

async function openAxon($: any, h: Live): Promise<void> {
  h.queue = []
  const args = ['--mode', 'rpc', '--model', axonModel, '--name', axonName(h.task)]
  if (h.session) args.push('--session', h.session)
  const argv = axonArgv(axonPath, args, platform)
  if (!argv) throw new Error(`the axon path "${axonPath}" has a space, which cmd.exe can't start; set baton's axon setting to a path without spaces`)
  // The previous axon of this session is still ending: it would end the new one's jobs, listed in the same file.
  if (h.session) await axonEnding.get(h.session)?.catch(() => {})
  // A list left by an earlier run of this session would name groups that may since belong to something else.
  if (h.session) await $.fs.remove(runningJobsPath(h.session)).catch(() => {})
  // AXON_STOP_JOBS: axon's shell stops the jobs it started when axon ends, and lists the live ones for baton.
  const opened = await $.process.open({ argv, cwd: h.cwd, env: { BATON_TASK: h.task, AXON_STOP_JOBS: '1' } })
  h.token = opened.token
  h.pid = opened.pid ?? null
  h.split = new JsonlSplitter()
  h.pendingRead = null
}

/** Takes axon off the handoff: nothing of baton's reads or writes it after this. */
function takeAxon(h: Live): { token: string; pid: number | null; session: string | null } | null {
  if (!h.token) return null
  const axon = { token: h.token, pid: h.pid, session: h.session }
  h.token = null
  h.pendingRead = null
  return axon
}

/** Lets go of axon; the worker, whose `$` outlives this hook, makes sure it ends (at once when `now`, for a stop). */
function closeAxon($: any, h: Live, now = false): void {
  const axon = takeAxon(h)
  if (!axon) return
  if (!workerUp) { void $.process.close({ token: axon.token }).catch(() => {}); return }
  axonEnds.push({ ...axon, now })
  wakeWorker?.()
}

/** Frees the one-at-a-time slot if this handoff holds it; one with no id yet is this agent's own spawn. */
function freeSlot(h: Live): void {
  if (slot && (slot.agentId === h.agentId || slot.agentId === null)) slot = null
}

/** Takes in one of axon's records; returns a progress note to show, if any. */
async function take($: any, h: Live, rec: Rec): Promise<string | null> {
  if (rec.type === 'response' && typeof rec.id === 'string') { h.responses.set(rec.id, rec); return null }
  if (rec.type === 'agent_settled') { h.settled = { aborted: !!rec.aborted }; return null }
  if (rec.type === 'baton_unparsed') {
    if (!h.unparsed.count) h.unparsed.first = String(rec.line ?? '')
    h.unparsed.count += 1
    return null
  }
  if (rec.type !== 'extension_ui_request') return noteFor(rec)
  const act = uiAction(rec)
  if (act.kind === 'decline-live') { await send($, h, act.response); h.notes.push(act.note); return act.note }
  if (act.kind === 'question') {
    // axon answers a dialog with a timeout on its own, so it can't wait for Claude Code.
    if (rec.timeout) { h.notes.push(`axon asked "${act.text.split('\n')[0]}" with a ${rec.timeout} ms timeout; it went on without an answer`); return 'asked a timed question' }
    h.question = { req: rec, text: act.text }
    return 'asked Claude Code a question'
  }
  if (act.kind === 'note') return act.note
  if (!FIRE_AND_FORGET.has(rec.method)) h.notes.push(`ignored a "${rec.method}" request from axon`)
  return null
}

const tick = ($: any, ms: number) => wait($, ms).then(() => 'tick' as const)

type Row = { row: string }

/**
 * Follows axon until `until()` holds, it asks a question, or it goes away. Null means `until()` held. With `rows`, an axon
 * tool call ends the follow as a Row, to be shown as one step of the agent; the records after it wait in `h.queue`.
 */
async function* follow($: any, h: Live, signal: AbortSignal, until: () => boolean, rows = false): AsyncGenerator<any, Outcome | Row | null> {
  let stopped = false
  const onAbort = () => {
    stopped = true
    if (!h.token) return
    void send($, h, { type: 'abort' }).catch(() => {})
    closeAxon($, h, true)
  }
  if (signal.aborted) onAbort()
  else signal.addEventListener('abort', onAbort, { once: true })
  try {
    for (;;) {
      if (stopped) return { status: 'stopped' }
      if (h.question) return { status: 'question' }
      if (until()) return null
      const rec = h.queue.shift()
      if (rec) {
        // axon's own words, as they come: the agent's text in the view.
        if (rec.type === 'message_start' && rec.message?.role === 'assistant') h.gap = true
        const delta = rec.type === 'message_update' && rec.assistantMessageEvent?.type === 'text_delta' ? rec.assistantMessageEvent.delta : null
        if (typeof delta === 'string') {
          // Held until a tool call follows: axon's last words are its answer, which the report carries.
          if (rows) h.held += (h.gap && h.said ? '\n\n' : '') + delta
          h.gap = false
          h.said = true
          continue
        }
        const note = await take($, h, rec)
        if (!note) continue
        if (rows && rec.type === 'tool_execution_start') {
          if (h.held) yield { kind: 'text', index: 0, text: h.held }
          h.held = ''
          return { row: note }
        }
        await notice($, h.agentId, note)
        continue
      }
      if (!h.token) return { status: 'interrupted', why: 'axon is gone' }
      if (!h.pendingRead) {
        h.pendingRead = $.process.read({ token: h.token })
        h.pendingRead!.catch(() => {}) // read again below; this only marks a rejection that waits between follows as seen
      }
      let piece: Rec | 'tick'
      try {
        piece = await Promise.race([h.pendingRead as Promise<Rec>, tick($, HEARTBEAT_MS)])
      } catch (err) {
        h.pendingRead = null
        if (stopped) return { status: 'stopped' }
        return { status: 'interrupted', why: `baton lost axon: ${String(err).slice(0, 120)} (baton reloaded, or the session is closing)` }
      }
      // A chunk now and then keeps the step's stream alive while axon is silent. It carries no text: thinking is not
      // drawn, and the engine counts its text as the agent's tokens.
      if (piece === 'tick') { yield { kind: 'thinking', index: 2, text: ' ' }; continue }
      h.pendingRead = null
      if ('exit' in piece) {
        h.token = null
        if (stopped) return { status: 'stopped' }
        return { status: 'interrupted', why: `axon exited with code ${piece.exit?.code ?? 'none'} before it finished` }
      }
      if (piece.stream !== 'stdout') continue
      h.queue.push(...(h.split.feed(piece.text) as Rec[]))
      yield { kind: 'thinking', index: 2, text: ' ' }
    }
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * The brief's checks, run as main's own Bash calls: Claude Code's permission rules and dialogs apply to them. The step
 * runs them itself: a hook has 40 s of its own time (10 in some builds), and only a `$` call of its own stops that clock.
 */
async function runChecks($: any, h: Live, signal: AbortSignal): Promise<void> {
  for (const cmd of h.checks) {
    if (signal.aborted) return
    const ran: Rec = await $.agent.call({ tool: 'Bash', input: { command: `cd ${JSON.stringify(h.cwd)} && ${cmd}`, timeout: CHECK_TIMEOUT_MS, description: `baton check: ${cmd}`.slice(0, 80) } }, { signal })
      .catch((err: unknown) => ({ deny: String(err) }))
    // Its files would land in the next handoff's diff.
    const background = ran.result?.backgroundTaskId
    if (background) await $.agent.call({ tool: 'TaskStop', input: { task_id: background } }).catch(() => null)
    h.checkRuns.push(ran.deny && signal.aborted ? { cmd, exitCode: null, output: '' } : checkRun(cmd, ran))
  }
}

/** What changed since the start snapshot. */
async function takeDiff($: any, h: Live): Promise<Report['diff']> {
  if (!h.snap) return { unavailable: h.snapError ?? 'no snapshot was taken' }
  if (await snapshot.isDropped(gitIo($, h.cwd), h.snap).catch(() => false)) return { unavailable: `the start ${SNAPSHOT_GONE}` }
  try {
    const d = await snapshot.diffSince(gitIo($, h.cwd), h.snap)
    const patchFile = `${taskDir(h.task)}/diff.patch`
    await $.fs.write(patchFile, d.patch)
    return { stat: d.stat, patch: d.patch, patchFile, truncated: d.truncated }
  } catch (err) {
    return { unavailable: `the diff failed: ${String(err).slice(0, 300)}` }
  }
}

/** Takes the diff in the step. One cut short by a stop is left to the worker. */
async function diffInStep($: any, h: Live, signal: AbortSignal): Promise<void> {
  if (h.diff || signal.aborted) return
  const diff = await takeDiff($, h)
  if (!signal.aborted) h.diff = diff
}

async function report($: any, h: Live, out: Outcome): Promise<string> {
  const harness = h.session ? await $.fs.read(harnessLogPath(h.session)).catch(() => '') : ''
  const notes = [...h.notes]
  if (h.unparsed.count) notes.push(unparsedNote(h.unparsed.count, h.unparsed.first))
  if (h.labelsRefused) notes.push(`refused ${h.labelsRefused} progress-label request${h.labelsRefused > 1 ? 's' : ''} from Claude Code`)
  // With a question open, the messages wait in the inbox for the run that follows its answer.
  const waiting = out.status === 'question' ? h.inbox : h.inbox.splice(0)
  if (waiting.length) notes.push(`${out.status === 'question' ? 'axon gets your message once its question is answered' : 'axon did not get your message, so send it again'}: ${waiting.map((m) => JSON.stringify(m.slice(0, 200))).join(', ')}`)
  const stoppedAt = !h.axonDone ? undefined : h.checkRuns.filter((c) => c.exitCode !== null).length < h.checks.length ? 'axon had finished; its checks had not' : 'axon had finished'
  const text = renderReport({
    person, task: h.task, status: out.status, why: out.why ?? (out.status === 'stopped' ? stoppedAt : undefined), answer: h.answer, question: h.question?.text,
    diff: h.diff ?? { unavailable: 'no diff was taken' }, checks: h.checkRuns, durationMs: Date.now() - h.runStart, model: axonModel,
    tokens: h.stats?.tokens ? { input: h.stats.tokens.input, output: h.stats.tokens.output } : undefined,
    counters: countHarness(harness, h.runStart), notes, session: h.session,
  })
  await $.fs.write(`${taskDir(h.task)}/result.md`, text + '\n')
  return text
}

/**
 * Ends a run and returns its report. The step makes the report itself, so no wait on the worker can lose it (see
 * runChecks); only a stopped step, whose `$` rejects every call, leaves it to the worker.
 */
async function finish($: any, h: Live, signal: AbortSignal, out: Outcome): Promise<string> {
  if (out.status !== 'question') closeAxon($, h)
  await diffInStep($, h, signal)
  h.status = out.status
  h.following = false
  freeSlot(h)
  if (!signal.aborted || !workerUp) {
    const text = await finishWork($, h, out)
    h.reportedRun = h.run
    return text
  }
  h.reporting = true
  return new Promise((resolve, reject) => {
    reportJobs.push({ run: h.run, h, out, resolve, reject })
    wakeWorker?.()
  })
}

/** Copies the brief (once) and this report into hall's thread for the axon card, stored there and never delivered. */
async function mirror($: any, h: Live, reportText: string): Promise<void> {
  try {
    const outcome = await mirrorNow($, h, reportText).catch((err) => `failed: ${String(err).slice(0, 200)}`)
    const file = `${taskDir(h.task)}/mirror.txt`
    const before = await $.fs.read(file).catch(() => '')
    await $.fs.write(file, `${before}${new Date().toISOString()} ${outcome}\n`)
  } catch {
    // The mirror is a copy for viewing, made after the report is handed over.
  }
}

async function mirrorNow($: any, h: Live, reportText: string): Promise<string> {
  const tools: Rec[] = await $.tool.list()
  const send = rosterTool(tools as { name: string }[], 'send') as Rec | undefined
  const list = rosterTool(tools as { name: string }[], 'list') as Rec | undefined
  const installed = await $.fs.read(`${home}/.claude/plugins/installed_plugins.json`).catch(() => '')
  const notReady = mirrorReady(send as any, installedVersion(installed, 'roster'))
  if (notReady) return `skipped: ${notReady} (${tools.length} tools seen${tools.some((t) => /roster/i.test(t.name)) ? `: ${tools.filter((t) => /roster/i.test(t.name)).map((t) => t.name).join(', ')}` : ''})`
  // axon has ended by now, so its card is offline: list offline cards too, in this project only.
  const project = (h.snap?.root ?? h.cwd).split('/').filter(Boolean).pop() ?? ''
  const listed = await $.tool.call({ tool: list?.name ?? 'mcp__roster__list', online: false, project })
  const to = addressIn(String(listed.text ?? ''), axonName(h.task))
  if (!to) return `skipped: no hall card for ${axonName(h.task)} in project ${project}`
  if (!h.mirrorBriefId) {
    const sent = await $.tool.call({ tool: send!.name, to, kind: 'handoff', mirror: true, body: mirrorBody(h.texts[0] ?? '') })
    h.mirrorBriefId = messageIdOf(String(sent.text ?? ''))
    if (!h.mirrorBriefId) return `brief not mirrored: ${String(sent.text ?? sent.deny ?? '').slice(0, 200)}`
    await save($, h)
  }
  const sent = await $.tool.call({ tool: send!.name, to, kind: 'result', mirror: true, replyTo: h.mirrorBriefId, body: mirrorBody(reportText) })
  return `mirrored to ${to}: ${String(sent.text ?? sent.deny ?? '').slice(0, 200)}`
}

function newSaved(agentId: string, description: string, cwd: string, brief: string): Saved {
  return {
    task: agentId, agentId, cwd, description, snap: null, snapError: null, checks: parseChecks(brief), texts: [brief],
    briefSent: false, session: null, status: 'running', mirrorBriefId: null, userRows: 0, lastReport: null, unparsed: { count: 0, first: '' },
  }
}

/** The handoff behind an agent: this load's, the saved one after a reload, or a new one with its snapshot. */
async function handoffFor($: any, agentId: string, description: string, cwd: string, brief: string): Promise<Live> {
  const known = handoffs.get(agentId)
  if (known) return known
  const saved = await load($, agentId)
  const h: Live = {
    ...(saved ?? newSaved(agentId, description, cwd, brief)),
    token: null, split: new JsonlSplitter(), pendingRead: null, queue: [], following: false, pid: null, run: 0, reportedRun: -1, said: false, held: '', gap: false, question: null, settled: null, inbox: [], axonDone: false, answer: null, stats: null, diff: null, checkRuns: [], responses: new Map(), notes: [],
    labelsRefused: 0, reporting: false, runStart: Date.now(),
    unparsed: saved?.unparsed ?? { count: 0, first: '' }, // records from before 0.2.8 have none
  }
  handoffs.set(agentId, h)
  if (!saved) {
    await $.fs.write(`${taskDir(h.task)}/brief.md`, brief + '\n')
    try { h.snap = await snapshot.take(gitIo($, cwd), h.task) } catch (err) { h.snapError = `no snapshot: ${String(err).slice(0, 200)}` }
  }
  return h
}

/**
 * The person's typed lines in an agent's conversation: user rows with text, not the engine's reminders. What main sends
 * while the agent runs is not among them: that comes by `session.receive`, or as the text the next turn starts with.
 */
async function typedRows($: any, agentId: string): Promise<string[]> {
  const rows = (await $.session.messages({ agentId })) as unknown
  if (!Array.isArray(rows)) throw new Error(`baton could not read the agent's messages: ${JSON.stringify(rows).slice(0, 160)}`)
  return (rows as Rec[]).filter((r) => r.role === 'user').map((r) => String(r.text ?? '').trim()).filter((t) => t && !t.startsWith('<system-reminder'))
}

/** One turn of a baton agent: start, continue or answer axon, follow it to an outcome, and return the report. */
async function* turn($: any, agentId: string, description: string, cwd: string, begin: string, signal: AbortSignal): AsyncGenerator<any, Row | string> {
  const users = await typedRows($, agentId)
  const message = wrappedMessage(begin)
  const lastUser = message ?? users.at(-1) ?? ''
  const h = await handoffFor($, agentId, description, cwd, lastUser)
  // The engine starts a turn of its own (a nudge to report) with no new user line: report again, don't rerun axon.
  if (h.lastReport !== null && message === null && users.length <= h.userRows) {
    if (slot?.agentId === agentId) slot = null
    return repeatedReport(h.lastReport, begin)
  }
  h.userRows = users.length
  h.lastReport = null
  h.runStart = Date.now()
  h.run += 1
  h.said = false
  h.gap = false
  h.held = ''
  h.notes = []
  h.labelsRefused = 0
  h.unparsed = { count: 0, first: '' }
  h.settled = null
  h.axonDone = false
  h.answer = null
  h.stats = null
  h.diff = null
  h.checkRuns = []
  h.status = 'running'
  await save($, h)
  if (signal.aborted) return finish($, h, signal, { status: 'stopped' })
  if (h.snap && !h.briefSent) await snapshot.dropOld(gitIo($, h.cwd)).catch((err: unknown) => { h.notes.push(`old snapshots not deleted: ${String(err).slice(0, 200)}`) })
  if (!h.briefSent) await dropOldRecords($).catch((err: unknown) => { h.notes.push(`old records not deleted: ${String(err).slice(0, 200)}`) })

  if (h.question && h.token) {
    const reply = followUpText(lastUser)
    h.texts.push(lastUser, reply)
    await send($, h, answerFor(h.question.req, reply))
    h.question = null
    await notice($, agentId, `got its answer: ${reply.slice(0, 120)}`)
  } else {
    const followUp = h.briefSent ? followUpText(lastUser) : null
    if (followUp !== null) h.texts.push(lastUser, followUp)
    // A follow-up with no axon session to resume (lost before axon named it) starts over with the brief in front.
    const text = followUp === null ? labelBrief(lastUser, person) : h.session ? followUp : `${labelBrief(h.texts[0] ?? '', person)}\n\nFollow-up: ${followUp}`
    if (!h.token) await openAxon($, h)
    const stateId = await rpc($, h, { type: 'get_state' })
    const promptId = await rpc($, h, { type: 'prompt', message: text })
    h.briefSent = true
    await notice($, agentId, followUp === null ? `started in ${h.cwd}` : `follow-up: ${followUp.slice(0, 120)}`)
    const started = (yield* follow($, h, signal, () => h.responses.has(stateId) && h.responses.has(promptId))) as Outcome | null
    if (started) return finish($, h, signal, started)
    h.session = h.responses.get(stateId)?.data?.sessionFile ?? h.session
    await save($, h)
    const accepted = h.responses.get(promptId) ?? {}
    if (!accepted.success) return finish($, h, signal, { status: 'interrupted', why: `axon refused the prompt: ${String(accepted.error ?? 'no reason given').slice(0, 200)}` })
    if (accepted.data?.disposition === 'handled') {
      h.notes.push('axon handled the prompt as a command; no run started')
      return finishDone($, h, signal)
    }
  }

  return yield* drive($, h, signal)
}

/** Follows the run itself: a Row at each axon tool call, then the finished report. */
async function* drive($: any, h: Live, signal: AbortSignal): AsyncGenerator<any, Row | string> {
  const out = yield* follow($, h, signal, () => h.settled !== null, true)
  if (out && 'row' in out) { h.following = true; return out }
  h.following = false
  if (out) return finish($, h, signal, out)
  // `follow` set it; TypeScript still narrows it to the null set at the top of this turn.
  if ((h.settled as Live['settled'])?.aborted) return finish($, h, signal, { status: 'interrupted', why: 'axon aborted the run' })
  // A message to the agent while it ran is folded into its next step by the engine, so no turn of its own follows:
  // it goes to axon now as a follow-up, and this report waits for that run.
  const users = await typedRows($, h.agentId)
  if ((users.length > h.userRows || h.inbox.length) && h.token) {
    const typed = [...users.slice(h.userRows).map(followUpText), ...h.inbox.splice(0)].join('\n\n')
    h.userRows = users.length
    h.texts.push(typed)
    h.settled = null
    const id = await rpc($, h, { type: 'prompt', message: typed })
    const sent = (yield* follow($, h, signal, () => h.responses.has(id))) as Outcome | null
    if (sent) return finish($, h, signal, sent)
    const accepted = h.responses.get(id) ?? {}
    if (!accepted.success) return finish($, h, signal, { status: 'interrupted', why: `axon refused the follow-up: ${String(accepted.error ?? 'no reason given').slice(0, 200)}` })
    if (accepted.data?.disposition !== 'handled') return yield* drive($, h, signal)
    h.notes.push('axon handled the follow-up as a command; no run started')
  }
  const answerId = await rpc($, h, { type: 'get_last_assistant_text' })
  const statsId = await rpc($, h, { type: 'get_session_stats' })
  const got = (yield* follow($, h, signal, () => h.responses.has(answerId) && h.responses.has(statsId))) as Outcome | null
  if (got) return finish($, h, signal, got)
  h.answer = h.responses.get(answerId)?.data?.text ?? null
  h.stats = h.responses.get(statsId)?.data ?? null
  return finishDone($, h, signal)
}

/** axon is done: the diff is taken, then the brief's checks run, so what a check writes stays out of the diff. */
async function finishDone($: any, h: Live, signal: AbortSignal): Promise<string> {
  h.axonDone = true
  closeAxon($, h)
  await diffInStep($, h, signal)
  await runChecks($, h, signal)
  return finish($, h, signal, { status: signal.aborted ? 'stopped' : 'done' })
}

/** A turn that threw: reported as interrupted, or as stopped after a stop, never left looking like it runs. */
async function failed($: any, agentId: string, signal: AbortSignal, err: unknown): Promise<string> {
  const why = `baton failed: ${String(err).slice(0, 300)}`
  const h = handoffs.get(agentId)
  if (h) return finish($, h, signal, signal.aborted ? { status: 'stopped' } : { status: 'interrupted', why }).catch(() => fallbackReport(agentId, why))
  if (slot?.agentId === agentId) slot = null
  return fallbackReport(agentId, why)
}

function fallbackReport(task: string, why: string): string {
  return renderReport({
    person, task, status: 'interrupted', why, answer: null, diff: { unavailable: 'baton failed before a diff' }, checks: [], durationMs: 0,
    model: axonModel, counters: {}, notes: [], session: null,
  })
}

const AGENT_DESCRIPTION = [
  "Call it directly from the main session: it is itself the subagent, axon, a local agent on this machine's local model, at no Claude usage.",
  'Prompt: a handoff brief (Goal; Key files; Decisions so far; What to return; a "Checks:" list of shell commands, one per line, run as your Bash calls after axon finishes).',
  "Result, as data: axon's answer, the diff since a start snapshot, the checks' output, a task id for revert. axon doesn't commit or go live.",
  "Don't edit the project while it runs: the diff covers the whole working tree. Run it in the background.",
].join(' ')

export const register: Register = (on, options) => {
  const opt = (k: string) => (typeof (options as Rec)[k] === 'string' ? String((options as Rec)[k]).trim() : '')
  on('session.start', async ($, e, next) => {
    const out = await next(e)
    void reportWorker($)
    home = homeFrom({ HOME: (await $.env.get('HOME')) ?? undefined, USERPROFILE: (await $.env.get('USERPROFILE')) ?? undefined })
    platform = String((await $.session.info()).platform ?? '')
    if (platform === 'windows') {
      const local = (await $.env.get('LOCALAPPDATA')) ?? ''
      const machine = 'C:\\Program Files\\Git\\bin\\bash.exe'
      gitBash = (await $.fs.exists(machine).catch(() => false)) || !local ? machine : `${local}\\Programs\\Git\\bin\\bash.exe`
    }
    axonPath = axonCommand({
      env: { BATON_AXON: (await $.env.get('BATON_AXON')) ?? undefined },
      options: { axonPath: opt('axonPath') }, home, platform,
    })
    axonModel = opt('model') || 'cortex/local/main'
    person = opt('person') || 'r1ckrck'
    await $.agent.register({
      name: 'axon', description: AGENT_DESCRIPTION, prompt: 'Unused: baton answers this agent without a model.',
      tools: [ROW_TOOL], background: true, omitClaudeMd: true, model: axonModel,
    })
    await $.tool.register({
      name: 'axon',
      description: 'One thing axon did in a baton handoff, shown as a row of the local agent. Only baton calls it; it does nothing.',
      inputSchema: { type: 'object', properties: { text: { type: 'string', description: 'What axon did.' } }, required: ['text'] },
    })
    await $.tool.register({
      name: 'revert',
      description: 'Puts the working tree back as it was when a baton handoff started: files axon changed or deleted are restored, files it added are removed. Refuses while it runs, or if HEAD moved during the handoff.',
      inputSchema: { type: 'object', properties: { task: { type: 'string', description: 'The task id from the baton result.' } }, required: ['task'] },
    })
    return out
  })

  // One handoff at a time. The slot is taken before `next`, so two spawns in one message can't both pass.
  on('agent.spawn', async ($, e, next) => {
    if (e.subagentType !== AGENT_TYPE) return next(e)
    const target = e.resume?.agentId ?? null
    // A record counts as running only while its agent does; one whose agent ended unseen is stopped and said once.
    const agents = await $.agent.list()
    for (const h of handoffs.values()) {
      if (h.status !== 'running') continue
      const agent = agents.find((a) => a.id === h.agentId)
      if (agent && ['pending', 'running', 'waiting'].includes(agent.status)) continue
      stopHandoff(h, 'its agent ended without a report from baton')
      await $.session.append({ message: { type: 'system', content: [{ type: 'text', text: `baton: "${h.description}" had ended unseen; axon is stopped and its record marked stopped (diff and revert: task ${h.task}).` }] } }).catch(() => {})
    }
    const running = [...handoffs.values()].find((h) => h.status === 'running')
    const refusal = spawnRefusal({ parentAgentId: e.parentAgentId, resumeOf: target, slot: slot ? slot.agentId : undefined, running })
    if (refusal) return { deny: refusal } as any
    slot = { agentId: target }
    const r: Rec = await next(e.resume ? e : { ...e, description: rowLabel(e.description) }).catch((err: unknown) => { slot = null; throw err })
    if (r.deny || !r.agentId) { slot = null; return r as any }
    // The agent's first turn may already have ended (and freed the slot) before next returns.
    if (slot) slot.agentId = r.agentId
    if (e.cwd) spawnCwd.set(r.agentId, e.cwd)
    // A handoff left waiting on a question is dropped once another one starts.
    for (const h of handoffs.values()) {
      if (h.status !== 'question' || h.agentId === r.agentId) continue
      h.question = null
      closeAxon($, h)
      h.status = 'interrupted'
      await save($, h).catch(() => {})
    }
    return r as any
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId) begins.set(e.agentId, { turnId: e.turnId, text: e.text })
    return next(e)
  })

  // main's message to a running agent, as the engine folds it into the agent's next step: axon gets it when it settles.
  on('session.receive', async ($, e, next) => {
    const h = e.agentId ? handoffs.get(e.agentId) : undefined
    if (h?.status === 'running') h.inbox.push(e.text)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (!e.agentId) return yield* next(e)
    const info = (await $.agent.list()).find((a) => a.id === e.agentId)
    if (info?.type !== AGENT_TYPE) return yield* next(e)
    let text: string
    try {
      const live = handoffs.get(e.agentId)
      if (!live && e.index > 0) throw new Error('baton reloaded while the run was in progress, so axon is gone')
      // A step after one that ended at an axon tool call carries on with the same run; index 0 starts a new one.
      const step = live?.following && e.index > 0
        ? yield* drive($, live, next.signal)
        : yield* turn($, e.agentId, info.description, spawnCwd.get(e.agentId) || (await $.process.hookEnv()).CLAUDE_PROJECT_DIR || ((await $.env.get('PWD')) ?? ''), begins.get(e.agentId)?.turnId === e.turnId ? begins.get(e.agentId)!.text : '', next.signal)
      if (typeof step !== 'string') {
        const input = { text: step.row }
        yield { kind: 'tool', index: 1, id: `toolu_baton_${e.turnId}_${e.index}`, name: ROW_TOOL }
        yield { kind: 'input', index: 1, json: JSON.stringify(input) }
        yield { kind: 'stop', stopReason: 'tool_use', usage: null }
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [{ name: ROW_TOOL, input }] } as any
      }
      text = step
    } catch (err) {
      text = await failed($, e.agentId, next.signal, err)
    }
    // Where Claude Code gives background agents a hand-back tool (a server-side switch), the report must go through
    // it; elsewhere the agent has none and its final text is the report.
    await $.agent.call({ tool: HANDBACK_TOOL, input: { message: text }, agentId: e.agentId }).catch(() => null)
    yield { kind: 'text', index: 1, text }
    return { turnId: e.turnId, index: e.index, answer: text, toolUses: [] } as any
  })

  on('tool.call', { tool: /^mcp__baton__axon$/ }, async () => ({ result: 'ok' }))

  on('tool.call', { tool: 'mcp__baton__revert' }, async ($, e: any) => {
    const task = String(e.task ?? '')
    const saved = await load($, task)
    if (!saved) return { result: `baton: no handoff "${task}" in ${recordsDir()}.` }
    if (!saved.snap) return { result: `baton: handoff "${task}" has no snapshot (${saved.snapError ?? 'none taken'}).` }
    // Only this load knows what runs; a saved "running" after a crash or restart is no live axon.
    const live = handoffs.get(saved.agentId)
    if (live?.token) return { result: `baton: handoff "${task}" still has axon ${live.status === 'question' ? 'waiting on a question' : 'running'}; stop it first.` }
    if (live?.status === 'running' || live?.reporting) return { result: `baton: handoff "${task}" has not ended: its diff, checks or report are still being made. Revert once its report is there${live.reporting ? '' : ', or stop it first'}.` }
    try {
      if (await snapshot.isDropped(gitIo($, saved.cwd), saved.snap)) return { result: `baton: "${task}" can't be reverted: its ${SNAPSHOT_GONE}.` }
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

  // A run that ends while its handoff still runs was stopped outside a step (during baton's row tool, say): axon too.
  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    const h = e.agentId ? handoffs.get(e.agentId) : undefined
    if (h?.status === 'running') stopHandoff(h, e.isAborted ? undefined : 'its run ended before axon finished')
    return r
  })

  // Session end: axon goes with the session; the record says interrupted, since no one is left to tell.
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
