/**
 * Durable settings for the Codex advisor.
 *
 * The panel owns these values, so they live in one small JSON document under the
 * harness home rather than in the profile patch: a toggle must take effect on the
 * next tool call, and a patch edit would restart the plugin. Row config still
 * supplies the defaults of a profile that has never opened the panel.
 * @module codex-supervisor/lib/settings
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Defaults for every setting, used before the panel is touched. */
export const DEFAULTS = {
  /** Whether the working agent may ask Codex to supervise its work. */
  supervise: true,
  /** Whether the working agent may ask Codex to audit finished work. */
  audit: true,
  /** Model override; empty follows the Codex CLI's own configuration. */
  model: '',
  /** Reasoning effort override; empty follows the Codex CLI's own configuration. */
  reasoningEffort: '',
  /** Explicit Codex executable; empty detects it on PATH. */
  executable: '',
  /** Deadline for one consultation; an audit that reads the repository can take minutes. */
  timeoutMs: 600_000,
}

/**
 * Resolve the harness home directory.
 * @returns {string} absolute harness home.
 */
export function resolveHarnessHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') return configured.trim()
  return join(homedir(), '.dsh')
}

/**
 * Clamp a numeric setting into its accepted band.
 * @param {unknown} value - candidate.
 * @param {number} fallback - value used when the candidate is unusable.
 * @param {number} min - lowest accepted value.
 * @param {number} max - highest accepted value.
 * @returns {number} the clamped value.
 */
function clamp(value, fallback, min, max) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(Math.max(Math.floor(value), min), max)
}

/**
 * Normalize one candidate settings object onto the defaults.
 *
 * Unknown keys are dropped: the document is written by this plugin alone, and a
 * stray key would otherwise survive forever.
 * @param {unknown} raw - candidate settings.
 * @param {typeof DEFAULTS} [defaults] - values for absent fields.
 * @returns {typeof DEFAULTS} complete settings.
 */
export function normalizeSettings(raw, defaults = DEFAULTS) {
  const settings = { ...defaults }
  if (raw === null || typeof raw !== 'object') return settings
  for (const key of ['model', 'reasoningEffort', 'executable']) {
    const value = raw[key]
    if (typeof value === 'string') settings[key] = value.trim()
  }
  for (const key of ['supervise', 'audit']) {
    const value = raw[key]
    if (typeof value === 'boolean') settings[key] = value
  }
  settings.timeoutMs = clamp(raw.timeoutMs, settings.timeoutMs, 5_000, 1_800_000)
  return settings
}

/** Most remembered session choices; the oldest is dropped beyond this. */
const MAX_SESSIONS = 500

/**
 * Per-session role switches.
 *
 * One conversation may want supervision while another does not, so the two
 * switches are remembered per session instead of globally. A session that has
 * never been changed follows the global value, which is the last choice made
 * anywhere — a new conversation therefore starts the way the previous one was
 * left, and only that conversation changes when you flip its switch.
 */
export class SessionRoleStore {
  /** @type {Map<string, {supervise?: boolean, audit?: boolean}>} */
  #map = new Map()
  /** @type {string} */
  #file

  /**
   * @param {string} dataDir - directory holding the document.
   */
  constructor(dataDir) {
    this.#file = join(dataDir, 'sessions.json')
  }

  /** Absolute path of the session document. */
  get file() {
    return this.#file
  }

