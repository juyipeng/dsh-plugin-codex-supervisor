/**
 * Read the Codex CLI's own configuration so the panel can offer real choices.
 *
 * Codex owns the model list and the reasoning levels each model accepts, and it
 * already names its default model and effort. The panel inherits all three
 * instead of guessing: a dropdown built from a hard-coded list would offer
 * models the configured provider does not serve.
 * @module codex-supervisor/lib/catalog
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'

/** Reasoning levels offered when a model's own catalog entry is unavailable. */
export const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']

/** Catalog file read when the configuration does not name one. */
const DEFAULT_CATALOG = 'cc-switch-model-catalog.json'

/** Fallback catalog file shipped by other Codex front ends. */
const ALTERNATE_CATALOG = 'models.json'

/**
 * Resolve the Codex home directory.
 * @returns {string} absolute Codex home.
 */
export function resolveCodexHome() {
  const configured = process.env.CODEX_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  return join(homedir(), '.codex')
}

/**
 * Read one quoted TOML string assignment from the root table.
 * @param {string} line - source line.
 * @param {string} key - root key to read.
 * @returns {string|undefined} the value.
 */
function rootString(line, key) {
  const match = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(line)
  if (match === null) return undefined
  return match[1] ?? match[2]
}

/**
 * Read the root-table settings this plugin cares about from a Codex config.
 *
 * Only the root table is scanned: a `[model_providers.x]` or `[projects.'…']`
 * table carries unrelated `model`-shaped keys that must not win.
 * @param {string} text - `config.toml` contents.
 * @returns {{model: string, reasoningEffort: string, modelCatalog: string}} root values, empty when absent.
 */
export function parseCodexConfig(text) {
  const found = { model: '', reasoningEffort: '', modelCatalog: '' }
  for (const line of String(text).split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) break
    found.model ||= rootString(line, 'model') ?? ''
    found.reasoningEffort ||= rootString(line, 'model_reasoning_effort') ?? ''
    found.modelCatalog ||= rootString(line, 'model_catalog_json') ?? ''
  }
  return found
}

/**
 * Normalize one catalog model entry.
 * @param {unknown} raw - catalog entry.
 * @returns {{slug: string, displayName: string, defaultEffort: string, efforts: string[]}|undefined} the model, or undefined when unusable.
 */
function toModel(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  const slug = typeof raw.slug === 'string' ? raw.slug.trim() : ''
  if (slug === '') return undefined
  const efforts = Array.isArray(raw.supported_reasoning_levels)
    ? [...new Set(raw.supported_reasoning_levels
      .map(level => (level !== null && typeof level === 'object' && typeof level.effort === 'string' ? level.effort.trim() : ''))
      .filter(effort => effort !== ''))]
    : []
  return {
    slug,
    displayName: typeof raw.display_name === 'string' && raw.display_name !== '' ? raw.display_name : slug,
    defaultEffort: typeof raw.default_reasoning_level === 'string' ? raw.default_reasoning_level : '',
    efforts,
  }
}

/**
 * Parse a Codex model catalog.
 * @param {string} text - catalog JSON.
 * @returns {Array<{slug: string, displayName: string, defaultEffort: string, efforts: string[]}>} models in file order, deduplicated by slug.
 */
export function parseCatalog(text) {
  let document
  try {
    document = JSON.parse(text)
  } catch {
    return []
  }
  const entries = Array.isArray(document?.models) ? document.models : []
  const models = []
  const seen = new Set()
  for (const entry of entries) {
    const model = toModel(entry)
    if (model === undefined || seen.has(model.slug)) continue
    seen.add(model.slug)
    models.push(model)
  }
  return models
}

/**
 * Read a file, returning undefined when it is absent or unreadable.
 * @param {string} path - file to read.
 * @returns {Promise<string|undefined>} file contents.
 */
async function readIfPresent(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Detect the configured model, effort and available models.
 *
 * Every field degrades independently: a profile with no catalog still gets its
 * configured model, and a profile with no configuration still gets a usable form.
 * @param {string} [home] - Codex home directory.
 * @returns {Promise<{model: string, effort: string, models: Array<object>, source: 'catalog'|'config'}>} detected facts.
 */
export async function detectCodexModels(home = resolveCodexHome()) {
  const configured = parseCodexConfig(await readIfPresent(join(home, 'config.toml')) ?? '')
  const candidates = []
  if (configured.modelCatalog !== '') {
    candidates.push(isAbsolute(configured.modelCatalog) ? configured.modelCatalog : join(home, configured.modelCatalog))
  }
  candidates.push(join(home, DEFAULT_CATALOG), join(home, ALTERNATE_CATALOG))
  let models = []
  let source = 'config'
  for (const candidate of candidates) {
    const text = await readIfPresent(candidate)
    if (text === undefined) continue
    const parsed = parseCatalog(text)
    if (parsed.length === 0) continue
    models = parsed
    source = 'catalog'
    break
  }
  if (configured.model !== '' && !models.some(model => model.slug === configured.model)) {
    models = [{
      slug: configured.model,
      displayName: configured.model,
      defaultEffort: configured.reasoningEffort,
      efforts: FALLBACK_EFFORTS,
    }, ...models]
  }
  return {
    model: configured.model,
    effort: configured.reasoningEffort,
    models,
    source,
  }
}

/**
 * The reasoning levels one model accepts.
 * @param {Array<{slug: string, efforts: string[]}>} models - detected models.
 * @param {string} slug - model to look up.
 * @returns {string[]} accepted efforts.
 */
export function effortsFor(models, slug) {
  const model = models.find(entry => entry.slug === slug)
  return model !== undefined && model.efforts.length > 0 ? model.efforts : FALLBACK_EFFORTS
}
