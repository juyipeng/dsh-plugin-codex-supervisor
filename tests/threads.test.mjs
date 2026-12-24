import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ThreadStore, unseenSince } from '../lib/threads.js'

test('a resume carries only what arrived after the last reply', () => {
  const prior = { role: 'audit', requests: 2, calls: 3, results: 2, at: 1 }
  const transcript = {
    requests: ['a', 'b', 'c'],
    calls: ['x', 'y', 'z', 'w'],
    results: ['r1', 'r2', 'r3'],
  }
  const delta = unseenSince(prior, transcript)
  assert.deepEqual(delta.requests, ['c'])
  assert.deepEqual(delta.calls, ['w'])
  assert.deepEqual(delta.results, ['r3'])
})

test('a log that shrank falls back to the full record', () => {
  const prior = { role: 'audit', requests: 5, calls: 5, results: 5, at: 1 }
  assert.equal(unseenSince(prior, { requests: ['a'], calls: [], results: [] }), undefined)
  assert.equal(unseenSince(undefined, { requests: [], calls: [], results: [] }), undefined)
})

test('the thread store persists what each thread has already seen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-supervisor-threads-'))
  try {
    const path = join(dir, 'threads.json')
    const store = new ThreadStore(path)
    store.record('t1', { role: 'audit', requests: 1, calls: 2, results: 1, at: 9 })
    assert.equal(new ThreadStore(path).get('t1').calls, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
