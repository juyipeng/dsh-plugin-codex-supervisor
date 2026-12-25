import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROUTE_PATH } from '../lib/panel-route.js'

/**
 * Load the plugin module with an isolated harness home.
 * @returns {Promise<object>} the plugin module.
 */
async function loadPlugin() {
  return import('../index.js')
}

/**
 * A host context that records what the plugin registers.
 * @returns {object} the fake context and its records.
 */
function fakeHost() {
  const record = {
    tools: [],
    sections: [],
    contexts: [],
    routes: [],
    handlers: {},
    effects: 0,
    injects: [],
    goalCreates: [],
    goalEdits: [],
    currentGoal: null,
  }
  const ctx = {
    tools: {
      register(definition, options) {
        record.tools.push({ definition, options })
        return () => {}
      },
    },
    on(name, handler) {
      record.handlers[name] = handler
      return () => {}
    },
    systemPrompt: {
      section(spec) {
        record.sections.push(spec)
        return () => {}
      },
      context(spec) {
        record.contexts.push(spec)
        return () => {}
      },
    },
    subprocess: {
      async resolveExecutable() {
        return 'C:\\fake\\codex.exe'
      },
      spawn() {
        throw new Error('a consult must not run in this test')
      },
    },
    workingDirectory: {
      async ensure() {
        return 'C:\\work'
      },
    },
    effect(factory) {
      record.effects++
      const disposer = factory()
      assert.equal(typeof disposer, 'function', 'every effect must return a cleanup')
      return () => {}
    },
    inject(deps, callback) {
      record.injects.push(deps)
      callback({
        effect(factory) {
          const disposer = factory()
          assert.equal(typeof disposer, 'function', 'every effect must return a cleanup')
          return () => {}
        },
        connection: {
          fetch: {
            register(route) {
              record.routes.push(route)
              return () => {}
            },
          },
        },
        goals: {
          get() {
            return record.currentGoal
          },
          create(agent, request) {
            record.goalCreates.push(request)
            record.currentGoal = { id: 'g1', revision: 1, objective: request.objective }
            return record.currentGoal
          },
          edit(agent, ref, request) {
            record.goalEdits.push(request)
            record.currentGoal = { id: ref.id, revision: ref.revision + 1, objective: request.objective }
            return record.currentGoal
          },
        },
      })
    },
  }
  return { ctx, record }
}

/**
 * Find one registered prompt context by name.
 * @param {object} record - fake host records.
 * @param {string} name - context name.
 * @returns {object} the registration.
 */
function contextNamed(record, name) {
  const found = record.contexts.find(entry => entry.name === name)
  assert.ok(found !== undefined, `missing prompt context ${name}`)
  return found
}

/**
 * Run one request through a recorded route handler.
 * @param {object} route - recorded route registration.
 * @param {Request} request - request to send.
 * @returns {Promise<object>} decoded JSON.
 */
async function call(route, request) {
  const response = await route.fetch(request)
  return { status: response.status, body: await response.json() }
}

