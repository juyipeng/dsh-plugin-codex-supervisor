import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildArgs, extractVerdict, findWindowsNative, locateCodex, parseEventStream, runConsult,
} from '../lib/codex.js'

const STREAM = [
  '{"type":"thread.started","thread_id":"01a2511b-5396-7861-bf29-c71d73b8105e"}',
  '{"type":"item.completed","item":{"id":"item_0","type":"error","message":"Codex is ignoring 1 unrecognized configuration setting."}}',
  '{"type":"turn.started"}',
  '{"type":"item.completed","item":{"id":"item_2","type":"agent_message","text":"CHANGE COURSE — the second option is cheaper."}}',
  '{"type":"turn.completed","usage":{"input_tokens":13224,"output_tokens":5}}',
].join('\n')

test('parseEventStream keeps the answer, thread and usage', () => {
  const parsed = parseEventStream(STREAM)
  assert.equal(parsed.threadId, '01a2511b-5396-7861-bf29-c71d73b8105e')
  assert.deepEqual(parsed.messages, ['CHANGE COURSE — the second option is cheaper.'])
  assert.deepEqual(parsed.usage, { input_tokens: 13224, output_tokens: 5 })
  assert.equal(parsed.errors.length, 1)
})

test('parseEventStream ignores noise instead of throwing', () => {
  const parsed = parseEventStream(['not json', '{}', '{"type":"item.completed","item":null}', '{"type":"mystery"}', ''].join('\n'))
  assert.deepEqual(parsed.messages, [])
  assert.equal(parsed.threadId, undefined)
  assert.equal(parsed.usage, undefined)
})

test('parseEventStream reports the last agent message as the answer', () => {
  const parsed = parseEventStream([
    '{"type":"item.completed","item":{"type":"agent_message","text":"working on it"}}',
    '{"type":"item.completed","item":{"type":"agent_message","text":"final answer"}}',
  ].join('\n'))
  assert.equal(parsed.messages.at(-1), 'final answer')
})

test('extractVerdict reads the judgment line under its heading', () => {
  assert.equal(extractVerdict('## Understanding\nfine\n\n## Judgment\nCHANGE COURSE — too costly.\n'), 'CHANGE COURSE')
  assert.equal(extractVerdict('## Judgment\n**NEEDS CHANGES** — the retry loop is unbounded.'), 'NEEDS CHANGES')
  assert.equal(extractVerdict('## Judgment\n- SOUND, with one caveat.'), 'SOUND')
  assert.equal(extractVerdict('## Judgment\nNEED MORE INFORMATION — the deploy target is unspecified.'), 'NEED MORE INFORMATION')
})

test('a verdict word inside a sentence is not a verdict', () => {
  assert.equal(extractVerdict('## Verdict\nCannot PASS until repairs are complete.', ['PASS', 'FAIL']), '')
  assert.equal(extractVerdict('## Verdict\nPASS is not warranted until the repair lands.', ['PASS', 'FAIL']), '')
  assert.equal(extractVerdict('## Verdict\n**PASS** is not warranted until the repair lands.', ['PASS', 'FAIL']), '')
  assert.equal(extractVerdict('## Verdict\n**PASS** — all checks hold.', ['PASS', 'FAIL']), 'PASS')
  assert.equal(extractVerdict('## Verdict\nFAIL — the retry is unbounded.', ['PASS', 'FAIL']), 'FAIL')
  assert.equal(extractVerdict('## Verdict\nVerdict: PASS WITH ISSUES — minor.', ['PASS WITH ISSUES', 'PASS', 'FAIL']), 'PASS WITH ISSUES')
})

test('extractVerdict stays honest when there is no verdict', () => {
  assert.equal(extractVerdict('## Judgment\nIt depends on the traffic profile.'), '')
  assert.equal(extractVerdict(''), '')
  assert.equal(extractVerdict('The resounding answer is maybe.'), '')
})

test('a first consult runs read-only and never waits for approval', () => {
  const args = buildArgs({ cwd: 'C:\\work', model: '', reasoningEffort: '' })
  assert.deepEqual(args.slice(0, 2), ['exec', '--json'])
  assert.ok(args.includes('-s') && args[args.indexOf('-s') + 1] === 'read-only')
  assert.ok(args.includes('approval_policy="never"'))
  assert.ok(args.includes('-C') && args[args.indexOf('-C') + 1] === 'C:\\work')
  assert.equal(args.at(-1), '-')
  assert.ok(!args.includes('resume'))
})

