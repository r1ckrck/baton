// SPIKE, not the product (see spike/README.md). Registers the agent type `baton-spike:pi`, whose model
// step this module answers by running a fake Pi; no Claude request is sent for it. The main
// conversation's steps are answered too, so the trial session makes no model call at all, and every
// engine request to the Messages API is logged and refused, as proof.
import type { Register } from 'claude-code'

const TYPE = 'baton-spike:pi'
const lines: string[] = []
const LOADED = Date.now() // one log file per load, so a reload keeps the earlier one (reload test: this comment edited mid-run)
let logDir = ''
let running: string | null = null
let child: any = null

async function log($: any, what: string, data: unknown = {}) {
  lines.push(JSON.stringify({ t: new Date().toISOString(), what, ...(data as object) }))
  if (logDir) await $.fs.write(`${logDir}/mod-${LOADED}.jsonl`, lines.join('\n') + '\n').catch(() => {})
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    logDir = (await $.env.get('SPIKE_LOG')) ?? ''
    const out = await next(e)
    await $.agent.register({
      name: 'pi',
      description: 'SPIKE: a fake local agent',
      prompt: 'Unused: this agent never calls a model.',
      tools: [],
      background: true,
    })
    await $.command.register({ name: 'spike-start', description: 'Start the fake Pi agent: /spike-start <minutes> [everySeconds]' })
    await log($, 'session.start')
    return out
  })

  on('command.run', { command: 'spike-start' }, async ($, e) => {
    const args = String((e as any).args ?? '').trim()
    const r = await $.agent.spawn({ subagentType: TYPE, prompt: args || '1', description: `fake pi ${args || '1'}` })
    await log($, 'spawn', { args, r })
    return { text: `spike: spawn answered ${JSON.stringify(r)}` }
  })

  // One handoff at a time.
  on('agent.spawn', async ($, e, next) => {
    if (e.subagentType === TYPE && running) return { deny: `spike: ${running} is still running` } as any
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const step = { agentId: e.agentId, index: e.index, messageCount: e.messageCount, model: e.model }
    if (!e.agentId) {
      // Main conversation: answer without a model, quoting what main last received.
      const msgs: any[] = await ($ as any).session.messages().catch(() => [])
      const last = JSON.stringify(msgs.at(-1) ?? null).slice(0, 1500)
      await log($, 'main.step', { ...step, last })
      // `go <minutes> [every]` typed in main: answer as a model would, with an Agent tool call, so the agent
      // is the main loop's own, the path baton would use.
      const go = /^go (\d+)(?: (\d+))?$/.exec(String(msgs.at(-1)?.text ?? '').trim())
      if (go && e.index === 0) {
        const desc = `fake pi ${go[1]} ${go[2] ?? '20'}`
        const input = { subagent_type: TYPE, description: desc, prompt: `${go[1]} ${go[2] ?? '20'}`, run_in_background: true }
        yield { kind: 'tool', index: 0, id: `toolu_spike_${Date.now()}`, name: 'Agent' }
        yield { kind: 'input', index: 0, json: JSON.stringify(input) }
        yield { kind: 'stop', stopReason: 'tool_use', usage: null }
        await log($, 'main.agentCall', { input })
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [{ name: 'Agent', input }] } as any
      }
      const text = `[spike main, no model] last row: ${last.slice(0, 400)}`
      yield { kind: 'text', index: 0, text }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses: [] } as any
    }
    const me = (await $.agent.list()).find((a) => a.id === e.agentId)
    if (me?.type !== TYPE) return yield* next(e)

    await log($, 'agent.step', { ...step, type: me.type })
    const msgs: any[] = await ($ as any).session.messages({ agentId: e.agentId }).catch(() => [])
    await log($, 'agent.messages', { count: msgs.length, rows: JSON.stringify(msgs).slice(0, 3000) })
    if (e.index > 0 || running) {
      // A later step (e.g. a line typed into the view after the run): forward it as a steer if Pi lives.
      const text = `[spike agent] later step ${e.index}; child ${child ? 'alive' : 'gone'}`
      yield { kind: 'text', index: 0, text }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses: [] } as any
    }

    const [minutes = '1', every = '20'] = (me.description.replace('fake pi', '').trim() || '1').split(/\s+/)
    running = e.agentId
    const fake = `${$.plugin.root}/../fake-pi/fake-pi.mjs`
    const opened = await $.process.open({ argv: ['node', fake, minutes, every], env: { SPIKE_LOG: logDir } })
    child = opened.token
    await log($, 'child.open', { pid: opened.pid, minutes, every })
    const onAbort = () => {
      void log($, 'abort.signal')
      if (child) void $.process.close({ token: child }).catch(() => {})
    }
    next.signal.addEventListener('abort', onAbort, { once: true })

    let buf = ''
    let final = 'fake pi gave no answer'
    let thinkingOpen = false
    try {
      for (;;) {
        const piece: any = await $.process.read({ token: child })
        if ('exit' in piece) { await log($, 'child.exit', { exit: piece.exit }); break }
        if (piece.stream !== 'stdout') continue
        buf += piece.text
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i)
          buf = buf.slice(i + 1)
          let ev: any
          try { ev = JSON.parse(line) } catch { continue }
          if (ev.type === 'agent_end') { final = ev.text; continue }
          const note = ev.type === 'tool_execution_start' ? `bash: ${ev.args.command} (${ev.elapsedS}s)` : `${ev.type}: ${ev.message ?? ''}`
          // Two ways to show progress, to compare: a notice row in the agent's transcript, and streamed thinking.
          await ($ as any).session.append({ message: { type: 'system', content: [{ type: 'text', text: `pi ${note}` }] }, agentId: e.agentId })
            .catch((err: any) => log($, 'append.fail', { err: String(err) }))
          thinkingOpen = true
          yield { kind: 'thinking', index: 0, text: `${note}\n` }
        }
      }
    } catch (err) {
      await log($, 'read.fail', { err: String(err) })
    } finally {
      next.signal.removeEventListener('abort', onAbort)
      child = null
      running = null
    }
    const idx = thinkingOpen ? 1 : 0
    yield { kind: 'text', index: idx, text: final }
    await log($, 'agent.answer', { final })
    return { turnId: e.turnId, index: e.index, answer: final, toolUses: [] } as any
  })

  // Observation only.
  on('prompt.submit', async ($, e, next) => {
    await log($, 'prompt.submit', { text: e.text.slice(0, 300), origin: e.origin, wait: e.wait })
    // A line typed while the agent runs: pass it to the fake Pi, to see if it ever arrives.
    if (child && !e.isMeta) await $.process.send({ token: child, text: JSON.stringify({ type: 'steer', message: e.text }) + '\n' }).catch(() => {})
    return next(e)
  })
  on('session.append', async ($, e: any, next) => {
    const r = await next(e)
    if (e.agentId) await log($, 'agent.append', { agentId: e.agentId, row: JSON.stringify(e.message ?? e).slice(0, 600) })
    return r
  })
  on('turn.complete', async ($, e: any, next) => {
    const r = await next(e)
    await log($, 'turn.complete', { agentId: e.agentId, reason: e.reason, text: String(r?.text ?? '').slice(0, 300) })
    return r
  })
  on('agent.report', async ($, e: any, next) => {
    const r: any = await next(e)
    await log($, 'agent.report', { text: String(r?.text ?? '').slice(0, 300), review: r?.review })
    return r
  })
  on('http.fetch', async ($, e: any, next) => {
    if (next.origin.plugin === 'engine') {
      const u = new URL(e.url)
      const isModel = u.pathname.includes('/v1/messages')
      let what: unknown = null
      try {
        const b = JSON.parse(String(e.init?.body ?? e.body ?? ''))
        const sys = typeof b.system === 'string' ? b.system : JSON.stringify(b.system ?? '')
        what = { model: b.model, max_tokens: b.max_tokens, system: sys.slice(0, 400), lastMsg: JSON.stringify(b.messages?.at(-1) ?? '').slice(0, 600) }
      } catch { what = { keys: Object.keys(e) } }
      await log($, 'engine.fetch', { host: u.host, path: u.pathname, refused: isModel, req: what })
      if (isModel) return { deny: 'spike: no model calls' } as any
    }
    return next(e)
  })
}
