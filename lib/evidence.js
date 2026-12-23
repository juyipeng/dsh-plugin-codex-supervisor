/**
 * Evidence the harness collects itself, and the provenance labels that keep it
 * distinct from what the working agent believes.
 *
 * The previous design let the calling agent write the whole brief, which made an
 * "independent" judgment depend on the same beliefs under test. The fix is
 * structural: the plugin reads the original human requests out of the session
 * log, records what actually ran, and reads the workspace state from git. The
 * agent may add evidence, but it cannot replace these sources.
 * @module codex-supervisor/lib/evidence
 */

import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

/** Per-item caps that keep one consult's evidence bounded. */
export const LIMITS = {
  requestChars: 2_600,
  requests: 100,
  requestBudget: 6_000,
  resultBudget: 6_000,
  callBudget: 3_000,
  claimChars: 3_000,
  calls: 100,
  callChars: 320,
  results: 100,
  resultChars: 1_400,
  fileChars: 24_000,
  totalFileChars: 96_000,
  files: 12,
  diffChars: 12_000,
}

/**
 * Flatten model content blocks to their text.
 *
 * Only text blocks count. A reasoning block is private chain-of-thought, an
 * image block has no text, and a tool-call marker is not a statement — none of
 * them may become "what the agent claims", or a tool-only turn would displace
 * the real statement the reviewer is meant to judge.
 * @param {unknown} content - content block array.
 * @returns {string} the concatenated text.
 */
