// Test-only mod: plays main's model in an end-to-end session, so the session makes no model call. A typed line
//   handoff: <brief>            calls Agent with subagent_type baton:pi ("\n" in the brief is a newline)
//   reply: <agentId> <text>     calls SendMessage to that agent
//   revert: <task>              calls baton's revert tool
//   twice: <brief>              calls Agent twice in one message, as a model may
// starts the matching tool call; every other step answers "ok". Each row main receives is logged to $E2E_LOG/main.jsonl,
// and each engine model request is logged there too, then refused.
import type { Register } from 'claude-code'

const rows: string[] = []
let logFile = ''

async function log($: any, what: string, data: Record<string, unknown>) {
  rows.push(JSON.stringify({ t: new Date().toISOString(), what, ...data }))
  if (logFile) await $.fs.write(logFile, rows.join('\n') + '\n')
}

function callsFor(text: string): { name: string; input: Record<string, unknown> }[] {
  const twice = /^twice: ([\s\S]+)$/.exec(text)
  if (twice) return [1, 2].flatMap((n) => callsFor(`handoff: ${twice[1]} #${n}`))
  const one = callFor(text)
  return one ? [one] : []
}

function callFor(text: string): { name: string; input: Record<string, unknown> } | null {
  let m = /^handoff: ([\s\S]+)$/.exec(text)
  if (m) {
    const brief = (m[1] ?? '').replace(/\\n/g, '\n')
    const title = (brief.split('\n')[0] ?? '').slice(0, 30)
    return { name: 'Agent', input: { subagent_type: 'baton:pi', description: `e2e ${title}`, prompt: brief, run_in_background: true } }
  }
  m = /^reply: (\S+) ([\s\S]+)$/.exec(text)
  if (m) return { name: 'SendMessage', input: { to: m[1], message: m[2], summary: 'e2e reply' } }
  m = /^revert: (\S+)$/.exec(text)
  if (m) return { name: 'mcp__baton__revert', input: { task: m[1] } }
  return null
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const dir = await $.env.get('E2E_LOG')
    logFile = dir ? `${dir}/main.jsonl` : ''
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId) return yield* next(e)
    const msgs: any[] = await $.session.messages()
    const last = msgs.at(-1) ?? {}
    await log($, 'main.row', { index: e.index, text: String(last.text ?? ''), toolResults: last.toolResults ?? [] })
    const calls = e.index === 0 ? callsFor(String(last.text ?? '').trim()) : []
    if (calls.length) {
      for (const [i, call] of calls.entries()) {
        yield { kind: 'tool', index: i, id: `toolu_e2e_${Date.now()}_${i}`, name: call.name }
        yield { kind: 'input', index: i, json: JSON.stringify(call.input) }
      }
      yield { kind: 'stop', stopReason: 'tool_use', usage: null }
      return { turnId: e.turnId, index: e.index, answer: '', toolUses: calls } as any
    }
    yield { kind: 'text', index: 0, text: 'ok' }
    return { turnId: e.turnId, index: e.index, answer: 'ok', toolUses: [] } as any
  })

  on('http.fetch', async ($, e: any, next) => {
    if (next.origin.plugin !== 'engine' || !String(e.url).includes('/v1/messages')) return next(e)
    const body = String(e.init?.body ?? e.body ?? '')
    let head = body.slice(0, 200)
    try {
      const b = JSON.parse(body)
      const system = typeof b.system === 'string' ? b.system : JSON.stringify(b.system ?? '')
      head = `${b.model} system=${system.slice(0, 300)} last=${JSON.stringify(b.messages?.at(-1) ?? '').slice(0, 200)}`
    } catch {}
    await log($, 'model.request', { label: body.includes('progress label'), head })
    return { deny: 'e2e: no model calls' } as any
  })
}
