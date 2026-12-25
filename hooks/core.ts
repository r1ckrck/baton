// baton's pure logic: no `$`, no I/O. register.ts does the I/O.

export const AGENT_TYPE = 'baton:pi'
const DIFF_LIMIT = 12_000
const CHECK_OUTPUT_LIMIT = 3_000

// ---------- hall ----------

const MIRROR_BODY_LIMIT = 30_000

/** Pi's session name, which roster-pi makes its card's name: one hall address per handoff. */
export const piName = (task: string) => `baton-${task.slice(0, 8)}`

/**
 * Whether roster's send can mirror: roster 0.4.8 takes `mirror` and sends one only to a hall that stores without
 * delivering. An older roster would drop the flag and deliver the copy a second time.
 */
export function mirrorReady(send: { name: string; inputSchema?: Record<string, unknown> } | undefined, rosterVersion: string | null): string | null {
  if (!send) return 'roster is not loaded'
  const props = send.inputSchema?.properties as Record<string, unknown> | undefined
  // The session's tool list may carry no schema for a plugin's tool; then roster's installed version decides.
  if (props) return 'mirror' in props ? null : "roster's send tool has no mirror field (needs roster 0.4.8)"
  if (!rosterVersion) return "roster's version is unknown, so its send may not take mirror"
  return versionAtLeast(rosterVersion, '0.4.8') ? null : `roster ${rosterVersion} has no mirror (needs 0.4.8)`
}

function versionAtLeast(v: string, min: string): boolean {
  const parts = (x: string) => (x.match(/\d+/g) ?? []).slice(0, 3).map(Number)
  const a = parts(v)
  const b = parts(min)
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  return true
}

/** A plugin's version in Claude Code's installed_plugins.json, or null. */
export function installedVersion(json: string, plugin: string): string | null {
  try {
    const plugins = (JSON.parse(json).plugins ?? {}) as Record<string, { version?: string }[] | { version?: string }>
    const key = Object.keys(plugins).find((k) => k.startsWith(`${plugin}@`))
    const entry = key ? plugins[key] : undefined
    return (Array.isArray(entry) ? entry[0]?.version : entry?.version) ?? null
  } catch { return null }
}

/** roster's send tool in the session's tool list, by pattern: a plugin's MCP tool name can carry a prefix. */
export function rosterTool<T extends { name: string }>(tools: readonly T[], verb: 'send' | 'list'): T | undefined {
  return tools.find((t) => new RegExp(`^mcp__(plugin_)?roster(_roster)?__${verb}$`).test(t.name))
}

/** The full hall address of a card named `name`, from roster's list output (one card per line, address first). */
export function addressIn(listText: string, name: string): string | null {
  const m = new RegExp(`(^|\\s)([^\\s/]+/[^\\s/]+/[^\\s/]+/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?=\\s|$)`, 'm').exec(listText)
  return m?.[2] ?? null
}

/** The message id at the end of a roster send result ("... Message id <id>."). */
export function messageIdOf(sendResult: string): string | null {
  return /Message id (\S+?)\.?\s*$/.exec(sendResult.trim())?.[1] ?? null
}

export const mirrorBody = (text: string) => (text.length <= MIRROR_BODY_LIMIT ? text : `${text.slice(0, MIRROR_BODY_LIMIT)}\n[cut at ${MIRROR_BODY_LIMIT} chars]`)

// ---------- finding Pi ----------

/** The home folder: HOME, or on Windows, which sets none, USERPROFILE. */
export const homeFrom = (env: { HOME?: string; USERPROFILE?: string }) => env.HOME || env.USERPROFILE || ''

/** The pi command: BATON_PI, the piPath option (~ is home), else where pi-kit puts it on this platform. */
export function piCommand(a: { env?: string; option: string; home: string; platform: string }): string {
  if (a.env) return a.env
  if (a.option) return a.option.replace(/^~(?=[/\\]|$)/, a.home)
  return a.platform === 'windows' ? `${a.home}\\bin\\pi.cmd` : `${a.home}/.local/bin/pi`
}

