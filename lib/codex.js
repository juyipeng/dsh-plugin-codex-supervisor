/**
 * Codex process layer: find the CLI, build its argument list, run one
 * consultation, and read the answer back out of its event stream.
 *
 * Codex is driven through `codex exec`, its non-interactive mode. Two details
 * matter and are encoded here:
 *
 * - The brief is written to the child's stdin and the prompt argument is `-`.
 *   Windows caps a command line at about 32k characters and a brief can exceed
 *   that, so argv is not a safe channel for it.
 * - The consult runs with `-s read-only` and `approval_policy="never"`, so it
 *   cannot modify the workspace and never blocks waiting for a human.
 * @module codex-supervisor/lib/codex
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** Exit grace period handed to the subprocess provider. */
const GRACE_MS = 5_000

/** Retained stdout budget; a long answer is still only a few hundred KB. */
const MAX_STDOUT_BYTES = 4_000_000

/** Retained stderr budget for diagnostics. */
const MAX_STDERR_BYTES = 64_000

/** A Windows npm launcher script, which cannot be executed directly. */
const WINDOWS_LAUNCHER = /\.(?:cmd|bat|ps1)$/i

/** Verdict words the default answer shapes ask Codex to lead with. */
const VERDICTS = ['NEED MORE INFORMATION', 'CHANGE COURSE', 'NEEDS CHANGES', 'PROCEED', 'SOUND', 'REJECT']

/**
 * Whole-word match, so "resounding" is not read as the verdict SOUND.
 * @param {string[]} verdicts - accepted verdict words.
 * @returns {RegExp} the matcher.
 */
function verdictPattern(verdicts) {
  return new RegExp(`\\b(?:${verdicts.map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\b`)
}

/**
 * Parse Codex's JSONL event stream for the parts a consultation needs.
 *
 * Unknown event types and malformed lines are ignored: the stream carries
 * progress events that are not part of the contract, and a partial line from a
 * killed process must not sink an answer that already arrived.
 * @param {string} text - raw stdout from `codex exec --json`.
 * @returns {{messages: string[], errors: string[], threadId: string|undefined, usage: object|undefined}} parsed stream.
 */
export function parseEventStream(text) {
  const messages = []
  const errors = []
  let threadId
  let usage
  let failed = false
  let completed = false
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line === '' || line[0] !== '{') continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'turn.failed') {
      failed = true
      continue
    }
    if (event.type === 'thread.started') {
      if (threadId === undefined && typeof event.thread_id === 'string' && event.thread_id !== '') {
        threadId = event.thread_id
      }
      continue
    }
    if (event.type === 'turn.completed') {
      completed = true
      if (event.usage !== null && typeof event.usage === 'object') usage = event.usage
      continue
    }
    if (event.type !== 'item.completed') continue
    const item = event.item
    if (item === null || typeof item !== 'object') continue
    if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim() !== '') {
      messages.push(item.text)
    }
    if (item.type === 'error' && typeof item.message === 'string') errors.push(item.message)
  }
  return { messages, errors, threadId, usage, failed, completed }
}

/**
 * Read the one-line verdict Codex was asked to lead its judgment with.
 *
 * The heading is authoritative when present; otherwise the answer's opening
 * lines are scanned, because a model that dropped the heading still tends to
 * state the same word. No verdict is reported rather than a guessed one.
 * @param {string} answer - Codex's markdown answer.
 * @param {string[]} [verdicts] - verdict words this role may use.
 * @returns {string} the verdict word, or an empty string.
 */
