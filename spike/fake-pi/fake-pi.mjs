#!/usr/bin/env node
// SPIKE, not the product. A stand-in for `pi --mode rpc`: prints rpc-like JSON events on a timer,
// reads JSON commands on stdin (steer, abort), and logs its own life to $SPIKE_LOG/fake-pi.log.
// Usage: fake-pi.mjs <minutes> [everySeconds]
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'

const minutes = Number(process.argv[2] ?? 1)
const every = Number(process.argv[3] ?? 20)
const logFile = join(process.env.SPIKE_LOG ?? '.', 'fake-pi.log')
const life = (what) => appendFileSync(logFile, `${new Date().toISOString()} pid=${process.pid} ${what}\n`)
const emit = (e) => process.stdout.write(JSON.stringify(e) + '\n')

life(`start minutes=${minutes} every=${every}`)
const started = Date.now()
const end = started + minutes * 60_000
let n = 0
let steers = []

const timer = setInterval(() => {
  n += 1
  if (Date.now() >= end) {
    clearInterval(timer)
    emit({ type: 'agent_end', text: `fake pi done after ${minutes} min, ${n} events, steers seen: ${JSON.stringify(steers)}` })
    life(`end events=${n}`)
    process.exit(0)
  }
  emit({ type: 'tool_execution_start', toolName: 'bash', args: { command: `step ${n}` }, elapsedS: Math.round((Date.now() - started) / 1000) })
}, every * 1000)

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    let cmd
    try { cmd = JSON.parse(line) } catch { continue }
    life(`stdin ${line.slice(0, 200)}`)
    if (cmd.type === 'abort') {
      emit({ type: 'agent_end', text: 'aborted' })
      life('abort')
      process.exit(0)
    }
    if (cmd.type === 'steer') {
      steers.push(cmd.message)
      emit({ type: 'steer_received', message: cmd.message })
    }
  }
})
process.stdin.on('end', () => { life('stdin closed'); process.exit(0) })
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { life(`signal ${sig}`); process.exit(0) })