test('model and reasoning overrides are passed through when set', () => {
  const args = buildArgs({ cwd: 'C:\\work', model: 'gpt-6.2-sol', reasoningEffort: 'high' })
  assert.deepEqual(args.slice(args.indexOf('-m'), args.indexOf('-m') + 2), ['-m', 'gpt-6.2-sol'])
  assert.ok(args.includes('model_reasoning_effort="high"'))
})

test('a resumed consult uses the flags the resume subcommand actually accepts', () => {
  const args = buildArgs({ isResume: true, threadId: 'abc', cwd: 'C:\\work', model: '', reasoningEffort: '' })
  assert.deepEqual(args.slice(0, 3), ['exec', 'resume', '--json'])
  assert.ok(!args.includes('--color'), 'resume rejects --color')
  assert.ok(!args.includes('-s'), 'resume has no sandbox flag')
  assert.ok(!args.includes('-C'), 'resume has no working-directory flag')
  assert.deepEqual(args.slice(-2), ['abc', '-'])
})

test('locateCodex prefers a configured executable and rejects a missing one', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-supervisor-'))
  try {
    const exe = join(dir, 'codex.exe')
    writeFileSync(exe, '')
    const resolved = await locateCodex({ configured: exe, platform: 'win32', resolveExecutable: () => { throw new Error('unused') } })
    assert.equal(resolved, exe)
    await assert.rejects(
      locateCodex({ configured: join(dir, 'nope.exe'), platform: 'win32', resolveExecutable: () => { throw new Error('unused') } }),
      /does not exist/,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('locateCodex explains a missing CLI instead of leaking the resolver error', async () => {
  await assert.rejects(
    locateCodex({ platform: 'win32', resolveExecutable: async () => { throw new Error('ENOENT') } }),
    /not found on PATH[\s\S]*npm install -g @openai\/codex/,
  )
})

test('a non-Windows executable is used as resolved', async () => {
  const resolved = await locateCodex({ platform: 'linux', resolveExecutable: async () => '/usr/local/bin/codex' })
  assert.equal(resolved, '/usr/local/bin/codex')
})

test('a Windows npm launcher resolves to the native codex.exe beside it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-supervisor-'))
  try {
    const launcherDir = join(dir, 'npm')
    const bin = join(
      launcherDir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai',
      'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin',
    )
    mkdirSync(bin, { recursive: true })
    const exe = join(bin, 'codex.exe')
    writeFileSync(exe, '')
    const launcher = join(launcherDir, 'codex.cmd')
    writeFileSync(launcher, '@ECHO off\n')
    assert.equal(findWindowsNative(launcher), exe)
    assert.equal(
      await locateCodex({ platform: 'win32', resolveExecutable: async () => launcher }),
      exe,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unfindable native executable asks the user for the path', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-supervisor-'))
  try {
    const launcher = join(dir, 'codex.cmd')
    writeFileSync(launcher, '@ECHO off\n')
    assert.throws(() => findWindowsNative(launcher), /Set this plugin's `executable` config/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

/**
 * A subprocess service stand-in that completes on its own timer.
 * @param {object} behavior - what the fake child does.
 * @returns {{spawn: Function, spec: object}} the fake service and the captured spec.
 */
function fakeSubprocess(behavior) {
  const captured = { spec: undefined }
  return {
    spawn(spec) {
      captured.spec = spec
      let settled = false
      const settle = (fn, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        fn(value)
      }
      let resolveDone
      let rejectDone
      const done = new Promise((resolve, reject) => {
        resolveDone = resolve
        rejectDone = reject
      })
      const timer = setTimeout(() => {
        if (behavior.hang === true) return
        if (behavior.spawnError !== undefined) rejectDone(new Error(behavior.spawnError))
        else resolveDone({ exitCode: behavior.exitCode ?? 0, signal: null })
      }, behavior.delay ?? 0)
      spec.signal?.addEventListener('abort', () => settle(resolveDone, { exitCode: 1, signal: 'SIGTERM' }))
      const reader = text => ({ readFrom: () => ({ text, nextOffset: text.length, lossy: false }) })
      return {
        done,
        stdin: undefined,
        control: undefined,
        collected: { stdout: reader(behavior.stdout ?? ''), stderr: reader(behavior.stderr ?? '') },
        terminate() {},
        waitForExit() { return done },
      }
    },
    get spec() { return captured.spec },
  }
}

test('runConsult returns the parsed answer and writes the brief to stdin', async () => {
  const subprocess = fakeSubprocess({ stdout: STREAM })
  const result = await runConsult({
    subprocess, executable: 'codex.exe', prompt: 'the brief', cwd: 'C:\\work', timeoutMs: 5_000,
  })
  assert.equal(result.answer, 'CHANGE COURSE — the second option is cheaper.')
  assert.equal(result.verdict, 'CHANGE COURSE')
  assert.equal(result.threadId, '01a2511b-5396-7861-bf29-c71d73b8105e')
  assert.equal(subprocess.spec.stdio.stdin.data, 'the brief')
  assert.equal(subprocess.spec.argv[0], 'codex.exe')
  assert.equal(subprocess.spec.argv.at(-1), '-')
})

test('runConsult reports a silent failure with its diagnostics', async () => {
  const subprocess = fakeSubprocess({ stdout: '', stderr: ' 401 unauthorized\n', exitCode: 1 })
  await assert.rejects(
    runConsult({ subprocess, executable: 'codex.exe', prompt: 'x', cwd: '\\', timeoutMs: 5_000 }),
    /did not finish cleanly \(no turn.completed event; exit code 1\)[\s\S]*401 unauthorized/,
  )
})

test('an answer from a failed invocation is not a usable verdict', async () => {
  const withAnswer = fakeSubprocess({ stdout: STREAM, exitCode: 1 })
  await assert.rejects(
    runConsult({ subprocess: withAnswer, executable: 'codex.exe', prompt: 'x', cwd: '\\', timeoutMs: 5_000 }),
    /did not finish cleanly \(exit code 1\)/,
  )

  const failedTurn = fakeSubprocess({
    stdout: ['{"type":"thread.started","thread_id":"t"}', '{"type":"item.completed","item":{"type":"agent_message","text":"## Verdict\\nPASS — all good"}}', '{"type":"turn.failed"}'].join('\n'),
  })
  await assert.rejects(
    runConsult({ subprocess: failedTurn, executable: 'codex.exe', prompt: 'x', cwd: '\\', timeoutMs: 5_000 }),
    /turn failed/,
  )
})

test('a run that never completed cannot produce a verdict', async () => {
  const noCompletion = fakeSubprocess({
    stdout: ['{"type":"thread.started","thread_id":"t"}', '{"type":"item.completed","item":{"type":"agent_message","text":"## Verdict\\nPASS — done"}}'].join('\n'),
  })
  await assert.rejects(
    runConsult({ subprocess: noCompletion, executable: 'codex.exe', prompt: 'x', cwd: '\\', timeoutMs: 5_000 }),
    /no turn\.completed event/,
  )

  const spawnFailed = fakeSubprocess({ spawnError: 'spawn EPERM', stdout: '{"type":"turn.completed"}' })
  await assert.rejects(
    runConsult({ subprocess: spawnFailed, executable: 'codex.exe', prompt: 'x', cwd: '\\', timeoutMs: 5_000 }),
    /launch failure: spawn EPERM/,
  )
})

test('runConsult stops a consult that overruns its deadline', async () => {
  const subprocess = fakeSubprocess({ hang: true })
  await assert.rejects(
    runConsult({ subprocess, executable: 'codex.exe', prompt: 'x', cwd: '\\', timeoutMs: 30 }),
    /did not finish within/,
  )
})

test('runConsult forwards caller cancellation', async () => {
  const subprocess = fakeSubprocess({ hang: true })
  const controller = new AbortController()
  const running = runConsult({
    subprocess, executable: 'codex.exe', prompt: 'x', cwd: '\\', timeoutMs: 5_000, signal: controller.signal,
  })
  controller.abort()
  await assert.rejects(running, /cancelled/)
})