export function extractVerdict(answer, verdicts = VERDICTS) {
  if (typeof answer !== 'string' || answer === '') return ''
  const pattern = verdictPattern(verdicts)
  const lines = answer.split('\n')
  // Each role names its own heading; the auditor uses "Verdict", the supervisor
  // "Judgment". Reading only one of them silently emptied half the verdicts.
  const headingIndex = lines.findIndex(line => /^#{1,6}\s*(?:judgment|verdict)\s*$/i.test(line.trim()))
  const window = headingIndex === -1 ? lines.slice(0, 12) : lines.slice(headingIndex + 1, headingIndex + 6)
  for (const line of window) {
    // The verdict is a leading token, never a word inside a sentence: "Cannot
    // PASS until repairs are complete" is a rejection, not a PASS.
    const text = line
      .replace(/^[>\-*\s#]+/, '')
      .replace(/^(?:verdict|judgment|result)\s*[:\-—]\s*/i, '')
      .replace(/^\*\*/, '')
      .trim()
    if (text === '') continue
    const upper = text.toUpperCase()
    const match = pattern.exec(upper)
    if (match === null || match.index !== 0) return ''
    // A closing emphasis marker is decoration, not the reason separator:
    // "**PASS** is not warranted" is a rejection and must not read as PASS.
    let rest = upper.slice(match[0].length)
    if (rest.startsWith('**')) rest = rest.slice(2)
    if (rest.trim() === '') return match[0]
    // A verdict is followed by its reason, introduced by punctuation. A bare
    // continuation means the word was prose: "PASS is not warranted until the
    // repair lands" is a rejection, not a PASS.
    return /^\s*[—–\-:.,;)]/.test(rest) ? match[0] : ''
  }
  return ''
}

/**
 * Build the Codex argument list for a first consult or a resumed one.
 *
 * The two subcommands do not accept the same flags: `resume` rejects
 * `--color` and has no sandbox or working-directory option, because the
 * session already carries them.
 * @param {object} spec - run shape.
 * @param {boolean} [spec.isResume] - continue an existing thread.
 * @param {string} [spec.threadId] - thread to continue.
 * @param {string} [spec.model] - model override; empty inherits Codex's config.
 * @param {string} [spec.reasoningEffort] - reasoning effort override; empty inherits.
 * @param {string} spec.cwd - working directory for a first consult.
 * @returns {string[]} arguments after the executable.
 */
export function buildArgs(spec) {
  const config = []
  if (spec.reasoningEffort !== undefined && spec.reasoningEffort !== '') {
    config.push('-c', `model_reasoning_effort=${JSON.stringify(spec.reasoningEffort)}`)
  }
  const model = spec.model === undefined || spec.model === '' ? [] : ['-m', spec.model]
  if (spec.isResume === true) {
    return ['exec', 'resume', '--json', '--skip-git-repo-check', ...model, ...config, spec.threadId, '-']
  }
  return [
    'exec', '--json', '--color', 'never',
    '-s', 'read-only',
    '-c', 'approval_policy="never"',
    '--skip-git-repo-check',
    ...model, ...config,
    '-C', spec.cwd,
    '-',
  ]
}

/**
 * List a directory without throwing on an unreadable path.
 * @param {string} path - directory to list.
 * @returns {string[]} entry names, or an empty list.
 */
function safeReaddir(path) {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

/**
 * Find the native `codex.exe` beside a Windows npm launcher script.
 *
 * `npm i -g @openai/codex` installs `codex.cmd`, which only a shell can run;
 * the real executable lives in a per-platform package below it. The structured
 * lookup covers the published layout and the bounded walk covers a layout we
 * have not seen.
 * @param {string} launcherPath - resolved path of the `codex` launcher.
 * @returns {string} absolute path of `codex.exe`.
 */
export function findWindowsNative(launcherPath) {
  const launcherDir = dirname(launcherPath)
  const roots = [
    join(launcherDir, 'node_modules', '@openai'),
    join(launcherDir, 'node_modules', '@openai', 'codex', 'node_modules', '@openai'),
  ]
  for (const root of roots) {
    for (const platformPackage of safeReaddir(root)) {
      if (!platformPackage.startsWith('codex-')) continue
      const vendor = join(root, platformPackage, 'vendor')
      for (const triple of safeReaddir(vendor)) {
        const candidate = join(vendor, triple, 'bin', 'codex.exe')
        if (existsSync(candidate)) return candidate
      }
    }
  }
  const found = walkForExecutable(roots[0])
  if (found !== undefined) return found
  throw new Error(
    `Codex was found at ${launcherPath}, which is an npm launcher script that cannot be started without a shell, `
    + 'and no native codex.exe was found beside it. Set this plugin\'s `executable` config to the full path of '
    + 'codex.exe (for a global npm install it is under node_modules\\@openai\\codex\\node_modules\\@openai\\'
    + 'codex-<platform>\\vendor\\<target>\\bin\\codex.exe).',
  )
}

/**
 * Bounded depth-first search for `codex.exe` below one root.
 * @param {string} root - directory to search.
 * @returns {string|undefined} the first match.
 */
function walkForExecutable(root) {
  const queue = [{ dir: root, depth: 0 }]
  let visited = 0
  while (queue.length > 0 && visited < 4_000) {
    const { dir, depth } = queue.pop()
    for (const name of safeReaddir(dir)) {
      visited++
      const full = join(dir, name)
      if (name === 'codex.exe' && existsSync(full)) return full
      if (depth >= 8 || name === '.bin') continue
      let isDirectory = false
      try {
        isDirectory = statSync(full).isDirectory()
      } catch {
        isDirectory = false
      }
      if (isDirectory) queue.push({ dir: full, depth: depth + 1 })
    }
  }
  return undefined
}

/**
 * Resolve the Codex executable to launch.
 * @param {object} options - resolution inputs.
 * @param {string} [options.configured] - explicit path from plugin config.
 * @param {string} options.platform - `process.platform`.
 * @param {(command: string) => Promise<string>} options.resolveExecutable - PATH resolver from the subprocess service.
 * @returns {Promise<string>} absolute executable path.
 */
export async function locateCodex(options) {
  const configured = typeof options.configured === 'string' ? options.configured.trim() : ''
  if (configured !== '') {
    if (!existsSync(configured)) {
      throw new Error(`The configured Codex executable does not exist: ${configured}. Correct the plugin's \`executable\` config, or clear it to detect Codex on PATH.`)
    }
    return configured
  }
  let resolved
  try {
    resolved = await options.resolveExecutable('codex')
  } catch (error) {
    throw new Error(
      'The Codex CLI was not found on PATH, so no second opinion can be requested. Install it with '
      + '`npm install -g @openai/codex`, or set this plugin\'s `executable` config to the full path of codex.exe.',
      { cause: error },
    )
  }
  if (options.platform !== 'win32' || !WINDOWS_LAUNCHER.test(resolved)) return resolved
  return findWindowsNative(resolved)
}

/**
 * Run one consultation and return its answer.
 *
 * Cancellation is composed from the caller's abort signal and this call's own
 * deadline; both terminate the managed process range through the subprocess
 * provider rather than leaving an orphan.
 * @param {object} options - run inputs.
 * @param {object} options.subprocess - the host subprocess service.
 * @param {string} options.executable - Codex executable path.
 * @param {string} options.prompt - the brief, written to stdin.
 * @param {string} options.cwd - working directory.
 * @param {number} options.timeoutMs - deadline in milliseconds.
 * @param {AbortSignal} [options.signal] - caller cancellation.
 * @param {boolean} [options.isResume] - continue an existing thread.
 * @param {string} [options.threadId] - thread to continue.
 * @param {string} [options.model] - model override.
 * @param {string} [options.reasoningEffort] - reasoning effort override.
 * @returns {Promise<{answer: string, verdict: string, threadId: string, usage: object|undefined, durationMs: number}>} the consultation outcome.
 */
export async function runConsult(options) {
  const args = buildArgs(options)
  const controller = new AbortController()
  let timedOut = false
  const cancel = () => { controller.abort() }
  if (options.signal?.aborted === true) throw new Error('Consultation cancelled before Codex started.')
  options.signal?.addEventListener('abort', cancel, { once: true })
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, options.timeoutMs)
  const started = Date.now()

  let handle
  try {
    handle = options.subprocess.spawn({
      argv: [options.executable, ...args],
      cwd: options.cwd,
      stdio: {
        stdin: { data: options.prompt },
        stdout: { maxBytes: MAX_STDOUT_BYTES },
        stderr: { maxBytes: MAX_STDERR_BYTES },
      },
      graceMs: GRACE_MS,
      signal: controller.signal,
    })
  } catch (error) {
    throw new Error(
      `Could not start Codex (${options.executable}): ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }

  try {
    let outcome
    let failure
    try {
      outcome = await handle.done
    } catch (error) {
      failure = error
    }
    const durationMs = Date.now() - started
    const stdout = handle.collected.stdout.readFrom(0).text
    const stderr = handle.collected.stderr.readFrom(0).text
    const parsed = parseEventStream(stdout)

    if (timedOut) {
      const partial = parsed.messages.at(-1)?.trim() ?? ''
      throw new Error(
        `Codex did not finish within ${Math.round(options.timeoutMs / 1000)}s and was stopped.`
        + (partial === '' ? ' It had not produced an answer yet.' : ` Its partial answer:\n\n${partial}`),
      )
    }
    if (options.signal?.aborted === true) throw new Error('Consultation cancelled.')

    const answer = parsed.messages.at(-1)?.trim() ?? ''
    const exitCode = outcome?.exitCode ?? null
    // A verdict is only usable when the run actually finished: text can survive
    // a failed turn, a killed process, a rejected handle, a non-zero exit or a
    // stream with no completion event, and reading a PASS out of any of those
    // would close a task on a broken run.
    const reasons = [
      failure === undefined ? '' : `launch failure: ${failure instanceof Error ? failure.message : String(failure)}`,
      parsed.failed ? 'turn failed' : '',
      parsed.completed === true ? '' : 'no turn.completed event',
      exitCode === 0 ? '' : `exit code ${exitCode === null ? 'unknown' : String(exitCode)}`,
    ].filter(part => part !== '')
    if (reasons.length > 0) {
      const warnings = parsed.errors.map(message => message.split('\n')[0]).filter(Boolean)
      throw new Error(
        `Codex did not finish cleanly (${reasons.join('; ')}).`
        + (stderr.trim() === '' ? '' : `\nstderr: ${tail(stderr.trim(), 1_200)}`)
        + (warnings.length === 0 ? '' : `\nCodex warnings: ${warnings.slice(0, 4).join(' | ')}`),
      )
    }
    if (answer !== '') {
      return {
        answer,
        verdict: extractVerdict(answer, options.verdicts),
        threadId: parsed.threadId ?? '',
        usage: parsed.usage,
        durationMs,
      }
    }

    const warnings = parsed.errors.map(message => message.split('\n')[0]).filter(Boolean)
    const detail = [
      stderr.trim() === '' ? '' : `stderr: ${tail(stderr.trim(), 1_200)}`,
      warnings.length === 0 ? '' : `Codex warnings: ${warnings.slice(0, 4).join(' | ')}`,
      failure === undefined ? '' : `launch failure: ${failure instanceof Error ? failure.message : String(failure)}`,
    ].filter(part => part !== '').join('\n')
    throw new Error(
      `Codex produced no answer (exit code ${exitCode === null ? 'unknown' : String(exitCode)}).`
      + (detail === '' ? '' : `\n${detail}`),
    )
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', cancel)
  }
}

/**
 * Keep the end of a diagnostic string.
 * @param {string} text - source text.
 * @param {number} limit - maximum characters to keep.
 * @returns {string} the tail.
 */
function tail(text, limit) {
  return text.length <= limit ? text : `…${text.slice(-limit)}`
}
