import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  FALLBACK_EFFORTS, detectCodexModels, effortsFor, parseCatalog, parseCodexConfig, resolveCodexHome,
} from '../lib/catalog.js'

const CONFIG = `model_provider = "custom"
model = "gpt-6.2-sol"
model_reasoning_effort = "high"
model_catalog_json = "cc-switch-model-catalog.json"

[model_providers.custom]
name = "custom"
model = "should-not-win"
wire_api = "responses"

[projects.'e:\\code\\x']
trust_level = "trusted"
`

const CATALOG = JSON.stringify({
  models: [
    {
      slug: 'gpt-6.2-sol',
      display_name: 'gpt-6.2-sol',
      default_reasoning_level: 'high',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }],
    },
    { slug: 'gpt-6.2-sol', display_name: 'duplicate', supported_reasoning_levels: [] },
    { slug: 'gpt-6.2-astra', display_name: 'Astra', default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] },
    { display_name: 'no slug' },
  ],
})

test('parseCodexConfig reads only the root table', () => {
  assert.deepEqual(parseCodexConfig(CONFIG), {
    model: 'gpt-6.2-sol',
    reasoningEffort: 'high',
    modelCatalog: 'cc-switch-model-catalog.json',
  })
})

test('parseCodexConfig tolerates an empty or partial file', () => {
  assert.deepEqual(parseCodexConfig(''), { model: '', reasoningEffort: '', modelCatalog: '' })
  assert.equal(parseCodexConfig('model = \'single-quoted\'').model, 'single-quoted')
  assert.equal(parseCodexConfig('# model = "commented"\n').model, '')
})

test('parseCatalog keeps usable models, deduplicates, and reads efforts', () => {
  const models = parseCatalog(CATALOG)
  assert.deepEqual(models.map(model => model.slug), ['gpt-6.2-sol', 'gpt-6.2-astra'])
  assert.deepEqual(models[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max'])
  assert.equal(models[0].defaultEffort, 'high')
  assert.deepEqual(models[1].efforts, ['medium', 'high'])
  assert.deepEqual(parseCatalog('not json'), [])
  assert.deepEqual(parseCatalog('{"models":[]}'), [])
})

test('detectCodexModels pairs the configured model with its catalog', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-home-'))
  try {
    writeFileSync(join(home, 'config.toml'), CONFIG)
    writeFileSync(join(home, 'cc-switch-model-catalog.json'), CATALOG)
    const detected = await detectCodexModels(home)
    assert.equal(detected.model, 'gpt-6.2-sol')
    assert.equal(detected.effort, 'high')
    assert.equal(detected.source, 'catalog')
    assert.deepEqual(detected.models.map(model => model.slug), ['gpt-6.2-sol', 'gpt-6.2-astra'])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a missing catalog still yields the configured model', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-home-'))
  try {
    writeFileSync(join(home, 'config.toml'), 'model = "only-model"\nmodel_reasoning_effort = "medium"\n')
    const detected = await detectCodexModels(home)
    assert.equal(detected.model, 'only-model')
    assert.equal(detected.source, 'config')
    assert.deepEqual(detected.models.map(model => model.slug), ['only-model'])
    assert.deepEqual(detected.models[0].efforts, FALLBACK_EFFORTS)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('an empty Codex home yields no models but does not throw', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-home-'))
  try {
    const detected = await detectCodexModels(home)
    assert.equal(detected.model, '')
    assert.deepEqual(detected.models, [])
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the configured catalog path may be absolute', async () => {
  const home = mkdtempSync(join(tmpdir(), 'codex-supervisor-home-'))
  const elsewhere = mkdtempSync(join(tmpdir(), 'codex-supervisor-catalog-'))
  try {
    const catalogPath = join(elsewhere, 'catalog.json')
    writeFileSync(catalogPath, CATALOG)
    writeFileSync(join(home, 'config.toml'), `model = "gpt-6.2-astra"\nmodel_catalog_json = ${JSON.stringify(catalogPath.replaceAll('\\', '/'))}\n`)
    const detected = await detectCodexModels(home)
    assert.equal(detected.source, 'catalog')
    assert.deepEqual(detected.models.map(model => model.slug), ['gpt-6.2-sol', 'gpt-6.2-astra'])
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(elsewhere, { recursive: true, force: true })
  }
})

test('effortsFor follows the chosen model and falls back sensibly', () => {
  const models = parseCatalog(CATALOG)
  assert.deepEqual(effortsFor(models, 'gpt-6.2-astra'), ['medium', 'high'])
  assert.deepEqual(effortsFor(models, 'unknown'), FALLBACK_EFFORTS)
  assert.deepEqual(effortsFor([], 'anything'), FALLBACK_EFFORTS)
})

test('the Codex home honors CODEX_HOME', () => {
  const previous = process.env.CODEX_HOME
  try {
    process.env.CODEX_HOME = 'D:\\codex-home'
    assert.equal(resolveCodexHome(), 'D:\\codex-home')
    delete process.env.CODEX_HOME
    assert.match(resolveCodexHome(), /\.codex$/)
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  }
})