test('installing the plugin registers both roles, the guidance, and the panel route', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})

    assert.deepEqual(record.tools.map(entry => entry.definition.name).sort(), ['codex_audit', 'codex_supervise'])
    for (const tool of record.tools) assert.equal(typeof tool.options.when, 'function')

    const audit = record.tools.find(entry => entry.definition.name === 'codex_audit')
    assert.match(audit.definition.description, /until it passes/, 'the audit is documented as a loop')

    assert.equal(record.sections.length, 1)
    assert.equal(record.sections[0].name, 'tool:codex-supervisor')
    assert.match(String(record.sections[0].text()), /Codex reviews this work independently/)
    assert.match(String(record.sections[0].text()), /same fix has already failed twice/)

    assert.equal(record.routes.length, 1)
    assert.equal(record.routes[0].path, ROUTE_PATH)
    assert.deepEqual(record.routes[0].methods, ['GET', 'POST'])

    assert.deepEqual(record.contexts.map(entry => entry.name).sort(), ['codex-supervisor:audit-debt', 'codex-supervisor:plan-debt'])
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('each role has its own switch, and both off leaves no trace', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const supervise = record.tools.find(entry => entry.definition.name === 'codex_supervise')
    const audit = record.tools.find(entry => entry.definition.name === 'codex_audit')
    const section = record.sections[0]
    const route = record.routes[0]
    const save = patch => call(route, new Request(`http://127.0.0.1${ROUTE_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ op: 'roles', scope: 'default', patch }),
    }))

    await save({ supervise: false })
    assert.equal(supervise.options.when(), false, 'supervision is off')
    assert.equal(audit.options.when(), true, 'audit is untouched')
    const auditOnly = String(section.text())
    assert.match(auditOnly, /codex_audit/)
    assert.doesNotMatch(auditOnly, /codex_supervise/)
    await assert.rejects(
      supervise.definition.execute({ goal: 'g' }, { agent: {}, signal: new AbortController().signal }),
      /supervision is turned off/,
    )

    await save({ supervise: true, audit: false })
    assert.equal(supervise.options.when(), true)
    assert.equal(audit.options.when(), false)
    const superviseOnly = String(section.text())
    assert.match(superviseOnly, /codex_supervise/)
    assert.doesNotMatch(superviseOnly, /codex_audit/)
    await assert.rejects(
      audit.definition.execute({ goal: 'g', claimedOutcome: 'o' }, { agent: {}, signal: new AbortController().signal }),
      /audits are turned off/,
    )

    await save({ audit: true })
    assert.match(String(section.text()), /codex_supervise[\s\S]*codex_audit/)

    await save({ supervise: false, audit: false })
    assert.equal(record.tools.every(entry => entry.options.when() === false), true, 'both tools leave the toolset')
    assert.equal(String(section.text()), '', 'no guidance is injected')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a changed file leaves an audit debt that the audit itself clears', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const agent = {}
    const emit = (name, isError = false, value) => record.handlers['tools/result'](
      { name, agent, signal: new AbortController().signal },
      { isError, value },
    )
    const debt = () => String(contextNamed(record, 'codex-supervisor:audit-debt').text({ agent }))

    assert.equal(debt(), '', 'a fresh session owes nothing')

    emit('write')
    assert.match(debt(), /changed 1 file and no codex_audit has run/)

    emit('edit')
    emit('edit')
    assert.match(debt(), /changed 3 files/)

    emit('read')
    assert.match(debt(), /changed 3 files/, 'reading does not change the debt')

    emit('write', true)
    assert.match(debt(), /changed 3 files/, 'a failed write does not count')

    emit('codex_audit', false, { verdict: 'PASS', threadId: 't1' })
    assert.equal(debt(), '', 'a pass clears the debt')

    emit('write')
    assert.match(debt(), /changed 4 files and no codex_audit/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a rejection keeps the debt and points at the repair thread', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const agent = {}
    const emit = (name, value) => record.handlers['tools/result'](
      { name, agent, signal: new AbortController().signal },
      { isError: false, value },
    )
    const debt = () => String(contextNamed(record, 'codex-supervisor:audit-debt').text({ agent }))

    emit('write')
    emit('codex_audit', { verdict: 'FAIL', threadId: 'abc-123' })
    assert.match(debt(), /Codex rejected the last audit/)
    assert.match(debt(), /thread abc-123/)

    emit('edit')
    assert.match(debt(), /Codex rejected the last audit/, 'repairing keeps the rejection open')

    emit('codex_audit', { verdict: 'PASS', threadId: 'unrelated' })
    assert.match(debt(), /Codex rejected the last audit/, 'a pass on another thread proves nothing')

    emit('codex_audit', { verdict: 'PASS WITH ISSUES', threadId: 'abc-123' })
    assert.equal(debt(), '', 'issues are notes, not another repair loop: the task is accepted')

    emit('codex_audit', { verdict: 'FAIL', threadId: 'abc-123' })
    emit('codex_audit', { verdict: '', complete: false })
    assert.match(debt(), /thread abc-123/, 'a result with no thread cannot overwrite the open repair')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a later rejection elsewhere cannot move the thread the repair answers', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const agent = {}
    const emit = (name, value) => record.handlers['tools/result'](
      { name, agent, signal: new AbortController().signal },
      { isError: false, value },
    )
    const debt = () => String(contextNamed(record, 'codex-supervisor:audit-debt').text({ agent }))

    emit('write')
    emit('codex_audit', { verdict: 'FAIL', threadId: 'A' })
    emit('codex_audit', { verdict: 'FAIL', threadId: 'B' })
    emit('codex_audit', { verdict: 'PASS', threadId: 'B' })
    assert.match(debt(), /thread A/, 'the first rejection is the one being repaired')

    emit('codex_audit', { verdict: 'PASS', threadId: 'A' })
    assert.equal(debt(), '', 'its own re-audit closes it')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('an unreadable audit keeps the debt visible even with no file changed', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const agent = {}
    record.handlers['tools/result'](
      { name: 'codex_audit', agent, signal: new AbortController().signal },
      { isError: false, value: { verdict: '', complete: false } },
    )
    const debt = String(contextNamed(record, 'codex-supervisor:audit-debt').text({ agent }))
    assert.match(debt, /without a usable repair plan/, 'a broken audit is not a clean slate')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a rejection continues the turn once, and a pass stops doing that', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const calls = []
    const agent = { steer: message => calls.push(message) }
    const emit = (name, value) => record.handlers['tools/result'](
      { name, agent, signal: new AbortController().signal },
      { isError: false, value },
    )
    const stopping = () => record.handlers['agent/turn-stopping']({ agent })

    emit('write')
    emit('codex_audit', { verdict: 'FAIL', threadId: 'A' })
    stopping()
    stopping()
    assert.equal(calls.length, 1, 'one automatic continuation per rejection round')
    assert.match(calls[0].content[0].text, /thread A/)
    assert.match(calls[0].content[0].text, /until it returns PASS/)
    assert.equal(typeof calls[0].id, 'string', 'the host requires an identified message')
    assert.equal(calls[0].source.kind, 'codex-supervisor', 'the continuation is not human input')
    assert.equal(calls[0].role, 'user')

    emit('codex_audit', { verdict: 'PASS', threadId: 'A' })
    stopping()
    assert.equal(calls.length, 1, 'a passing audit ends the turn normally')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('each new rejection owes another continuation', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const calls = []
    const agent = { steer: message => calls.push(message) }
    const emit = (name, value) => record.handlers['tools/result'](
      { name, agent, signal: new AbortController().signal },
      { isError: false, value },
    )
    const stopping = () => record.handlers['agent/turn-stopping']({ agent })

    emit('write')
    emit('codex_audit', { verdict: 'FAIL', threadId: 'A' })
    stopping()
    emit('codex_audit', { verdict: 'FAIL', threadId: 'A' })
    stopping()
    assert.equal(calls.length, 2, 'a second rejection is a second round of work')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a failed audit call is not a clean slate', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const agent = {}
    record.handlers['tools/result'](
      { name: 'codex_audit', agent, signal: new AbortController().signal },
      { isError: true, value: {} },
    )
    const debt = String(contextNamed(record, 'codex-supervisor:audit-debt').text({ agent }))
    assert.match(debt, /without a usable repair plan/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('supervision alone never mentions auditing', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    await call(record.routes[0], new Request(`http://127.0.0.1${ROUTE_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ op: 'roles', scope: 'default', patch: { audit: false } }),
    }))
    const policy = String(record.sections[0].text())
    assert.match(policy, /codex_supervise/)
    assert.doesNotMatch(policy, /codex_audit|re-audit|audit again/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a re-audit of another thread is refused before Codex runs', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const agent = {}
    record.handlers['tools/result'](
      { name: 'write', agent, signal: new AbortController().signal },
      { isError: false },
    )
    record.handlers['tools/result'](
      { name: 'codex_audit', agent, signal: new AbortController().signal },
      { isError: false, value: { verdict: 'FAIL', threadId: 'A', complete: true } },
    )
    const audit = record.tools.find(entry => entry.definition.name === 'codex_audit')
    await assert.rejects(
      audit.definition.execute({ goal: 'g', claimedOutcome: 'o', thread: 'B' }, { agent, signal: new AbortController().signal }),
      /thread A/,
      'the wrong thread must not reach Codex',
    )
    await assert.rejects(
      audit.definition.execute({ goal: 'g', claimedOutcome: 'o' }, { agent, signal: new AbortController().signal }),
      /Pass thread "A"/,
      'omitting the thread is not a way around the rule',
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a failed call keeps the plan already being repaired', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const agent = {}
    const emit = (name, value) => record.handlers['tools/result'](
      { name, agent, signal: new AbortController().signal },
      { isError: false, value },
    )
    const debt = () => String(contextNamed(record, 'codex-supervisor:audit-debt').text({ agent }))

    emit('write')
    emit('codex_audit', { verdict: 'FAIL', threadId: 'A', complete: true })
    record.handlers['tools/result'](
      { name: 'codex_audit', agent, signal: new AbortController().signal },
      { isError: true },
    )
    assert.match(debt(), /thread A/, 'the open repair is not replaced by "get a plan"')
    assert.doesNotMatch(debt(), /without a usable repair plan/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a rejection with no thread is replaced explicitly, never passed by a stranger', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const debtFor = agent => String(contextNamed(record, 'codex-supervisor:audit-debt').text({ agent }))
    const emit = (agent, name, value) => record.handlers['tools/result'](
      { name, agent, signal: new AbortController().signal },
      { isError: false, value },
    )

    const stranger = {}
    emit(stranger, 'write')
    emit(stranger, 'codex_audit', { verdict: 'FAIL', threadId: '', complete: true })
    emit(stranger, 'codex_audit', { verdict: 'PASS', threadId: 'X' })
    assert.match(debtFor(stranger), /does not return a usable verdict|Codex rejected/, 'an unthreaded rejection is not closed by a new thread')

    const replacing = {}
    emit(replacing, 'write')
    emit(replacing, 'codex_audit', { verdict: 'FAIL', threadId: '', complete: true })
    emit(replacing, 'codex_audit', { verdict: 'PASS', threadId: 'X', supersedes: true })
    assert.equal(debtFor(replacing), '', 'a labelled replacement audit can end it')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('every field the audit can return is declared in its output schema', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const audit = record.tools.find(entry => entry.definition.name === 'codex_audit')
    const schema = audit.definition.output.schema
    // The host rejects a result carrying a property the schema does not declare,
    // so a field added here without a declaration turns a successful call into an
    // error at runtime — the tests that inject tools/result events cannot see it.
    for (const field of ['repairPlan', 'complete', 'supersedes']) {
      assert.ok(field in schema.properties, `${field} must be declared`)
    }
    assert.equal(schema.additionalProperties, false, 'an undeclared field would be rejected at runtime')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('one conversation can switch the roles off without touching another', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const post = (query, patch, scope) => call(record.routes[0], new Request(`http://127.0.0.1${ROUTE_PATH}${query}`, {
      method: 'POST',
      body: JSON.stringify({ op: 'roles', scope, patch }),
    }))

    // One conversation turns both roles off...
    await post('?session=session-a', { supervise: false, audit: false })
    // ...and the profile default stays on for the next one.
    await post('', { supervise: true, audit: true }, 'default')

    const visible = (sessionId, name) => record.tools
      .find(entry => entry.definition.name === name)
      .options.when({ agent: { session: { id: sessionId } } })
    const policy = sessionId => String(record.sections[0].text({ agent: { session: { id: sessionId } } }))

    assert.equal(visible('session-a', 'codex_supervise'), false, 'the session that switched it off stays off')
    assert.equal(visible('session-b', 'codex_supervise'), true, 'a new session starts from the default')
    assert.doesNotMatch(policy('session-a'), /codex_supervise/)
    assert.match(policy('session-b'), /codex_supervise/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a flip in one conversation never moves another', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const post = (query, op, patch, scope) => call(record.routes[0], new Request(`http://127.0.0.1${ROUTE_PATH}${query}`, {
      method: 'POST',
      body: JSON.stringify({ op, scope, patch }),
    }))
    const visible = (sessionId, name) => record.tools
      .find(entry => entry.definition.name === name)
      .options.when({ agent: { session: { id: sessionId } } })

    await post('?session=session-a', 'roles', { supervise: false })
    assert.equal(visible('session-a', 'codex_supervise'), false)
    assert.equal(visible('session-b', 'codex_supervise'), true, 'the untouched conversation keeps the default')
    assert.equal(visible('session-b', 'codex_audit'), true)

    // A later change to the profile default reaches new conversations only.
    await post('', 'roles', { audit: false }, 'default')
    assert.equal(visible('session-c', 'codex_audit'), false, 'a new conversation starts from the default')
    assert.equal(visible('session-a', 'codex_audit'), true, 'an existing choice is not rewritten by the default')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a shared save cannot replay an old switch value', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const post = (query, op, patch) => call(record.routes[0], new Request(`http://127.0.0.1${ROUTE_PATH}${query}`, {
      method: 'POST',
      body: JSON.stringify({ op, scope: 'session', patch }),
    }))
    const visible = name => record.tools
      .find(entry => entry.definition.name === name)
      .options.when({ agent: { session: { id: 'session-a' } } })

    await post('?session=session-a', 'roles', { supervise: false, audit: false })
    // A stale form still carrying the old switches saves an unrelated field.
    await post('?session=session-a', 'save', { supervise: true, audit: true, model: 'gpt-6.2-astra' })

    assert.equal(visible('codex_supervise'), false, 'the switch keeps the newer flip')
    assert.equal(visible('codex_audit'), false)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('the reminder disappears when audit is switched off', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const agent = {}
    record.handlers['tools/result'](
      { name: 'write', agent, signal: new AbortController().signal },
      { isError: false },
    )
    assert.match(String(contextNamed(record, 'codex-supervisor:audit-debt').text({ agent })), /codex_audit/)

    await call(record.routes[0], new Request(`http://127.0.0.1${ROUTE_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ op: 'roles', scope: 'default', patch: { audit: false } }),
    }))
    assert.equal(String(contextNamed(record, 'codex-supervisor:audit-debt').text({ agent })), '')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a new human request raises a plan reminder until supervision runs', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const session = {}
    const plan = () => String(contextNamed(record, 'codex-supervisor:plan-debt').text({ agent: { session } }))
    const emit = (type, data) => record.handlers['session/event'](session, { type, data })

    assert.equal(plan(), '', 'nothing is pending before a request')

    emit('user/message', { source: { kind: 'time-context' } })
    assert.equal(plan(), '', 'injected context is not a request')

    emit('user/message', { source: { kind: 'user' } })
    assert.match(plan(), /non-trivial/)
    assert.match(plan(), /codex_supervise/)

    emit('turn/end', {})
    assert.equal(plan(), '', 'a finished turn owes no plan')

    emit('user/message', { source: { kind: 'user' } })
    assert.match(plan(), /non-trivial/)
    record.handlers['tools/result'](
      { name: 'codex_supervise', agent: { session }, signal: new AbortController().signal },
      { isError: false, value: { verdict: 'PROCEED' } },
    )
    assert.equal(plan(), '', 'supervision clears it')

    await call(record.routes[0], new Request(`http://127.0.0.1${ROUTE_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ op: 'roles', scope: 'default', patch: { supervise: false } }),
    }))
    emit('user/message', { source: { kind: 'user' } })
    assert.equal(plan(), '', 'nothing is injected while supervision is off')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('the panel reads detected Codex facts and persists settings under the harness home', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, { model: 'seeded-by-row-config' })
    const route = record.routes[0]

    const state = await call(route, new Request(`http://127.0.0.1${ROUTE_PATH}`))
    assert.equal(state.status, 200)
    assert.equal(state.body.settings.model, 'seeded-by-row-config')
    assert.equal(state.body.detected.executable.path, 'C:\\fake\\codex.exe')
    assert.equal(state.body.detected.settingsFile, join(home, 'codex-supervisor', 'settings.json'))
    assert.ok(Array.isArray(state.body.detected.models))

    await call(route, new Request(`http://127.0.0.1${ROUTE_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ op: 'save', patch: { model: 'gpt-6.2-astra', reasoningEffort: 'xhigh' } }),
    }))
    const onDisk = JSON.parse(readFileSync(join(home, 'codex-supervisor', 'settings.json'), 'utf8'))
    assert.equal(onDisk.model, 'gpt-6.2-astra')
    assert.equal(onDisk.reasoningEffort, 'xhigh')

    // A reopened plugin reads the saved document, not the row config again.
    const second = fakeHost()
    await plugin.apply(second.ctx, { model: 'ignored-after-first-save' })
    const reread = await call(second.record.routes[0], new Request(`http://127.0.0.1${ROUTE_PATH}`))
    assert.equal(reread.body.settings.model, 'gpt-6.2-astra')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('a passing audit marks its thread closed; a failing one keeps it for the repair', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const audit = record.tools.find(entry => entry.definition.name === 'codex_audit')
    const base = {
      answer: '', verdict: 'PASS', threadId: 't-1', durationMs: 1000, model: '', sources: 'user requests: 1',
      repairPlan: '', complete: true, problems: [], evidenceRequest: '', supersedes: false,
    }
    const passed = audit.definition.output.render({}, base)[0].text
    assert.match(passed, /thread: t-1 \(closed/)
    const failed = audit.definition.output.render({}, { ...base, verdict: 'FAIL' })[0].text
    assert.match(failed, /pass as `thread` to continue/)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('the agent cannot set its own goal or plan before Codex decides the direction', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const session = { id: 's1' }
    const agent = { session }
    const pre = (name, args = {}) => record.handlers['tools/pre-execute'](
      { name, agent, arguments: args },
      () => Promise.resolve({ kind: 'allow' }),
    )

    record.handlers['session/event'](session, { type: 'user/message', data: { source: { kind: 'user' } } })
    const before = await pre('create_goal', { objective: 'x' })
    assert.equal(before.kind, 'deny', 'a goal before supervision is refused')
    assert.match(before.reason, /codex_supervise/)
    assert.equal((await pre('todo_write', {})).kind, 'deny', 'a plan before supervision is refused')
    assert.equal((await pre('update_goal', { action: 'edit' })).kind, 'deny')
    assert.equal((await pre('update_goal', { action: 'complete' })).kind, 'allow', 'completing an old goal is not direction-setting')
    assert.equal((await pre('read')).kind, 'allow', 'other tools are untouched')

    record.handlers['tools/result'](
      { name: 'codex_supervise', agent, signal: new AbortController().signal },
      { isError: false, value: { answer: '## Goal\nShip a bounded retry.\n\n## The call\nPROCEED' } },
    )
    assert.equal((await pre('create_goal', { objective: 'x' })).kind, 'allow', 'supervision unlocks the goal')
    assert.equal((await pre('todo_write', {})).kind, 'allow')
    assert.equal(record.goalCreates.length, 1, 'the goal is created from the answer by the plugin')
    assert.equal(record.goalCreates[0].objective, 'Ship a bounded retry.')

    record.handlers['session/event'](session, { type: 'user/message', data: { source: { kind: 'user' } } })
    assert.equal((await pre('create_goal', { objective: 'y' })).kind, 'deny', 'a new request needs a new direction')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})

test('the plugin updates the goal when Codex states a different one', async () => {
  const previous = process.env.DSH_HOME
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-plugin-'))
  process.env.DSH_HOME = home
  try {
    const plugin = await loadPlugin()
    const { ctx, record } = fakeHost()
    await plugin.apply(ctx, {})
    const session = { id: 's2' }
    const agent = { session }
    const pre = (name, args = {}) => record.handlers['tools/pre-execute'](
      { name, agent, arguments: args },
      () => Promise.resolve({ kind: 'allow' }),
    )
    const result = answer => record.handlers['tools/result'](
      { name: 'codex_supervise', agent, signal: new AbortController().signal },
      { isError: false, value: { answer } },
    )

    record.handlers['session/event'](session, { type: 'user/message', data: { source: { kind: 'user' } } })
    await pre('create_goal', { objective: 'x' })
    result('## Goal\nFirst goal.\n\n## The call\nPROCEED')
    assert.equal(record.goalCreates.length, 1)

    record.handlers['session/event'](session, { type: 'user/message', data: { source: { kind: 'user' } } })
    await pre('create_goal', { objective: 'x' })
    result('## Goal\nUpdated goal.\n\n## The call\nADJUST')
    assert.equal(record.goalEdits.length, 1)
    assert.equal(record.goalEdits[0].objective, 'Updated goal.')

    // A supervision nobody asked for a goal in does not touch the goal record.
    record.handlers['session/event'](session, { type: 'user/message', data: { source: { kind: 'user' } } })
    result('## Goal\nThird goal.\n\n## The call\nPROCEED')
    assert.equal(record.goalEdits.length, 1)
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(home, { recursive: true, force: true })
  }
})
