// Test-only mod: plays main's model in an end-to-end session, so the session makes no model call. A typed line
//   handoff: <brief>            calls Agent with subagent_type baton:axon ("\n" in the brief is a newline)
//   reply: <agentId> <text>     calls SendMessage to that agent
//   revert: <task>              calls baton's revert tool
//   twice: <brief>              calls Agent twice in one message, as a model may
//   stop: <task>                calls TaskStop on it
//   wrap: <brief>               starts a general-purpose agent that tries to start baton:axon itself (this mod plays it too)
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
    return { name: 'Agent', input: { subagent_type: 'baton:axon', description: `e2e ${title}`, prompt: brief, run_in_background: true } }
  }
  m = /^wrap: ([\s\S]+)$/.exec(text)
  if (m) return { name: 'Agent', input: { subagent_type: 'general-purpose', description: 'e2e wrapper', prompt: `E2E-WRAP: ${m[1]}`, run_in_background: true } }
  m = /^reply: (\S+) ([\s\S]+)$/.exec(text)
  if (m) return { name: 'SendMessage', input: { to: m[1], message: m[2], summary: 'e2e reply' } }
  m = /^stop: (\S+)$/.exec(text)
  if (m) return { name: 'TaskStop', input: { task_id: m[1] } }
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

  // While $E2E_LOG/slow-rows exists, baton's row tool takes 4 s, as auto mode's check makes it take in a real session:
  // a stop then lands between two of the agent's steps.
  on('tool.call', { tool: /^mcp__baton__axon$/ }, async ($, e, next) => {
    if (logFile && (await $.fs.exists(logFile.replace(/main\.jsonl$/, 'slow-rows')))) await new Promise<void>((resolve) => { $.clock.after(4_000, () => resolve()) })
    return next(e)
  })

  // While $E2E_LOG/slow-save exists, saving a handoff's result.md takes 4 s, so a stop can land in it (the engine lets a
  // stopped hook run for 5 s more); `saving` says it began.
  on('fs.write', async ($, e: any, next) => {
    if (!logFile || !String(e.path).endsWith('/result.md') || !(await $.fs.exists(logFile.replace(/main\.jsonl$/, 'slow-save')))) return next(e)
    await $.fs.write(logFile.replace(/main\.jsonl$/, 'saving'), '')
    await new Promise<void>((resolve) => { $.clock.after(4_000, () => resolve()) })
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId) {
      // The wrapper agent of `wrap:`: its first step calls Agent with baton:axon, its next one reports what came back.
      const rows = (await $.session.messages({ agentId: e.agentId })) as any[]
      const first = String(rows.find((r) => r.role === 'user')?.text ?? '')
      if (!first.startsWith('E2E-WRAP: ')) return yield* next(e)
      if (e.index === 0) {
        const input = { subagent_type: 'baton:axon', description: 'e2e wrapped', prompt: first.slice(10), run_in_background: true }
        yield { kind: 'tool', index: 0, id: `toolu_e2e_wrap_${Date.now()}`, name: 'Agent' }
        yield { kind: 'input', index: 0, json: JSON.stringify(input) }
        yield { kind: 'stop', stopReason: 'tool_use', usage: null }
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [{ name: 'Agent', input }] } as any
      }
      const got = JSON.stringify(rows.at(-1)?.toolResults ?? rows.at(-1)?.text ?? '')
      const text = `wrapper got: ${got}`
      await $.agent.call({ tool: 'SubagentHandback', input: { message: text }, agentId: e.agentId }).catch(() => null)
      yield { kind: 'text', index: 0, text }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses: [] } as any
    }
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
    const forAgent = body.includes('cc_is_subagent=true')
    await log($, 'model.request', { label: body.includes('progress label'), forAgent, head })
    return { deny: 'e2e: no model calls' } as any
  })
}
