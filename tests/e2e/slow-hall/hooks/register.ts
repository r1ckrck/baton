// Stands in for roster in run.py: its list answers after 45 s with every fake axon's card, and what is sent goes to
// $E2E_LOG/hall.json instead of hall.
import type { Register } from 'claude-code'

const sent: { kind: string; body: string }[] = []

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const text = { type: 'string' }
    await $.tool.register({ name: 'send', description: 'Test only.', inputSchema: { type: 'object', properties: { to: text, body: text, kind: text, replyTo: text, mirror: { type: 'boolean' } }, required: ['body'] } })
    await $.tool.register({ name: 'list', description: 'Test only.', inputSchema: { type: 'object', properties: { online: { type: 'boolean' }, project: text } } })
    return next(e)
  })
  on('tool.call', { tool: /^mcp__roster__list$/ }, async ($) => {
    await $.process.run(['sleep', '45'], { timeoutMs: 60_000 })
    const log = await $.fs.read(`${await $.env.get('E2E_LOG')}/fake-axon.log`)
    return { result: [...log.matchAll(/--name (baton-\w+)/g)].map((m) => `sam/render-box/proj/${m[1]} · axon · offline`).join('\n') }
  })
  on('tool.call', { tool: /^mcp__roster__send$/ }, async ($, e: any) => {
    sent.push({ kind: e.kind, body: e.body })
    await $.fs.write(`${await $.env.get('E2E_LOG')}/hall.json`, JSON.stringify(sent))
    return { result: `Recorded. Message id m-${sent.length}.` }
  })
}
