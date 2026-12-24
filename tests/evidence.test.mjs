import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import {
  blocksToText, clamp, loadEvidence, parseLineRange, readTranscript, readWorkspaceFacts, runCapture,
} from '../lib/evidence.js'
import { writeEvidenceBundle } from '../lib/evidence-files.js'

/**
 * Build one session event.
 * @param {string} type - event type.
 * @param {object} data - payload.
 * @returns {object} the event.
 */
function event(type, data) {
  return { type, data }
}

/**
 * A subprocess stand-in keyed by joined argv.
 * @param {Record<string, {text?: string, exitCode?: number, error?: string}>} responses - canned outputs.
 * @returns {object} the fake service.
 */
function fakeSubprocess(responses) {
  return {
    spawn(spec) {
      const key = spec.argv.join(' ')
      const canned = responses[key] ?? { text: '', exitCode: 1 }
      const reader = text => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
      return {
        done: Promise.resolve({ exitCode: canned.exitCode ?? 0, signal: null }),
        stdin: undefined,
        control: undefined,
        collected: { stdout: reader(canned.text ?? ''), stderr: reader(canned.error ?? '') },
        terminate() {},
        waitForExit() { return Promise.resolve() },
      }
    },
  }
}

test('blocksToText keeps only text blocks', () => {
  assert.equal(blocksToText([{ type: 'text', text: 'a' }, { type: 'image' }]), 'a')
  assert.equal(blocksToText([{ type: 'reasoning', text: 'private' }, { type: 'text', text: 'public' }]), 'public')
  assert.equal(blocksToText([{ type: 'tool-call', toolCallId: 'x' }]), '', 'a tool-only turn is not a statement')
  assert.equal(blocksToText('plain'), 'plain')
  assert.equal(blocksToText(undefined), '')
})

test('clamp keeps the tail and says how much it dropped', () => {
  assert.equal(clamp('short', 10), 'short')
  const clamped = clamp('0123456789abcdef', 4)
  assert.match(clamped, /12 characters omitted/)
  assert.ok(clamped.endsWith('cdef'))
})

test('readTranscript separates human requests from everything else', () => {
  const transcript = readTranscript([
    event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Please add a retry' }] }),
    event('user/message', { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'Time sampled while preparing turn 1' }] }),
    event('user/message', { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: 'Current working directory' }] }),
    event('assistant/message', { message: { content: [{ type: 'reasoning', text: 'thinking hard' }, { type: 'text', text: 'I will add a retry loop.' }] } }),
    event('tool/call', { name: 'read', arguments: '{"path":"a.js"}' }),
    event('tool/result', { message: { content: [{ type: 'text', text: 'file body' }] } }),
  ])
  assert.deepEqual(transcript.requests, ['Please add a retry'])
  assert.deepEqual(transcript.claims, ['I will add a retry loop.'], 'private reasoning is not an agent claim')
  assert.equal(transcript.calls.length, 1)
  assert.match(transcript.calls[0], /^read /)
  assert.deepEqual(transcript.results, ['file body'])
})

test('a clarification reply is human intent even though it arrives as a user/message', () => {
  const events = [
    event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'please fix it' }] }),
    event('user/message', { source: { kind: 'user-question-reply' }, content: [{ type: 'text', text: 'keep everything local' }] }),
    event('user/message', { source: { kind: 'time-context' }, content: [{ type: 'text', text: 'injected time' }] }),
  ]
  const transcript = readTranscript(events)
  assert.deepEqual(transcript.requests, ['please fix it', 'keep everything local'])
})

test('activity mentioning a changed path is kept ahead of later noise', () => {
  const events = []
  for (let index = 0; index < 10; index++) {
    events.push(event('tool/result', { message: { content: [{ type: 'text', text: `noise ${index}` }] } }))
  }
  events.push(event('tool/result', { message: { content: [{ type: 'text', text: 'src/upload.js failed to parse' }] } }))
  for (let index = 0; index < 5; index++) {
    events.push(event('tool/result', { message: { content: [{ type: 'text', text: `later noise ${index}` }] } }))
  }
  const transcript = readTranscript(events, { results: 4, recent: 2, focus: ['src/upload.js'] })
  assert.ok(transcript.results.some(text => text.includes('src/upload.js')), 'relevant evidence survives the noise')
})

