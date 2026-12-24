/**
 * Remember how much of the session log a Codex thread has already been shown.
 *
 * A resumed Codex thread keeps its earlier conversation, so a re-audit only has
 * to carry what changed since the last reply. That is what makes re-audit cheap.
 * Without this record the plugin would resend the whole prompt and pay for it
 * again every round.
 * @module codex-supervisor/lib/threads
 */
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'

/** @typedef {{role: string, requests: number, calls: number, results: number, at: number}} Seen */

export class ThreadStore {
  /**
   * @param {string} path - JSON file that persists the per-thread state.
   */
  constructor(path) {
    this.path = path
    /** @type {Record<string, Seen>} */
    this.rows = {}
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      if (parsed !== null && typeof parsed === 'object') this.rows = parsed
    } catch {
      this.rows = {}
    }
  }

  /**
   * @param {string} threadId - the Codex thread.
   * @returns {Seen|undefined} what that thread has been shown.
   */
  get(threadId) {
    return this.rows[threadId]
  }

  /**
   * Record what a thread has now been shown.
   * @param {string} threadId - the Codex thread.
   * @param {Seen} seen - counts from the session log.
   * @returns {void}
   */
  record(threadId, seen) {
    if (typeof threadId !== 'string' || threadId === '') return
    this.rows[threadId] = seen
    try {
      mkdirSync(dirname(this.path), { recursive: true })
      const temporary = `${this.path}.tmp`
      writeFileSync(temporary, JSON.stringify(this.rows), 'utf8')
      renameSync(temporary, this.path)
    } catch {
      // A failed bookkeeping write only costs the next resume its shortcut.
    }
  }
}

/**
 * Work out what the thread has not seen yet.
 *
 * A log that shrank (compaction, fork) cannot be diffed by count, so it is
 * reported as unknown and the caller sends the full record instead of a
 * misleading partial one.
 * @param {Seen|undefined} prior - what the thread was shown last time.
 * @param {{requests: string[], calls: string[], results: string[]}} transcript - the log now.
 * @returns {{requests: string[], calls: string[], results: string[]}|undefined} the new items.
 */
export function unseenSince(prior, transcript) {
  if (prior === undefined) return undefined
  if (
    transcript.requests.length < prior.requests
    || transcript.calls.length < prior.calls
    || transcript.results.length < prior.results
  ) {
    return undefined
  }
  return {
    requests: transcript.requests.slice(prior.requests),
    calls: transcript.calls.slice(prior.calls),
    results: transcript.results.slice(prior.results),
  }
}
