import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, SessionRoleStore, SettingsStore, normalizeSettings, resolveHarnessHome } from '../lib/settings.js'

test('the two switches are remembered per session', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-sessions-'))
  try {
    const store = new SessionRoleStore(home)
    await store.load()
    const global = { ...DEFAULTS }

    // A change in one conversation is the default for the next one, and the
    // conversation that made it keeps its own answer.
    await store.save('session-a', { supervise: false })
    assert.equal(store.resolve('session-a', global).supervise, false)
    assert.equal(store.resolve('session-b', global).supervise, true, 'an untouched session keeps the default')

    // A later global change does not reach back into a session that chose.
    const reloaded = new SessionRoleStore(home)
    await reloaded.load()
    assert.equal(reloaded.resolve('session-a', { ...global, supervise: true }).supervise, false)
    assert.equal(reloaded.resolve('session-c', { ...global, supervise: true }).supervise, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a conversation keeps its pair when the default changes later', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-sessions-'))
  try {
    const store = new SessionRoleStore(home)
    await store.load()
    const before = { ...DEFAULTS }
    await store.ensure('session-b', before)

    // The profile default is edited after B already existed.
    const after = { ...DEFAULTS, supervise: false, audit: false }
    assert.equal(store.resolve('session-b', after).supervise, true, 'B was seeded before the edit')
    assert.equal(store.resolve('session-b', after).audit, true)
    assert.equal(store.resolve('session-c', after).supervise, false, 'a new conversation takes the new default')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an older one-switch record is completed once, not left drifting', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-sessions-'))
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'sessions.json'), JSON.stringify({ version: 1, sessions: { legacy: { supervise: false } } }))
    const store = new SessionRoleStore(home)
    await store.load()
    await store.ensure('legacy', { ...DEFAULTS })

    const later = { ...DEFAULTS, audit: false }
    assert.equal(store.resolve('legacy', later).supervise, false, 'the explicit value survives')
    assert.equal(store.resolve('legacy', later).audit, true, 'the missing half was filled before the edit')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('later saves do not evict an older conversation', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-sessions-'))
  try {
    const store = new SessionRoleStore(home)
    await store.load()
    await store.save('first', { supervise: false }, { ...DEFAULTS })
    for (let index = 0; index < 8; index += 1) await store.save(`filler-${index}`, { audit: false }, { ...DEFAULTS })

    const reloaded = new SessionRoleStore(home)
    await reloaded.load()
    assert.equal(reloaded.resolve('first', { ...DEFAULTS }).supervise, false, 'an accepted choice is never dropped by count')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a session without an id cannot store switches', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-sessions-'))
  try {
    const store = new SessionRoleStore(home)
    await store.save('', { audit: false }).then(
      () => assert.fail('a nameless session must be rejected'),
      error => assert.match(String(error.message), /session id is required/),
    )
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('normalizeSettings keeps accepted values and drops unknown keys', () => {
  const settings = normalizeSettings({
    supervise: false,
    audit: false,
    model: '  gpt-6.2-sol ',
    reasoningEffort: 'high',
    executable: ' C:\\codex.exe ',
    timeoutMs: 12_000,
    surprise: 'ignored',
    maxFileChars: 5,
  })
  assert.deepEqual(settings, {
    supervise: false,
    audit: false,
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    executable: 'C:\\codex.exe',
    timeoutMs: 12_000,
  })
  assert.equal(Object.hasOwn(settings, 'surprise'), false)
})

test('normalizeSettings clamps numeric settings and ignores wrong types', () => {
  assert.equal(normalizeSettings({ timeoutMs: 12 }).timeoutMs, 5_000)
  assert.equal(normalizeSettings({ timeoutMs: 10 }).timeoutMs, 5_000)
  assert.equal(normalizeSettings({ timeoutMs: 9_999_999 }).timeoutMs, 1_800_000)
  assert.equal(normalizeSettings({ timeoutMs: Number.NaN }).timeoutMs, DEFAULTS.timeoutMs)
  assert.equal(normalizeSettings({ supervise: 'yes' }).supervise, DEFAULTS.supervise)
  assert.deepEqual(normalizeSettings(null), DEFAULTS)
})

test('a store without a document answers with the defaults it was seeded with', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-supervisor-settings-'))
  try {
    const store = new SettingsStore(dir, { ...DEFAULTS, model: 'seeded-model' })
    assert.equal(store.current().model, 'seeded-model')
    const loaded = await store.load()
    assert.equal(loaded.model, 'seeded-model')
    assert.equal(loaded.supervise, true)
    assert.equal(store.file, join(dir, 'settings.json'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('saving merges one patch, persists it, and is readable again', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-supervisor-settings-'))
  try {
    const store = new SettingsStore(dir)
    await store.load()
    const saved = await store.save({ supervise: false, reasoningEffort: 'xhigh' })
    assert.equal(saved.supervise, false)
    assert.equal(saved.reasoningEffort, 'xhigh')
    assert.equal(saved.timeoutMs, DEFAULTS.timeoutMs)

    const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    assert.deepEqual(onDisk, saved)

    const reopened = new SettingsStore(dir)
    assert.deepEqual(await reopened.load(), saved)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an unreadable document falls back instead of failing the plugin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-supervisor-settings-'))
  try {
    writeFileSync(join(dir, 'settings.json'), '{ not json')
    const store = new SettingsStore(dir)
    const loaded = await store.load()
    assert.equal(loaded.supervise, DEFAULTS.supervise)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('concurrent saves are serialized and the last one wins', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-supervisor-settings-'))
  try {
    const store = new SettingsStore(dir)
    await store.load()
    await Promise.all([
      store.save({ model: 'a' }),
      store.save({ model: 'b' }),
      store.save({ reasoningEffort: 'max' }),
    ])
    const onDisk = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8'))
    assert.equal(onDisk.model, 'b')
    assert.equal(onDisk.reasoningEffort, 'max')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the harness home honors DSH_HOME and falls back to ~/.dsh', () => {
  const previous = process.env.DSH_HOME
  try {
    process.env.DSH_HOME = 'C:\\custom-home'
    assert.equal(resolveHarnessHome(), 'C:\\custom-home')
    process.env.DSH_HOME = '   '
    assert.match(resolveHarnessHome(), /\.dsh$/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})

test('a save creates its directory', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-supervisor-settings-'))
  try {
    const nested = join(dir, 'codex-supervisor')
    mkdirSync(nested)
    const store = new SettingsStore(join(nested, 'deeper'))
    await store.load()
    await store.save({ supervise: false })
    assert.equal(JSON.parse(readFileSync(join(nested, 'deeper', 'settings.json'), 'utf8')).supervise, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
