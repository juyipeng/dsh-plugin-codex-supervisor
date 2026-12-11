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

/**
 * Per-session role switches.
 *
 * One conversation may want supervision while another does not, so the two
 * switches are stored per session as a complete pair. A conversation acquires
 * its pair the first time it is seen: from then on it keeps it, and a later
 * change to the profile default reaches only conversations that did not exist
 * yet. That is what makes a switch stay where the user put it.
 */
export class SessionRoleStore {
  /** @type {Map<string, {supervise: boolean, audit: boolean}>} */
  #map = new Map()
  /** @type {string} */
  #file
  /** @type {Promise<void>|undefined} */
  #pending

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
   *
   * An entry written by an older version may hold only one switch; the missing
   * one is left out here and filled from the default the first time it is read.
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
   * Store both switches for one session.
   *
   * The pair is completed from the resolved settings, so a session that flips
   * one switch keeps its answer to the other one even if the profile default
   * changes afterwards.
   * @param {string} sessionId - the session to change.
   * @param {{supervise?: unknown, audit?: unknown}} patch - candidate switches.
   * @param {typeof DEFAULTS} global - profile-wide settings used to complete the pair.
   * @returns {Promise<{supervise: boolean, audit: boolean}>} stored choices.
   */
  async save(sessionId, patch, global = DEFAULTS) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      throw new Error('a session id is required to change a per-session switch')
    }
    const previous = this.#pending
    const run = async () => {
      if (previous !== undefined) await previous
      const resolved = this.resolve(sessionId, global)
      const next = {
        supervise: typeof patch?.supervise === 'boolean' ? patch.supervise : resolved.supervise,
        audit: typeof patch?.audit === 'boolean' ? patch.audit : resolved.audit,
      }
      const candidate = new Map(this.#map)
      candidate.delete(sessionId)
      candidate.set(sessionId, next)
      await this.#write(candidate)
      // Publish only what reached the disk: a failed write must leave the last
      // accepted state answerable.
      this.#map = candidate
      return next
    }
    const operation = run()
    this.#pending = operation.catch(() => {})
    return await operation
  }

  /**
   * Give a conversation its pair the first time it is seen.
   *
   * Without this a conversation with no record would follow the profile default
   * forever, so editing the default later would move a conversation that was
   * already open — and an older record holding only one switch would drift on
   * the other one. Calling it repeatedly is a no-op once the pair is complete.
   * @param {string|undefined} sessionId - the session.
   * @param {typeof DEFAULTS} global - profile-wide settings.
   * @returns {Promise<void>} resolves when the pair is stored or already was.
   */
  async ensure(sessionId, global) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const existing = this.#map.get(sessionId)
    if (typeof existing?.supervise === 'boolean' && typeof existing?.audit === 'boolean') return
    await this.save(sessionId, {}, global)
  }

  /**
   * Write one candidate map atomically.
   * @param {Map<string, object>} map - the state to persist.
   * @returns {Promise<void>}
   */
  async #write(map) {
    await mkdir(dirname(this.#file), { recursive: true })
    const text = `${JSON.stringify({ version: 2, sessions: Object.fromEntries(map) }, null, 2)}\n`
    const temporary = `${this.#file}.${process.pid}.${Date.now()}.tmp`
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
