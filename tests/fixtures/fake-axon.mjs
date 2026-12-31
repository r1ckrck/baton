#!/usr/bin/env node
// A stand-in for `axon --mode rpc`: the commands and events baton uses, scripted by a word in the prompt.
//   SCENARIO:edit      writes changed.txt and new.txt in the working folder, then finishes
//   SCENARIO:question  asks an input question, finishes with the reply in its answer
//   SCENARIO:live      asks the guard's "Goes live" confirm, finishes saying what it was told
//   SCENARIO:crash     exits with code 3 mid-run
//   SCENARIO:slow=<s>  writes slow.txt, then one tool event every 2 s for <s> seconds (default 60), then finishes
//   SCENARIO:stubborn  ignores SIGTERM and its closed input, so it ends only by SIGKILL, with no cleanup; starts a job in a
//                      process group of its own and an orphan outside its tree, both listed in <session>/jobs/running.json
//                      as pi-kit's shell lists them; writes the three pids to stubborn.pids, then works on slowly
//   SCENARIO:garbled   writes two lines that aren't JSON among its records, then finishes
//   anything else      finishes at once
// Logs its life and every command to $FAKE_AXON_LOG (default ./fake-axon.log).
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const log = (what) => appendFileSync(process.env.FAKE_AXON_LOG ?? 'fake-axon.log', `${new Date().toISOString()} pid=${process.pid} ${what}\n`)
const emit = (rec) => process.stdout.write(JSON.stringify(rec) + '\n')
const args = process.argv.slice(2)
const resumed = args.includes('--session') ? args[args.indexOf('--session') + 1] : null
const sessionFile = resumed ?? join(tmpdir(), `fake-axon-${process.pid}.jsonl`)
const harnessDir = sessionFile.replace(/\.jsonl$/, '')
mkdirSync(harnessDir, { recursive: true })
if (!resumed) writeFileSync(sessionFile, '')
const harness = (kind) => appendFileSync(join(harnessDir, 'harness.jsonl'), JSON.stringify({ t: new Date().toISOString(), kind }) + '\n')

log(`start ${args.join(' ')} BATON_TASK=${process.env.BATON_TASK ?? ''}`)
let last = null
let running = false
let timer = null
const waiting = new Map()

function finish(text) {
  say(text)
  running = false
  last = text
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } })
  emit({ type: 'agent_end', messages: [], willRetry: false })
  emit({ type: 'agent_settled', aborted: false })
}

// axon streams a reply as deltas inside one assistant message, then runs its tool calls.
function say(text) {
  emit({ type: 'message_start', message: { role: 'assistant' } })
  for (const word of text.split(/(?<= )/)) emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: word } })
}

function ask(req) {
  return new Promise((resolve) => { waiting.set(req.id, resolve); emit({ type: 'extension_ui_request', ...req }) })
}