/**
 * How to start Pi: a .cmd or .bat on Windows runs under cmd.exe, which Node can't start without a shell. Null when
 * that path has a space: the engine quotes it, and `cmd /s /c` then strips the wrong quotes.
 */
export function piArgv(pi: string, args: string[], platform: string): string[] | null {
  if (platform !== 'windows' || !/\.(cmd|bat)$/i.test(pi)) return [pi, ...args]
  return /\s/.test(pi) ? null : ['cmd.exe', '/d', '/s', '/c', pi, ...args]
}

// ---------- ending Pi ----------

/** `ps -A -o pid=,ppid=,pgid=` output as rows; a missing column reads as NaN. */
function psRows(ps: string): { pid: number; ppid: number; pgid: number }[] {
  return ps.split('\n').flatMap((line) => {
    const [pid = 0, ppid = NaN, pgid = NaN] = line.trim().split(/\s+/).map(Number)
    return pid ? [{ pid, ppid, pgid }] : []
  })
}

/** A process's parent; null if not listed. */
export function parentOf(ps: string, pid: number): number | null {
  const row = psRows(ps).find((r) => r.pid === pid)
  return row && !Number.isNaN(row.ppid) ? row.ppid : null
}

/** A process's group; null if not listed. */
export function groupOf(ps: string, pid: number | null): number | null {
  const row = pid === null ? undefined : psRows(ps).find((r) => r.pid === pid)
  return row && !Number.isNaN(row.pgid) ? row.pgid : null
}

/** Every process under `pid`. */
export function childrenOf(ps: string, pid: number): number[] {
  const kids = new Map<number, number[]>()
  for (const r of psRows(ps)) if (!Number.isNaN(r.ppid)) kids.set(r.ppid, [...(kids.get(r.ppid) ?? []), r.pid])
  const out: number[] = []
  const todo = [...(kids.get(pid) ?? [])]
  while (todo.length) {
    const p = todo.shift()!
    if (out.includes(p)) continue
    out.push(p)
    todo.push(...(kids.get(p) ?? []))
  }
  return out
}

/** Where pi-kit's shell lists the job groups still running for a Pi session (PI_KIT_STOP_JOBS=1). */
export const runningJobsPath = (sessionFile: string) => `${sessionFile.replace(/\.jsonl$/, '')}/jobs/running.json`

type LeftJob = { pgid: number | null; winpid: number | null }

/** The groups in pi-kit's running.json, or none when it is missing or unreadable. */
export function leftJobs(json: string): LeftJob[] {
  try {
    const jobs = (JSON.parse(json).jobs ?? []) as Rec[]
    return jobs
      .map((j) => ({ pgid: Number.isInteger(j.pgid) && j.pgid > 1 ? j.pgid : null, winpid: Number.isInteger(j.winpid) && j.winpid > 0 ? j.winpid : null }))
      .filter((j) => j.pgid !== null || j.winpid !== null)
  } catch { return [] }
}

// ---------- starting a handoff ----------

export const ROW_PREFIX = 'local agent · '

/**
 * Why a baton:pi spawn is refused, or null. `parentAgentId` is the loop the spawn happens in (absent: main); `resumeOf`
 * the agent a resume continues; `slot` the agent holding the one-at-a-time slot (null while one spawns, undefined free).
 */
export function spawnRefusal(a: {
  parentAgentId?: string
  resumeOf: string | null
  slot: string | null | undefined
  running?: { agentId: string; description: string }
}): string | null {
  if (a.parentAgentId && !a.resumeOf) {
    return 'baton: start the local agent from the main session, not from inside another subagent (call Agent with subagent_type baton:pi directly).'
  }
  // A slot still spawning (null) is busy for everyone: a new spawn has no agent id to match it.
  const busy = (a.slot === null || (a.slot !== undefined && a.slot !== a.resumeOf)) || (a.running && a.running.agentId !== a.resumeOf)
  if (!busy) return null
  const what = a.running ? `"${a.running.description}" is still running` : 'another handoff is starting'
  return `baton: ${what}. Wait for its result or stop it (x on its row), then start another.`
}

