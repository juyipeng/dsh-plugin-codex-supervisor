import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/**
 * A React stand-in: the client module only needs element creation at load time,
 * so the hooks are inert until a real renderer mounts a component.
 */
const reactStub = {
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children }
  },
  Fragment: Symbol('Fragment'),
  useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  useEffect: () => {},
  useRef: () => ({ current: null }),
  useId: () => ':r0:',
}

/** Loaded module spec, captured from the browser module loader. */
const loaded = []

globalThis.window = {
  __ModuleLoader__: {
    load(spec) {
      loaded.push(spec)
    },
  },
}

const module = await import('../client.js')

/**
 * The React stand-in, handed to the factory as `require('react')`.
 * @param {string} name - requested module.
 * @returns {object} the module.
 */
function requireStub(name) {
  if (name === 'react') return reactStub
  throw new Error(`unexpected require("${name}") in the client factory`)
}

/**
 * A client context that records every registration.
 * @returns {object} the context and its records.
 */
function fakeClient() {
  const record = { slots: [], dictionaries: [] }
  const ctx = {
    inject(deps, callback) {
      callback({
        locale: {
          register(namespace, dictionaries) {
            record.dictionaries.push({ namespace, dictionaries })
            return () => {}
          },
        },
        effect(factory) {
          const disposer = factory()
          return () => { if (typeof disposer === 'function') disposer() }
        },
      })
    },
    slots: {
      inject(name, factory) {
        factory()
      },
      register(options, component) {
        record.slots.push({ options, component })
        return () => {}
      },
    },
  }
  return { ctx, record }
}

test('the client module registers itself under the package name', () => {
  assert.equal(loaded.length, 1)
  assert.equal(loaded[0].id, 'dsh-plugin-codex-supervisor')
  assert.equal(typeof loaded[0].factory, 'function')
  assert.equal(typeof module, 'object', 'importing the module only loads the bundle face')
})

test('the panel keeps no save or discard control', () => {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  // Every control writes itself, so a Save button would only ask the user to
  // confirm what already happened. This guards against it creeping back with
  // its translations, styles and helpers.
  assert.doesNotMatch(source, /'save':/)
  assert.doesNotMatch(source, /'revert':/)
  assert.doesNotMatch(source, /cxa-button/)
  assert.doesNotMatch(source, /formActions/)
})

test('the chip sits in the composer toolbar beside the input box', () => {
  const plugin = loaded[0].factory(requireStub)
  const { ctx, record } = fakeClient()
  plugin.apply(ctx)

  const toolbar = record.slots.find(entry => entry.options.name === 'conversation.input.left')
  assert.ok(toolbar !== undefined, 'the composer toolbar seat must be registered')
  assert.equal(toolbar.options.id, 'codex-supervisor')
  assert.equal(toolbar.options.locale, 'codexAdvisor')
  assert.equal(typeof toolbar.component, 'function', 'the chip component is registered')
  assert.equal(typeof toolbar.component({ t: key => key, sessionId: 'session-1' }), 'object', 'the wrapper renders for the injected session')
})

test('the same form is offered on the bundle page and the row page', () => {
  const plugin = loaded[0].factory(requireStub)
  const { ctx, record } = fakeClient()
  plugin.apply(ctx)

  const bundle = record.slots.find(entry => entry.options.name === 'plugins.bundle.config')
  const row = record.slots.find(entry => entry.options.name === 'plugins.row.config')
  assert.equal(bundle.options.key, 'dsh-plugin-codex-supervisor')
  assert.equal(row.options.key, 'dsh-plugin-codex-supervisor#codex-supervisor')
  assert.equal(bundle.component.name, 'SettingsCard')
  assert.equal(row.component.name, 'SettingsCard')
})

test('the composer chip states its function and carries no glyph or letter badges', () => {
  const plugin = loaded[0].factory(requireStub)
  const { ctx, record } = fakeClient()
  plugin.apply(ctx)
  const entry = record.slots.find(item => item.options.name === 'conversation.input.left')

  const classes = []
  const texts = []
  const types = []
  const paths = []
  const walk = node => {
    if (node === null || node === undefined) return
    if (typeof node === 'string') { texts.push(node); return }
    if (typeof node !== 'object') return
    types.push(node.type)
    if (typeof node.props?.className === 'string') classes.push(node.props.className)
    if (typeof node.props?.d === 'string') paths.push(node.props.d)
    for (const child of node.children ?? []) walk(child)
  }
  walk(entry.component({ t: key => (key === 'chip.label' ? 'Codex Supervisor' : key) }))

  assert.ok(texts.includes('Codex Supervisor'), 'the visible label names the function')
  assert.equal(classes.some(name => name.includes('cxa-chip-icon')), false, 'no decorative glyph')
  assert.equal(classes.some(name => name.includes('cxa-pip')), false, 'no letter badges')
  assert.equal(types.includes('rect'), false, 'the old two-square mark is gone')
  assert.ok(classes.includes('cxa-chip-chevron'), 'the chevron marks it expandable')
  assert.ok(paths.some(d => d.startsWith('M2 3.6')), 'the chevron is actually drawn')
})

test('the dictionaries cover both languages and every visible label', () => {
  const plugin = loaded[0].factory(requireStub)
  const { ctx, record } = fakeClient()
  plugin.apply(ctx)

  assert.equal(record.dictionaries.length, 1)
  const { namespace, dictionaries } = record.dictionaries[0]
  assert.equal(namespace, 'codexAdvisor')
  assert.deepEqual(Object.keys(dictionaries).sort(), ['en', 'zh'])
  const required = ['chip.label', 'supervise.label', 'audit.label', 'model.label', 'effort.label', 'saved']
  for (const key of required) {
    assert.equal(typeof dictionaries.en[key], 'string', `en is missing ${key}`)
    assert.equal(typeof dictionaries.zh[key], 'string', `zh is missing ${key}`)
    assert.notEqual(dictionaries.en[key], '', `en ${key} is empty`)
  }
})
