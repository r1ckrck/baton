// node --test tests/axon.node.ts : baton's copies of axon's numbers, against axon's source where it is beside baton.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AXON_EXIT_GRACE_MS } from '../hooks/core.ts'

const line = (() => { try { return readFileSync(new URL('../../axon/extensions/core/line.ts', import.meta.url), 'utf8') } catch { return null } })()

test("axon gets as long to exit as axon's own EXIT_GRACE_MS", { skip: line === null && 'axon is not beside baton' }, () => {
  const axon = /export const EXIT_GRACE_MS = ([\d_]+)/.exec(line!)?.[1]
  assert.ok(axon, "EXIT_GRACE_MS not found in axon's extensions/core/line.ts")
  assert.equal(AXON_EXIT_GRACE_MS, Number(axon.replaceAll('_', '')))
})