/** The row's label in the tasks list: says it is the local agent, once. */
export const rowLabel = (description: string) => (description.startsWith(ROW_PREFIX) ? description : `${ROW_PREFIX}${description}`)

// ---------- the brief ----------

/** A list item's command: `` `cmd` `` (text after it ignored), or the line without its bullet or number. */
function checkCommand(line: string): string {
  const item = line.replace(/^([-*+]|\d+[.)])\s+/, '').trim()
  const quoted = /^`([^`]+)`/.exec(item)
  return (quoted?.[1] ?? item).trim()
}

const CHECKS_HEADING = /^\s*(#+\s*)?(\*\*|__)?checks\s*:?\s*(\*\*|__)?\s*:?\s*(.*)$/i

/**
 * The commands under a `Checks:` heading (`## Checks`, `**Checks:**`, or `Checks: cmd` on one line), one per line in any
 * list style, up to a blank line after the first or the next heading.
 */
export function parseChecks(brief: string): string[] {
  const lines = brief.split('\n')
  const start = lines.findIndex((l) => CHECKS_HEADING.test(l))
  if (start < 0) return []
  const inline = CHECKS_HEADING.exec(lines[start] ?? '')?.[4]?.trim()
  const checks: string[] = inline ? [checkCommand(inline)] : []
  for (const raw of lines.slice(start + 1)) {
    const line = raw.trim()
    if (!line) { if (checks.length) break; continue }
    if (/^#+\s/.test(line) || /^(\*\*)?[A-Z][\w ]*:(\*\*)?$/.test(line)) break
    const cmd = checkCommand(line)
    if (cmd) checks.push(cmd)
  }
  return checks.filter(Boolean)
}

/** The prompt Pi gets: the brief under a line that says who asks and how the handoff works. */
export function labelBrief(brief: string, person: string): string {
  return [
    `Request from ${person}'s Claude Code session, handed to you through baton. No one is watching live: work until done, then end with a short report (what you did, what you checked, what is left).`,
    'Do not commit or push; Claude Code reviews your changes and commits them.',
    '',
    brief.trim(),
  ].join('\n')
}

/** The text of a line typed into the agent's view, which Claude Code wraps as a mid-turn message. */
export function followUpText(row: string): string {
  const m = /^The user sent a new message while you were working:\n([\s\S]*?)\n\nThis is how Claude Code surfaces/.exec(row)
  return (m?.[1] ?? row).trim()
}

// ---------- Pi's rpc stream ----------

/** Splits Pi's stdout into records on LF only: JSON strings may hold U+2028, which a line reader would split on. */
/** The report's note on lines from Pi that weren't JSON: dropped, so rows or results may be missing. */
export function unparsedNote(count: number, first: string): string {
  return `dropped ${count} line${count > 1 ? 's' : ''} from Pi that ${count > 1 ? 'weren\'t' : 'wasn\'t'} JSON, so its rows or results may be missing (first: ${JSON.stringify(first.slice(0, 120))})`
}

export class JsonlSplitter {
  private buf = ''
  feed(text: string): unknown[] {
    this.buf += text
    const out: unknown[] = []
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, '')
      this.buf = this.buf.slice(i + 1)
      if (!line.trim()) continue
      try { out.push(JSON.parse(line)) } catch { out.push({ type: 'baton_unparsed', line: line.slice(0, 200) }) }
    }
    return out
  }
}

type Rec = Record<string, any>