export function blocksToText(content) {
  if (!Array.isArray(content)) return typeof content === 'string' ? content.trim() : ''
  return content
    .filter(block => block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' && block.text !== '')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/**
 * Keep the tail of a long string.
 * @param {string} text - source text.
 * @param {number} limit - maximum characters.
 * @returns {string} the tail, marked when cut.
 */
export function clamp(text, limit) {
  const value = String(text).trim()
  return value.length <= limit ? value : `…[${value.length - limit} characters omitted]\n${value.slice(-limit)}`
}

/**
 * Read the session log into provenance-labeled sections.
 *
 * Only messages whose source is the human user count as requests; injected
 * context, tool output, and the agent's own prose never enter that section. The
 * recorded shapes are the host's own: a `user/message` carries `data.content`
 * and `data.source`, and a `tool/call` carries `data.name` and `data.arguments`.
 *
 * `available` distinguishes an unreadable log from a readable log with no human
 * request: they mean different things to a reviewer, and reporting both as
 * "no request" would hide a broken evidence path.
 * @param {ReadonlyArray<object>|undefined} events - session events, oldest first.
 * @param {object} [options] - cap overrides.
 * @returns {object} the labeled transcript slices.
 */
export function readTranscript(events, options = {}) {
  const limits = { ...LIMITS, ...options }
  if (!Array.isArray(events)) {
    return {
      available: false,
      eventCount: 0,
      requests: [],
      omittedRequests: 0,
      claims: [],
      calls: [],
      results: [],
      omittedCalls: 0,
      omittedResults: 0,
    }
  }
  const requests = []
  const claims = []
  const calls = []
  const results = []
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    if (event.type === 'user/message') {
      const source = data.source ?? data.message?.source
      if (source?.kind !== 'user') continue
      const text = blocksToText(data.content ?? data.message?.content)
      if (text !== '') requests.push(clamp(text, limits.requestChars))
      continue
    }
    if (event.type === 'user-question-reply' || event.type === 'user/question-reply') {
      // A human answering the agent's clarification question is human intent too;
      // dropping it would lose the instruction that resolved the ambiguity.
      const text = blocksToText(data.content ?? data.message?.content ?? data.answer ?? data.reply)
      if (text !== '') requests.push(clamp(text, limits.requestChars))
      continue
    }
    if (event.type === 'assistant/message') {
      const text = blocksToText(data.message?.content)
      if (text !== '') claims.push(clamp(text, limits.claimChars))
      continue
    }
    if (event.type === 'tool/call') {
      const name = typeof data.name === 'string' ? data.name : typeof data.message?.name === 'string' ? data.message.name : 'tool'
      const raw = data.arguments ?? data.message?.arguments ?? data.message?.input ?? ''
      const input = typeof raw === 'string' ? raw : JSON.stringify(raw)
      calls.push(clamp(`${name} ${input}`, limits.callChars))
      continue
    }
    if (event.type === 'tool/result') {
      const text = blocksToText(data.message?.content)
      results.push(text === '' ? '[no text content]' : clamp(text, limits.resultChars))
    }
  }
  // A character budget, not just a count: ten short follow-ups are cheap and
  // must not push out the task instruction, so keep walking back while the
  // characters fit and report what was left out.
  const budget = { results: limits.resultBudget ?? 6_000, calls: limits.callBudget ?? 3_000 }
  const keptResults = []
  let resultChars = 0
  for (let index = results.length - 1; index >= 0 && keptResults.length < limits.results; index -= 1) {
    if (resultChars + results[index].length > budget.results) continue
    keptResults.unshift(results[index])
    resultChars += results[index].length
  }
  const keptCalls = []
  let callChars = 0
  for (let index = calls.length - 1; index >= 0 && keptCalls.length < limits.calls; index -= 1) {
    if (callChars + calls[index].length > budget.calls) continue
    keptCalls.unshift(calls[index])
    callChars += calls[index].length
  }
  return {
    available: true,
    eventCount: events.length,
    ...selectRequests(requests, limits),
    claims: claims.slice(-1),
    calls: keptCalls,
    results: keptResults,
    omittedCalls: calls.length - keptCalls.length,
    omittedResults: results.length - keptResults.length,
  }
}

/**
 * Keep as many recent requests as the character budget allows, plus the first.
 *
 * A count limit alone lets a run of short follow-ups ("go ahead") push the
 * message that stated the task out of the record. Budgeting by characters keeps
 * short constraints while the cap stops a flood of long requests.
 * @param {string[]} requests - every human request, oldest first.
 * @param {{requests: number, requestBudget?: number}} limits - selection limits.
 * @returns {{requests: string[], omittedRequests: number}} the selection and the count dropped.
 */
function selectRequests(requests, limits) {
  if (requests.length === 0) return { requests: [], omittedRequests: 0 }
  const limit = limits.requests
  const budget = limits.requestBudget ?? 6_000
  const chosen = new Set()
  let used = 0
  // Ties the record to the conversation's origin when it fits at all, then fills
  // with the most recent requests while the character budget allows.
  if (requests[0].length <= budget) {
    chosen.add(0)
    used += requests[0].length
  }
  for (let index = requests.length - 1; index >= 1 && chosen.size < limit; index -= 1) {
    const length = requests[index].length
    if (used + length > budget) continue
    chosen.add(index)
    used += length
  }
  const sorted = [...chosen].sort((left, right) => left - right)
  return {
    requests: sorted.map(index => requests[index]),
    omittedRequests: requests.length - sorted.length,
  }
}

/**
 * Run one read-only command and collect its text.
 * @param {object} subprocess - the host subprocess service.
 * @param {string[]} argv - program and arguments.
 * @param {string} cwd - working directory.
 * @param {number} timeoutMs - deadline.
 * @returns {Promise<{ok: boolean, text: string, error?: string}>} collected output.
 */
export async function runCapture(subprocess, argv, cwd, timeoutMs = 10_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let handle
  try {
    handle = subprocess.spawn({
      argv,
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 512_000 },
        stderr: { maxBytes: 32_000 },
      },
      graceMs: 2_000,
      signal: controller.signal,
    })
  } catch (error) {
    clearTimeout(timer)
    return { ok: false, text: '', error: error instanceof Error ? error.message : String(error) }
  }
  try {
    const outcome = await handle.done
    const stdout = handle.collected.stdout.readFrom(0).text.trim()
    const stderr = handle.collected.stderr.readFrom(0).text.trim()
    return { ok: outcome.exitCode === 0, text: stdout, ...stderr === '' ? {} : { error: stderr.slice(0, 400) } }
  } catch (error) {
    return { ok: false, text: '', error: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Observe the workspace through git, not through the agent's description of it.
 *
 * Untracked and tracked changes both matter to an audit: `git diff HEAD` covers
 * staged and unstaged edits to tracked files, and `status` names the rest.
 * @param {object} options - observation inputs.
 * @param {object} options.subprocess - the host subprocess service.
 * @param {string} options.cwd - session working directory.
 * @param {number} [options.maxDiffChars] - diff cap.
 * @returns {Promise<object>} workspace facts.
 */
export async function readWorkspaceFacts(options) {
  const { subprocess, cwd } = options
  const maxDiffChars = options.maxDiffChars ?? LIMITS.diffChars
  const probe = await runCapture(subprocess, ['git', 'rev-parse', '--is-inside-work-tree'], cwd)
  if (!probe.ok || probe.text !== 'true') {
    return {
      repo: false,
      note: probe.error !== undefined
        ? `git is unavailable or this directory is not a repository (${probe.error.split('\n')[0]})`
        : 'this directory is not a git repository, so no diff was observed',
    }
  }
  const [status, stat, diff] = await Promise.all([
    runCapture(subprocess, ['git', 'status', '--porcelain=v1', '-uall'], cwd),
    runCapture(subprocess, ['git', '--no-pager', 'diff', 'HEAD', '--stat'], cwd),
    runCapture(subprocess, ['git', '--no-pager', 'diff', 'HEAD'], cwd, 20_000),
  ])
  const fullDiff = diff.text
  const truncated = fullDiff.length > maxDiffChars
  return {
    repo: true,
    status: status.ok ? clamp(status.text, 4_000) : `unavailable: ${status.error ?? 'git status failed'}`,
    diffStat: stat.ok ? clamp(stat.text, 4_000) : `unavailable: ${stat.error ?? 'git diff --stat failed'}`,
    diff: diff.ok ? (truncated ? clamp(fullDiff, maxDiffChars) : fullDiff) : `unavailable: ${diff.error ?? 'git diff failed'}`,
    ...truncated ? { note: `the diff was truncated to its last ${maxDiffChars} characters` } : {},
  }
}

/**
 * Parse a caller line-range spec.
 * @param {string|undefined} spec - `"40-90"`, `"40"`, `"40-"`, or undefined for the whole file.
 * @param {number} totalLines - number of lines available.
 * @returns {{firstLine: number, lastLine: number}|undefined} the 1-based inclusive range.
 */
export function parseLineRange(spec, totalLines) {
  if (spec === undefined || String(spec).trim() === '') return undefined
  const match = /^(\d+)\s*(?:[-\u2013:]\s*(\d*))?$/.exec(String(spec).trim())
  if (match === null) throw new Error(`files[].lines must look like "40-90" or "40", got ${JSON.stringify(spec)}`)
  const first = Number(match[1])
  const last = match[2] === undefined || match[2] === '' ? totalLines : Number(match[2])
  if (first < 1) throw new Error(`files[].lines must start at line 1 or later, got ${JSON.stringify(spec)}`)
  if (last < first) throw new Error(`files[].lines ends before it starts: ${JSON.stringify(spec)}`)
  return { firstLine: first, lastLine: Math.min(last, totalLines) }
}

/**
 * Read the files the caller wants quoted into the record.
 *
 * A missing or binary file becomes an explained gap rather than a thrown error:
 * the consult is still worth running, and Codex is told the evidence is absent.
 * @param {Array<{path: string, lines?: string, why?: string}>} [entries] - requested files.
 * @param {string} cwd - base directory for relative paths.
 * @param {{maxFileChars?: number, maxTotalChars?: number, maxFiles?: number}} [limits] - evidence budget.
 * @returns {Promise<Array<object>>} loaded blocks.
 */
export async function loadEvidence(entries, cwd, limits = {}) {
  const maxFileChars = limits.maxFileChars ?? LIMITS.fileChars
  const maxTotalChars = limits.maxTotalChars ?? LIMITS.totalFileChars
  const maxFiles = limits.maxFiles ?? LIMITS.files
  const blocks = []
  const seen = new Set()
  let used = 0
  let entriesUsed = 0
  let omitted = 0
  for (const entry of entries ?? []) {
    if (typeof entry?.path !== 'string' || entry.path.trim() === '') {
      if (entriesUsed >= maxFiles || used + 80 > maxTotalChars) {
        omitted += 1
        continue
      }
      entriesUsed += 1
      used += 80
      blocks.push({ path: '(unnamed)', error: 'files[] entry has no path' })
      continue
    }
    const display = entry.path.trim()
    const key = `${display}\n${typeof entry.lines === 'string' ? entry.lines : ''}`
    if (seen.has(key)) continue
    seen.add(key)
    if (entriesUsed >= maxFiles) {
      // One summary, not one block per dropped entry: the omission itself must
      // not fill the section it was meant to bound.
      omitted += 1
      continue
    }
    // The heading and the reason reach the model too, so they are charged
    // before the body: a flood of one-line entries must not be free.
    used += display.length + Math.min(typeof entry.why === 'string' ? entry.why.length : 0, 300) + 80
    if (used >= maxTotalChars) {
      omitted += 1
      continue
    }
    entriesUsed += 1
    const absolute = isAbsolute(display) ? display : resolve(cwd, display)
    let text
    try {
      const info = await stat(absolute)
      if (!info.isFile()) {
        blocks.push({ path: display, error: 'not a regular file' })
        continue
      }
      text = await readFile(absolute, 'utf8')
    } catch (error) {
      blocks.push({ path: display, error: `cannot read: ${error instanceof Error ? error.message : String(error)}` })
      continue
    }
    if (text.includes('\u0000')) {
      blocks.push({ path: display, error: 'binary file' })
      continue
    }
    const allLines = text.split('\n')
    if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop()
    let range
    try {
      range = parseLineRange(entry.lines, allLines.length)
    } catch (error) {
      blocks.push({ path: display, error: error instanceof Error ? error.message : String(error) })
      continue
    }
    const firstLine = range?.firstLine ?? 1
    const lastLine = range?.lastLine ?? allLines.length
    const slice = allLines.slice(firstLine - 1, lastLine).join('\n')
    const remaining = Math.max(0, Math.min(maxFileChars, maxTotalChars - used))
    const truncated = slice.length > remaining
    const kept = truncated ? slice.slice(0, remaining) : slice
    used += kept.length
    blocks.push({
      path: display,
      ...entry.why === undefined ? {} : { why: entry.why },
      ...range === undefined ? {} : { requestedLines: entry.lines, firstLine, lastLine },
      text: kept,
      truncated,
    })
  }
  if (omitted > 0) {
    blocks.push({
      path: '(omitted)',
      error: `${omitted} more file entr${omitted === 1 ? 'y was' : 'ies were'} omitted by the evidence limit`,
    })
  }
  return blocks
}