  /**
   * Read the document, ignoring anything unrecognizable.
   * @returns {Promise<void>} resolves once loaded.
   */
  async load() {
    let raw
    try {
      raw = JSON.parse(await readFile(this.#file, 'utf8'))
    } catch {
      return
    }
    const sessions = raw !== null && typeof raw === 'object' ? raw.sessions : undefined
    if (sessions === null || typeof sessions !== 'object') return
    for (const [id, value] of Object.entries(sessions)) {
      const roles = {}
      if (typeof value?.supervise === 'boolean') roles.supervise = value.supervise
      if (typeof value?.audit === 'boolean') roles.audit = value.audit
      if (Object.keys(roles).length > 0) this.#map.set(id, roles)
    }
  }

  /**
   * The choices stored for one session, if any.
   * @param {string|undefined} sessionId - the session.
   * @returns {{supervise?: boolean, audit?: boolean}|null} stored choices or null.
   */
  get(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return null
    return this.#map.get(sessionId) ?? null
  }

  /**
   * Resolve the settings that apply to one session.
   * @param {string|undefined} sessionId - the session.
   * @param {typeof DEFAULTS} global - profile-wide settings.
   * @returns {typeof DEFAULTS} settings for this session.
   */
  resolve(sessionId, global) {
    const override = this.get(sessionId)
    return override === null ? { ...global } : { ...global, ...override }
  }

  /**
   * Store the switches for one session.
   * @param {string} sessionId - the session to change.
   * @param {{supervise?: unknown, audit?: unknown}} patch - candidate switches.
   * @returns {Promise<{supervise?: boolean, audit?: boolean}>} stored choices.
   */
  async save(sessionId, patch) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error('a session id is required to change a per-session switch')
    }
    const next = { ...(this.#map.get(sessionId) ?? {}) }
    for (const key of ['supervise', 'audit']) {
      if (typeof patch?.[key] === 'boolean') next[key] = patch[key]
    }
    // Re-insert so the map's order is least-recently-written first.
    this.#map.delete(sessionId)
    this.#map.set(sessionId, next)
    while (this.#map.size > MAX_SESSIONS) {
      const oldest = this.#map.keys().next()
      if (oldest.done === true) break
      this.#map.delete(oldest.value)
    }
    await this.#persist()
    return next
  }

  /** Write the document atomically. @returns {Promise<void>} */
  async #persist() {
    const text = `${JSON.stringify({ version: 1, sessions: Object.fromEntries(this.#map) }, null, 2)}\n`
    await mkdir(dirname(this.#file), { recursive: true })
    const temporary = `${this.#file}.${process.pid}.tmp`
    await writeFile(temporary, text, 'utf8')
    await rename(temporary, this.#file)
  }
}

/** One settings document on disk, with a synchronous in-memory view. */
export class SettingsStore {
  /** @type {typeof DEFAULTS} */
  #settings
  /** @type {string} */
  #file
  /** @type {Promise<void>|undefined} */
  #pending

  /**
   * @param {string} dataDir - directory holding the document.
   * @param {typeof DEFAULTS} [defaults] - values used before the first save.
   */
  constructor(dataDir, defaults = DEFAULTS) {
    this.#file = join(dataDir, 'settings.json')
    this.#settings = { ...defaults }
  }

  /** Absolute path of the settings document. */
  get file() {
    return this.#file
  }

  /**
   * Read the document, falling back to the defaults when it is absent or unreadable.
   * @returns {Promise<typeof DEFAULTS>} the loaded settings.
   */
  async load() {
    let raw
    try {
      raw = JSON.parse(await readFile(this.#file, 'utf8'))
    } catch {
      return this.current()
    }
    this.#settings = normalizeSettings(raw, this.#settings)
    return this.current()
  }

  /**
   * The accepted settings, without touching the disk.
   * @returns {typeof DEFAULTS} current settings.
   */
  current() {
    return { ...this.#settings }
  }

  /**
   * Merge one patch and persist the result.
   *
   * Writes are serialized so two panel saves cannot interleave, and each one
   * replaces the document atomically: a crash mid-write leaves the previous
   * settings rather than a truncated file.
   * @param {unknown} patch - candidate fields.
   * @returns {Promise<typeof DEFAULTS>} the saved settings.
   */
  async save(patch) {
    const previous = this.#pending
    const run = async () => {
      // Merge against the state the queue left behind, not the one this caller
      // saw: two panel writes must both survive, in their submission order.
      if (previous !== undefined) await previous
      const next = normalizeSettings({ ...this.#settings, ...(patch ?? {}) }, this.#settings)
      const text = `${JSON.stringify(next, null, 2)}\n`
      await mkdir(dirname(this.#file), { recursive: true })
      const temporary = `${this.#file}.${process.pid}.tmp`
      await writeFile(temporary, text, 'utf8')
      await rename(temporary, this.#file)
      this.#settings = next
      return this.current()
    }
    const operation = run()
    this.#pending = operation.catch(() => {})
    return await operation
  }
}