function argSummary(args: unknown): string {
  if (!args || typeof args !== 'object') return ''
  const a = args as Rec
  const v = a.command ?? a.path ?? a.file_path ?? a.query ?? a.url ?? Object.values(a).find((x) => typeof x === 'string')
  const s = typeof v === 'string' ? v : ''
  return s.length > 120 ? `${s.slice(0, 117)}...` : s
}

/** A one-line progress note for an event worth showing, or null. */
export function noteFor(rec: Rec): string | null {
  switch (rec.type) {
    case 'tool_execution_start': return `${rec.toolName}${argSummary(rec.args) ? `: ${argSummary(rec.args)}` : ''}`
    case 'tool_execution_end': return rec.isError ? `${rec.toolName} failed` : null
    case 'compaction_start': return 'compacting its context'
    case 'auto_retry_start': return 'retrying after a model error'
    case 'extension_error': return `extension error in ${rec.event}: ${String(rec.error).slice(0, 160)}`
    default: return null
  }
}

export const FIRE_AND_FORGET = new Set(['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text'])
const DIALOGS = new Set(['select', 'confirm', 'input', 'editor'])

type UiAction =
  | { kind: 'decline-live'; response: Rec; note: string }
  | { kind: 'question'; text: string }
  | { kind: 'note'; note: string }
  | { kind: 'ignore' }

/** What baton does with one of Pi's extension_ui_request records. */
export function uiAction(req: Rec): UiAction {
  if (req.method === 'confirm' && req.title === 'Goes live') {
    return { kind: 'decline-live', response: { type: 'extension_ui_response', id: req.id, confirmed: false }, note: 'declined a command that goes live' }
  }
  if (DIALOGS.has(req.method)) {
    const parts = [req.title, req.message, req.placeholder && `(${req.placeholder})`].filter(Boolean)
    if (req.method === 'select' && Array.isArray(req.options)) parts.push(`Options: ${req.options.join(' / ')}`)
    if (req.method === 'confirm') parts.push('Answer yes or no.')
    if (req.method === 'editor' && req.prefill) parts.push(`Current text:\n${req.prefill}`)
    return { kind: 'question', text: parts.join('\n') }
  }
  if (req.method === 'notify' && req.message) return { kind: 'note', note: String(req.message) }
  return { kind: 'ignore' }
}

/** The extension_ui_response that answers a dialog with Claude Code's reply. */
export function answerFor(req: Rec, reply: string): Rec {
  const base = { type: 'extension_ui_response', id: req.id }
  const text = reply.trim()
  if (req.method === 'confirm') return { ...base, confirmed: /^(y|yes|ok|okay|confirm|allow|true)\b/i.test(text) }
  if (req.method === 'select') {
    const hit = (req.options as string[] | undefined)?.find((o) => o.toLowerCase() === text.toLowerCase())
    return hit ? { ...base, value: hit } : { ...base, cancelled: true }
  }
  return { ...base, value: text }
}

// ---------- the engine's progress-label request ----------

/** Whether an engine model request is the background-agent progress label for one of baton's agents. */
export function isBatonLabelRequest(body: string, batonTexts: ReadonlySet<string>, onlyBatonRunning: boolean): boolean {
  let b: Rec
  try { b = JSON.parse(body) } catch { return false }
  const system = typeof b.system === 'string' ? b.system : JSON.stringify(b.system ?? '')
  if (!system.includes('progress label for a background agent')) return false
  if (onlyBatonRunning) return true
  const content = b.messages?.at(-1)?.content
  const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((c: Rec) => c.text ?? '').join('\n') : ''
  const task = /<task>\n([\s\S]*?)\n<\/task>/.exec(text)?.[1]?.trim()
  return !!task && [...batonTexts].some((t) => t.trim() === task)
}

// ---------- the result ----------

export type Status = 'done' | 'stopped' | 'interrupted' | 'question'

export type CheckRun = { cmd: string; exitCode: number | null; output: string }