async function run(message) {
  running = true
  emit({ type: 'agent_start' })
  say('I will read README.md first. ')
  emit({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'read', args: { path: 'README.md' } })
  const scenario = /SCENARIO:(\w+)(?:=(\d+))?/.exec(message)
  switch (scenario?.[1]) {
    case 'edit':
      writeFileSync('changed.txt', 'changed by fake axon\n')
      writeFileSync('new.txt', 'new from fake axon\n')
      harness('guard')
      say('Now I write the two files. ')
      emit({ type: 'tool_execution_start', toolCallId: 't2', toolName: 'write', args: { path: 'new.txt' } })
      return finish('Edited changed.txt and added new.txt.')
    case 'question': {
      const r = await ask({ id: 'q1', method: 'input', title: 'Which name should the file get?', placeholder: 'a file name' })
      return finish(`Got the answer: ${r.value ?? '(cancelled)'}`)
    }
    case 'live': {
      const r = await ask({ id: 'g1', method: 'confirm', title: 'Goes live', message: 'this command goes live\n\ngit push\n\nRun it?' })
      harness('guard')
      return finish(`The guard was answered confirmed=${r.confirmed}`)
    }
    case 'crash':
      log('crash')
      process.exit(3)
    case 'slow': {
      writeFileSync('slow.txt', `started ${process.pid}\n`)
      const seconds = Number(scenario[2] ?? 60)
      const end = Date.now() + seconds * 1000
      let n = 0
      timer = setInterval(() => {
        if (Date.now() >= end) { clearInterval(timer); timer = null; return finish(`Slow run done after ${seconds}s, ${n} steps.`) }
        say(`Working on step ${n + 1} of the slow run. `)
        emit({ type: 'tool_execution_start', toolCallId: `s${++n}`, toolName: 'bash', args: { command: `step ${n}` } })
      }, 2000)
      return
    }
    case 'stubborn': {
      process.on('SIGTERM', () => log('ignored SIGTERM'))
      process.stdin.removeAllListeners('end')
      const job = spawn('sleep', ['600'], { detached: true, stdio: 'ignore' })
      // An orphan in a group of its own, outside axon's tree (as a Git Bash job is on Windows): only running.json finds it.
      // sh prints the orphan's group and its pid as the OS knows it. In Git Bash both come from /proc: there $$ and $!
      // are Git Bash pids, and node's sh.pid is a Windows one.
      const line = process.platform === 'win32'
        ? 'sleep 600 & p=$!; echo $(cat /proc/$p/pgid) $(cat /proc/$p/winpid)'
        : 'sleep 600 & echo $$ $!'
      const sh = spawn('sh', ['-c', line], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] })
      sh.stdout.once('data', (d) => {
        const [pgid, orphan] = String(d).trim().split(/\s+/).map(Number)
        const winpid = process.platform === 'win32' ? orphan : null
        mkdirSync(join(harnessDir, 'jobs'), { recursive: true })
        writeFileSync(join(harnessDir, 'jobs', 'running.json'), JSON.stringify({ pi: process.pid, platform: process.platform, jobs: [
          { kind: 'foreground', shell: 'bash', pgid, winpid },
          { kind: 'background', shell: 'bash', n: 1, pgid: process.platform === 'win32' ? null : job.pid, winpid: process.platform === 'win32' ? job.pid : null },
        ] }))
        writeFileSync('stubborn.pids', `${process.pid} ${job.pid} ${orphan}\n`)
      })
      let n = 0
      timer = setInterval(() => {
        say(`Still at it, part ${n + 1}. `)
        emit({ type: 'tool_execution_start', toolCallId: `b${++n}`, toolName: 'bash', args: { command: `part ${n}` } })
      }, 1500)
      return
    }
    case 'garbled':
      process.stdout.write('not json at all\n{"half":\n')
      return finish('Finished after two broken lines.')
    default:
      return finish(`Done: ${message.split('\n').at(-1)}`)
  }
}

let buf = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let i
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i)
    buf = buf.slice(i + 1)
    let cmd
    try { cmd = JSON.parse(line) } catch { emit({ type: 'response', command: 'parse', success: false }); continue }
    log(`cmd ${line.slice(0, 300)}`)
    const reply = (data) => emit({ type: 'response', id: cmd.id, command: cmd.type, success: true, data })
    switch (cmd.type) {
      case 'get_state': reply({ sessionFile, sessionId: 'fake', isStreaming: running }); break
      case 'prompt':
        if (running) { emit({ type: 'response', id: cmd.id, command: 'prompt', success: false, error: 'streaming' }); break }
        reply({ disposition: 'started' })
        void run(cmd.message)
        break
      case 'abort':
        if (timer) { clearInterval(timer); timer = null }
        running = false
        emit({ type: 'agent_settled', aborted: true })
        reply(undefined)
        log('aborted')
        break
      case 'extension_ui_response': waiting.get(cmd.id)?.(cmd); waiting.delete(cmd.id); break
      case 'get_last_assistant_text': reply({ text: last }); break
      case 'get_session_stats': reply({ sessionFile, tokens: { input: 1200, output: 340, total: 1540 } }); break
      default: emit({ type: 'response', id: cmd.id, command: cmd.type, success: false, error: 'unknown' })
    }
  }
})
process.stdin.on('end', () => { log('stdin closed'); process.exit(0) })
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { log(`signal ${sig}`); process.exit(0) })
