import test from 'node:test'
import assert from 'node:assert/strict'
import { ROUTE_PATH, createPanelRoute } from '../lib/panel-route.js'

/**
 * A settings store stand-in that keeps state in memory.
 * @param {object} initial - starting settings.
 * @returns {object} the store.
 */
function makeStore(initial) {
  let current = { ...initial }
  return {
    current: () => ({ ...current }),
    async save(patch) {
      current = { ...current, ...(patch ?? {}) }
      return { ...current }
    },
  }
}

/**
 * Build a handler over one store.
 * @param {object} [options] - overrides.
 * @returns {Function} the route handler.
 */
function handler(options = {}) {
  const store = options.store ?? makeStore({ enabled: true, model: '' })
  return createPanelRoute({
    store,
    detect: options.detect ?? (async settings => ({ model: 'gpt-6.2-sol', effort: 'high', models: [], executable: { path: 'C:\\codex.exe' }, echo: settings.enabled })),
  })
}

test('GET reports the current settings with detected facts', async () => {
  const response = await handler()(new Request(`http://127.0.0.1${ROUTE_PATH}`))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.ok, true)
  assert.equal(body.settings.enabled, true)
  assert.equal(body.detected.model, 'gpt-6.2-sol')
  assert.equal(body.detected.echo, true)
})

test('POST save merges the patch and answers with the new state', async () => {
  const response = await handler()(new Request(`http://127.0.0.1${ROUTE_PATH}`, {
    method: 'POST',
    body: JSON.stringify({ op: 'save', patch: { enabled: false, model: 'gpt-6.2-astra' } }),
  }))
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.equal(body.settings.enabled, false)
  assert.equal(body.settings.model, 'gpt-6.2-astra')
  assert.equal(body.detected.echo, false)
})

test('an empty POST body is rejected rather than treated as a save', async () => {
  const response = await handler()(new Request(`http://127.0.0.1${ROUTE_PATH}`, { method: 'POST', body: '' }))
  assert.equal(response.status, 400)
  assert.equal((await response.json()).code, 'UNKNOWN_OP')
})

test('unknown operations, bad JSON, and wrong methods are refused', async () => {
  const post = handler()
  const unknown = await post(new Request(`http://127.0.0.1${ROUTE_PATH}`, { method: 'POST', body: JSON.stringify({ op: 'delete' }) }))
  assert.equal(unknown.status, 400)
  assert.equal((await unknown.json()).code, 'UNKNOWN_OP')

  const bad = await post(new Request(`http://127.0.0.1${ROUTE_PATH}`, { method: 'POST', body: '{ not json' }))
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).code, 'BAD_REQUEST')

  const wrong = await post(new Request(`http://127.0.0.1${ROUTE_PATH}`, { method: 'PUT' }))
  assert.equal(wrong.status, 405)
})

test('an oversized body is refused before it is parsed', async () => {
  const response = await handler()(new Request(`http://127.0.0.1${ROUTE_PATH}`, {
    method: 'POST',
    body: 'x'.repeat(70_000),
  }))
  assert.equal(response.status, 413)
  assert.equal((await response.json()).code, 'BODY_TOO_LARGE')
})

test('a detection failure is reported instead of crashing the handler', async () => {
  const response = await handler({ detect: async () => { throw new Error('no codex') } })(
    new Request(`http://127.0.0.1${ROUTE_PATH}`),
  )
  assert.equal(response.status, 500)
  const body = await response.json()
  assert.equal(body.ok, false)
  assert.match(body.message, /no codex/)
})

test('responses are never cached', async () => {
  const response = await handler()(new Request(`http://127.0.0.1${ROUTE_PATH}`))
  assert.equal(response.headers.get('cache-control'), 'no-store')
})