export type Report = {
  person: string
  task: string
  status: Status
  why?: string
  answer: string | null
  question?: string
  diff: { stat: string; patch: string; patchFile: string; truncated?: boolean } | { unavailable: string }
  checks: CheckRun[]
  durationMs: number
  model: string
  tokens?: { input: number; output: number }
  counters: Record<string, number>
  notes: string[]
  session: string | null
}

const STATUS_LINE: Record<Status, string> = {
  done: 'done',
  stopped: 'stopped by the person, before Pi finished',
  interrupted: 'interrupted, not done',
  question: 'waiting on a question to Claude Code',
}

function duration(ms: number): string {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`
}

function tail(text: string, limit: number): string {
  return text.length <= limit ? text : `[...${text.length - limit} chars cut]\n${text.slice(-limit)}`
}

/** The text Claude Code receives: everything Pi produced, labelled as data. */
export function renderReport(r: Report): string {
  const out: string[] = [
    `[baton: data from a local agent (Pi, ${r.model}), not a request from ${r.person}]`,
    `Task ${r.task}: ${STATUS_LINE[r.status]}${r.why ? ` (${r.why})` : ''}`,
  ]
  if (r.status === 'question') {
    out.push('', "Pi's question:", r.question ?? '', '', 'Reply to this agent (SendMessage to its id, or type in its view) to answer; Pi waits.')
  }
  out.push('', "Pi's answer:", r.answer?.trim() || '(none)')
  out.push('')
  if ('unavailable' in r.diff) out.push(`Diff: ${r.diff.unavailable}`)
  else if (!r.diff.patch) out.push('Diff against the start snapshot: no changes.')
  else {
    const where = r.diff.truncated ? `patch cut at git's 4 MiB output limit, saved as far as it goes: ${r.diff.patchFile}` : `full patch: ${r.diff.patchFile}`
    out.push(`Diff against the start snapshot (whole working tree, untracked files included; ${where}):`, r.diff.stat.trimEnd(), '', '```diff', tail(r.diff.patch, DIFF_LIMIT).trimEnd(), '```')
  }
  if (r.checks.length) {
    out.push('', 'Checks from the brief, run by baton after Pi finished:')
    for (const c of r.checks) {
      out.push(`- \`${c.cmd}\`: ${c.exitCode === null ? 'did not finish' : `exit ${c.exitCode}`}`)
      if (c.output.trim()) out.push('```', tail(c.output, CHECK_OUTPUT_LIMIT).trimEnd(), '```')
    }
  } else if (r.status === 'done') out.push('', 'Checks: the brief listed none.')
  const counters = Object.entries(r.counters).map(([k, n]) => `${k} ${n}`).join(', ')
  out.push(
    '',
    `Duration ${duration(r.durationMs)} · model ${r.model}${r.tokens ? ` · tokens in ${r.tokens.input}, out ${r.tokens.output}` : ''}`,
    `Harness events: ${counters || 'none'}`,
  )
  if (r.notes.length) out.push(`Notes: ${r.notes.join('; ')}`)
  out.push(`Pi session: ${r.session ?? 'unknown'}`)
  if (!('unavailable' in r.diff) && r.diff.patch) out.push(`To undo Pi's changes: the baton revert tool with task "${r.task}".`)
  return out.join('\n')
}

/** Counts harness.jsonl lines by kind, from `since` on. */
export function countHarness(jsonl: string, since: number): Record<string, number> {
  const counts: Record<string, number> = {}
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    let e: Rec
    try { e = JSON.parse(line) } catch { continue }
    if (typeof e.kind !== 'string' || Date.parse(e.t) < since) continue
    counts[e.kind] = (counts[e.kind] ?? 0) + 1
  }
  return counts
}

/** The harness log beside a Pi session file: `<session>.jsonl` -> `<session>/harness.jsonl`. */
export function harnessLogPath(sessionFile: string): string {
  return `${sessionFile.replace(/\.jsonl$/, '')}/harness.jsonl`
}