test('human requests are kept whole and never dropped', () => {
  const events = []
  for (let index = 0; index < 6; index++) {
    events.push(event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: `request ${index}` }] }))
  }
  const long = 'x'.repeat(5_000)
  events.push(event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: long }] }))
  const transcript = readTranscript(events, { requests: 3, requestChars: 100 })
  assert.equal(transcript.requests.length, 7)
  assert.equal(transcript.requests[6], long, 'a long request is not cut')
  assert.equal(transcript.omittedRequests, 0)
})

test('a session without a human request produces an empty request list', () => {
  const transcript = readTranscript([event('assistant/message', { message: { content: [{ type: 'text', text: 'hello' }] } })])
  assert.deepEqual(transcript.requests, [])
  assert.equal(transcript.omittedRequests, 0)
  assert.equal(transcript.available, true)
})

test('an unreadable log is unavailable, not silently empty', () => {
  const transcript = readTranscript(undefined)
  assert.equal(transcript.available, false)
  assert.deepEqual(transcript.requests, [])
})

test('the longest request survives short follow-ups', () => {
  const events = []
  for (let index = 0; index < 8; index++) {
    events.push(event('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: index === 1 ? 'Do not use the network; keep everything local.' : `follow-up ${index}` }] }))
  }
  const transcript = readTranscript(events, { requests: 20, requestBudget: 6_000 })
  assert.equal(transcript.requests.length, 8)
  assert.ok(transcript.requests.some(text => text.includes('Do not use the network')), 'the task constraint is kept')
  assert.equal(transcript.omittedRequests, 0)
})

test('activity is kept in full and nothing is counted as omitted', () => {
  const events = []
  for (let index = 0; index < 12; index++) events.push(event('tool/call', { name: 'read', arguments: `{"i":${index}}` }))
  for (let index = 0; index < 9; index++) events.push(event('tool/result', { message: { content: [{ type: 'text', text: 'r'.repeat(1_000) }] } }))
  const transcript = readTranscript(events)
  assert.equal(transcript.results.length, 9, 'every result is kept; the caller writes them to a file')
  assert.equal(transcript.calls.length, 12)
  assert.equal(transcript.omittedResults, 0)
  assert.equal(transcript.omittedCalls, 0)
})

test('blank file entries are counted against the file limit', async () => {
  const entries = Array.from({ length: 50 }, () => ({ path: '' }))
  const blocks = await loadEvidence(entries, process.cwd(), { maxFiles: 3, maxTotalChars: 10_000 })
  assert.ok(blocks.length <= 4, 'one block per admitted entry plus one omission summary')
  assert.ok(blocks.some(entry => /omitted/.test(entry.error ?? '')), 'the omitted count is reported once')
})

test('the complete record is written to disk and indexed by absolute path', () => {
  const root = mkdtempSync(join(tmpdir(), 'codex-supervisor-bundle-'))
  try {
    const huge = 'x'.repeat(30_000)
    const bundle = writeEvidenceBundle({
      root,
      role: 'audit',
      record: {
        transcript: { requests: ['do the thing'], claims: ['done'], calls: ['read a'], results: [huge] },
        workspace: { repo: true, status: ' M a.js', diffStat: ' a.js | 1 +', diff: 'diff --git a b' },
        files: [{ path: 'src/a.js', text: 'const a = 1', firstLine: 1, lastLine: 1 }],
      },
    })
    assert.ok(bundle.files.length >= 4)
    assert.ok(bundle.files.every(file => isAbsolute(file.path)), 'every path is absolute')
    const activity = bundle.files.find(file => file.path.endsWith('activity.md'))
    assert.ok(readFileSync(activity.path, 'utf8').includes(huge), 'the huge result is written whole')
    const quoted = bundle.files.find(file => file.description === 'quoted file: src/a.js')
    assert.ok(quoted !== undefined && readFileSync(quoted.path, 'utf8').includes('const a = 1'))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readWorkspaceFacts reports a non-repository honestly', async () => {
  const facts = await readWorkspaceFacts({
    subprocess: fakeSubprocess({ 'git rev-parse --is-inside-work-tree': { text: 'fatal: not a git repository', exitCode: 128 } }),
    cwd: 'C:\\work',
  })
  assert.equal(facts.repo, false)
  assert.match(facts.note, /not a git repository|not a repository/)
})

test('readWorkspaceFacts collects status, stat and diff', async () => {
  const facts = await readWorkspaceFacts({
    subprocess: fakeSubprocess({
      'git rev-parse --is-inside-work-tree': { text: 'true' },
      'git status --porcelain=v1 -uall': { text: ' M src/a.js' },
      'git --no-pager diff HEAD --stat': { text: ' src/a.js | 2 +-' },
      'git --no-pager diff HEAD': { text: 'diff --git a/src/a.js b/src/a.js' },
    }),
    cwd: 'C:\\work',
  })
  assert.equal(facts.repo, true)
  assert.equal(facts.status, 'M src/a.js')
  assert.match(facts.diffStat, /src\/a\.js/)
  assert.match(facts.diff, /diff --git/)
  assert.equal(facts.note, undefined)
})

test('an oversized diff is omitted whole with a note instead of being cut', async () => {
  const facts = await readWorkspaceFacts({
    subprocess: fakeSubprocess({
      'git rev-parse --is-inside-work-tree': { text: 'true' },
      'git --no-pager diff HEAD': { text: 'x'.repeat(500) },
    }),
    cwd: 'C:\\work',
    maxDiffChars: 100,
  })
  assert.match(facts.note, /not quoted/)
  assert.equal(facts.diff, '', 'no partial diff is shown')
})

test('runCapture reports a failed command without throwing', async () => {
  const failed = await runCapture(fakeSubprocess({ 'git status': { text: '', exitCode: 1, error: 'boom' } }), ['git', 'status'], 'C:\\work')
  assert.equal(failed.ok, false)
  assert.equal(failed.error, 'boom')
})

test('parseLineRange accepts an open end and clamps to the file', () => {
  assert.deepEqual(parseLineRange('40-90', 200), { firstLine: 40, lastLine: 90 })
  assert.deepEqual(parseLineRange('40-', 60), { firstLine: 40, lastLine: 60 })
  assert.deepEqual(parseLineRange('40', 60), { firstLine: 40, lastLine: 60 })
  assert.equal(parseLineRange(undefined, 60), undefined)
  assert.throws(() => parseLineRange('ninety', 60), /must look like/)
})

test('loadEvidence reads a range, reports a missing file, and honors the budget', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-supervisor-evidence-'))
  try {
    writeFileSync(join(dir, 'sample.js'), ['line one', 'line two', 'line three', 'line four'].join('\n'))
    writeFileSync(join(dir, 'blob.bin'), Buffer.from([0x41, 0x00, 0x42]))
    const blocks = await loadEvidence(
      [{ path: 'sample.js', lines: '2-3', why: 'middle' }, { path: 'nope.js' }, { path: 'blob.bin' }],
      dir,
      { maxFileChars: 1_000, maxTotalChars: 1_000 },
    )
    assert.equal(blocks[0].text, 'line two\nline three')
    assert.equal(blocks[0].firstLine, 2)
    assert.equal(blocks[0].why, 'middle')
    assert.match(blocks[1].error, /cannot read/)
    assert.equal(blocks[2].error, 'binary file')

    const clipped = await loadEvidence([{ path: 'sample.js' }], dir, { maxFileChars: 8, maxTotalChars: 1_000 })
    assert.equal(clipped[0].text, undefined, 'a file that does not fit is not cut')
    assert.match(clipped[0].error, /omitted/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
