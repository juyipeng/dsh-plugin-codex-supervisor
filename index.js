/**
 * DeepSeek Harness host plugin: Codex as supervisor and auditor.
 *
 * DSH's working model is strong at execution and weak at judging its own work,
 * so this plugin gives it two disciplined ways to be checked by a different
 * model: `codex_supervise` sets the standard before or during work, and
 * `codex_audit` inspects the result afterwards.
 *
 * Both roles are fed evidence the harness collects itself — the original human
 * requests from the session log, what actually ran, and the git diff — because an
 * "independent" judgment written entirely by the agent under test is not
 * independent. The agent's own account is labeled unverified and is only a claim
 * to test.
 * @module dsh-plugin-codex-supervisor
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { detectCodexModels } from './lib/catalog.js'
import { locateCodex, runConsult } from './lib/codex.js'
import { loadEvidence, readTranscript, readWorkspaceFacts } from './lib/evidence.js'
import { writeEvidenceBundle } from './lib/evidence-files.js'
import { ThreadStore, unseenSince } from './lib/threads.js'
import { createPanelRoute, ROUTE_PATH } from './lib/panel-route.js'
import { auditReportOf, buildAuditPrompt, buildResumePrompt, buildSupervisePrompt, describeSources, goalOf, repairPlanOf } from './lib/roles.js'
import { SessionRoleStore, SettingsStore, resolveHarnessHome } from './lib/settings.js'

/** Loader entry identity. */
export const name = 'codex-supervisor'

/** Required services: tool and prompt registries, process execution, session directory. */
export const inject = ['tools', 'systemPrompt', 'subprocess', 'workingDirectory']

/** Placement beside the other tool guidance sections (TOOL_*: 1000–3000). */
const PROMPT_ORDER = 3060

/**
 * How much of the session is shown to the expensive call.
 *
 * The supervisor decides an approach before work exists, so it needs the request
 * and the agent's reasoning, not the last ten tool outputs. The audit needs more,
 * but still less than the whole log: these caps are what keep the input
 * proportional to what is being judged. `files` stays opt-in on both sides.
 */
/** Verdict words each role is asked to lead with. */
const SUPERVISE_VERDICTS = ['PROCEED', 'ADJUST', 'ASK']
const AUDIT_VERDICTS = ['PASS WITH ISSUES', 'PASS', 'FAIL']

/** Config defaults; the plugin works with no configuration at all. */
const DEFAULTS = {
  supervise: true,
  audit: true,
  executable: '',
  model: '',
  reasoningEffort: '',
  timeoutMs: 600_000,
  maxFileChars: 24_000,
  maxTotalEvidenceChars: 96_000,
}

/** Opening shared by every combination of roles. */
const POLICY_HEAD = `## Codex review

Codex reviews this work independently: it can read the repository, and it directs or checks rather
than advises. It sees only what the harness collects — the user's original requests from the session
log, the tool calls and results that really ran, and the git diff — so do not narrate the task. What
you write is labeled unverified; make it claim-shaped.

A supervision costs a minute; skipping it is how a wrong decision reaches the user.`

/** Added when supervision is on. */
const POLICY_SUPERVISE = `\`codex_supervise\` — start a non-trivial task by asking how it should be done, before your first
edit. Any one of these is enough:

- the task needs more than one file changed, or you cannot see the whole shape of it yet;
- a public interface, a stored schema or migration, an auth or permission rule, a dependency list, or
  a build/release script is touched;
- the step cannot be undone by reverting files: migrating data, deleting anything, publishing,
  sending, or installing globally;
- the user approved a plan ("do it", "go ahead", "按这个做");
- the same fix has already failed twice;
- a consequential conclusion is about to be stated, even when no file changes — an architecture
  verdict, a root-cause claim, a research conclusion.

The direction is Codex's, not yours. Do not create or edit your goal (\`create_goal\`, \`update_goal\`
with action edit) or write your plan (\`todo_write\`) before \`codex_supervise\` has answered for this
task: both are refused until you call it. Then take the goal from its \`## Goal\` and the steps from
its \`## How to do it\`; a different goal or plan is something you have to justify, not substitute.

Phases: \`guide\` when the approach is not settled, \`review\` when you have a plan and want it
corrected, \`unblock\` when you are stuck. In \`guide\` your goal, plan and claims are withheld from
Codex: it derives the goal and the approach from the user's requests itself, so ask before you have
an opinion instead of proposing one first. In \`review\` and \`unblock\` your plan and claims are shown
because they are what Codex judges. A one-line answer or ordinary chat does not need one.`

/** Added when audit is on. */
const POLICY_AUDIT = `\`codex_audit\` — at the moment you are about to write "done", "fixed", "working" or "should now", and
before any commit, push, release or handoff. Also when the user's request states an acceptance
criterion you are claiming to meet.

Its verdict decides what happens next, not whether the task continues: **PASS or PASS WITH ISSUES
ends the task, and FAIL is the next instruction** — apply the repair plan, audit again with the
same \`thread\`, and repeat until it passes. Budget is as many rounds as the repair plan needs: an
extra round costs a minute, reporting a failing result as done is what this exists to prevent. Do
not report completion, and do not ask the user to decide, on a FAIL. The exception above —
explaining why you skipped a call — does not apply to a task already under an open audit: there, the
repair and the re-audit are the work. Once an audit ends with PASS or PASS WITH ISSUES it is closed:
for later work call codex_audit without \`thread\` so it starts a fresh audit, and do not carry the old
thread forward.`

/** Closing shared by every combination of roles. */
const POLICY_TAIL = `If you decide not to call one of them, say so and why when you report the result; silence is not a
choice. Follow what Codex tells you, or tell the user why you are not.`

/**
 * Prompt guidance for the roles that are currently on.
 *
 * One section covers every combination, so enabling both reads as a single
 * instruction rather than two pasted paragraphs, and turning both off removes
 * the section entirely.
 * @param {{supervise: boolean, audit: boolean}} active - accepted settings.
 * @returns {string} the guidance, or an empty string when no role is on.
 */
function policyText(active) {
  if (!active.supervise && !active.audit) return ''
  const parts = [POLICY_HEAD]
  if (active.supervise) parts.push(POLICY_SUPERVISE)
  if (active.audit) parts.push(POLICY_AUDIT)
  parts.push(POLICY_TAIL)
  return parts.join('\n\n')
}

const SUPERVISE_DESCRIPTION = [
  'Ask Codex to work out how this should be done, decide it, and tell you how to proceed: the approach, the ordered steps, the reasoning behind them, and the checks that prove the result is right.',
  '',
  'Call it before a consequential stretch of work you cannot cheaply undo (architecture, data model, migrations, permissions, anything the user is about to approve), when you are stuck, and before stating a consequential conclusion you are not sure of. This is guidance, not approval: you get a direction and the thinking behind it.',
  '',
  'Phases: `guide` when nothing is built yet and you want the approach decided; `review` when you already have a plan and want it corrected; `unblock` when you are stuck.',
  '',
  'You do not write the evidence. The harness reads the original user requests from the session log, the tool activity that actually ran, and the git diff; Codex may also read the repository itself. What you supply is your own account, and it is labeled unverified because you cannot see which of your beliefs are false. So:',
  '- `goal` is what you think you are achieving. Codex checks it against the user\'s words — except in `guide`, where your goal, plan and claims are withheld so Codex forms its own reading first.',
  '- `plan` is what you intend to do, or what is blocking you.',
  '- `claims` are the specific beliefs the plan depends on, especially ones that would change everything if false. They get tested.',
  '- `constraints` are limits you believe are binding; Codex will challenge one that contradicts the request.',
  '',
  'Returns the call (PROCEED, ADJUST, or ASK), the steps to take, the reasoning, the checks, and the traps. Pass `thread` from a result to continue the same guidance.',
].join('\n')

const AUDIT_DESCRIPTION = [
  'Have Codex audit finished work against what the user actually asked for, and report what is broken before you tell the user it is done.',
  '',
  'It receives the original user requests, the tool activity that ran, and the git diff, and it may run read-only commands itself. It does not trust your summary: `claimedOutcome` is labeled unverified, and `claims` are tested one by one as VERIFIED, CONTRADICTED, or UNVERIFIED.',
  '',
  'Run it as a loop, not a single check: PASS and PASS WITH ISSUES end the task, and FAIL is the next instruction — apply the repair plan, then audit again in the same thread until it passes. Reporting a failing verdict as complete is the one thing this tool exists to prevent.',
  '',
  'Returns findings ordered by severity with a fix for each, the acceptance checks it derived, a verdict, a repair plan that would flip a failing verdict, and the gaps nobody has checked yet. A FAIL is the next task, not a stop sign: work the repair plan instead of asking for another opinion.',
].join('\n')

const FILE_PARAMETER = {
  type: 'array',
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['path'],
    properties: {
      path: { type: 'string', description: 'Workspace-relative or absolute path.' },
      lines: { type: 'string', description: 'Range to quote, such as "40-90". Omit to quote the whole file.' },
      why: { type: 'string', description: 'What Codex should look at in this file.' },
    },
  },
  description: 'Files quoted verbatim into the record. Prefer pointing Codex at paths: it can read them itself.',
}

const SUPERVISE_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['goal'],
  properties: {
    goal: {
      type: 'string',
      description: 'Your own reading of what the task is. Labeled unverified: the supervisor derives the goal from the original user requests and names any difference; it is not bound by this field.',
    },
    phase: {
      type: 'string',
      enum: ['guide', 'review', 'unblock'],
      description: 'guide: nothing is built yet and Codex should decide the approach (default). review: a plan or partial work exists and Codex should judge and correct it. unblock: you are stuck and Codex should diagnose the obstacle.',
    },
    plan: {
      type: 'string',
      description: 'The plan, the partial work, or — for unblock — what you tried and where it failed.',
    },
    claims: {
      type: 'array',
      items: { type: 'string' },
      description: 'Specific beliefs the plan depends on, especially ones that would change the approach if false. Codex tests these.',
    },
    constraints: {
      type: 'array',
      items: { type: 'string' },
      description: 'Limits you believe are binding. Codex will name any that contradicts the user request.',
    },
    files: FILE_PARAMETER,
    thread: { type: 'string', description: 'Thread id from an earlier result, to continue that supervision.' },
  },
}

const AUDIT_PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  required: ['goal', 'claimedOutcome'],
  properties: {
    goal: {
      type: 'string',
      description: 'Your reading of what the work was supposed to achieve. Labeled unverified: the auditor judges against the goal the original user requests define and treats a redefinition here as a finding.',
    },
    claimedOutcome: {
      type: 'string',
      description: 'What you say you did and what you claim is now true. This is the thing being audited.',
    },
    claims: {
      type: 'array',
      items: { type: 'string' },
      description: 'Assertions to verify one by one. State them so they can be shown true or false, for example "the retry is bounded by maxRetries".',
    },
    verification: {
      type: 'array',
      items: { type: 'string' },
      description: 'What you already ran to verify it, such as a test command and its result. Codex will not take these on trust.',
    },
    scope: { type: 'string', description: 'Paths or areas the audit should focus on.' },
    files: FILE_PARAMETER,
    thread: { type: 'string', description: 'Thread id from an earlier result, to continue that audit.' },
  },
}

const RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['answer', 'verdict', 'threadId', 'durationMs', 'model', 'sources'],
  properties: {
    answer: { type: 'string', description: "Codex's answer in markdown." },
    verdict: { type: 'string', description: 'The verdict word Codex led with.' },
    threadId: { type: 'string', description: 'Thread id to continue this supervision or audit.' },
    durationMs: { type: 'integer', description: 'Wall-clock duration.' },
    model: { type: 'string', description: 'Model override that was requested, or empty when Codex used its own default.' },
    sources: { type: 'string', description: 'What evidence the harness actually collected for this call.' },
    repairPlan: { type: 'string', description: 'The ordered repair steps, when the audit rejected the work.' },
    complete: { type: 'boolean', description: 'False when a rejecting audit came back without a usable repair plan.' },
    problems: { type: 'array', items: { type: 'string' }, description: 'What a rejecting audit was missing, when it is incomplete.' },
    evidenceRequest: { type: 'string', description: 'When the audit could not name a fix, the evidence it needs before it can rule.' },
    supersedes: { type: 'boolean', description: 'True when this audit replaces an earlier rejection that returned no thread id and cannot be re-audited.' },
  },
}

/**
 * Normalize raw patch config onto the defaults.
 * @param {unknown} raw - the row's config object.
 * @returns {typeof DEFAULTS} complete configuration.
 */
function normalizeConfig(raw) {
  const config = { ...DEFAULTS }
  if (raw === null || typeof raw !== 'object') return config
  for (const key of ['executable', 'model', 'reasoningEffort']) {
    if (typeof raw[key] === 'string') config[key] = raw[key].trim()
  }
  for (const key of ['timeoutMs', 'maxFileChars', 'maxTotalEvidenceChars']) {
    if (typeof raw[key] === 'number' && Number.isFinite(raw[key])) config[key] = Math.floor(raw[key])
  }
  for (const key of ['supervise', 'audit']) {
    if (typeof raw[key] === 'boolean') config[key] = raw[key]
  }
  config.timeoutMs = Math.min(Math.max(config.timeoutMs, 5_000), 1_800_000)
  config.maxFileChars = Math.min(Math.max(config.maxFileChars, 1_000), 400_000)
  config.maxTotalEvidenceChars = Math.min(Math.max(config.maxTotalEvidenceChars, 1_000), 800_000)
  return config
}

/**
 * Resolve the directory Codex is pointed at.
 * @param {object} ctx - host plugin context.
 * @param {object} agent - calling agent.
 * @param {AbortSignal} signal - caller cancellation.
 * @returns {Promise<string>} absolute directory.
 */
async function resolveCwd(ctx, agent, signal) {
  try {
    const directory = await ctx.workingDirectory.ensure(agent, signal)
    if (typeof directory === 'string' && directory !== '') return directory
  } catch {
    // A session without a recorded directory still gets a consultation; the host's
    // own launch directory is the only honest fallback.
  }
  return process.cwd()
}

/**
 * Clip one line of text to a card title.
 * @param {string} text - source text.
 * @param {number} limit - maximum characters.
 * @returns {string} clipped text.
 */
/**
 * Keep every entry of an agent-supplied list whole, noting any left out.
 *
 * The agent's own account is not cut mid-sentence either: a claim or a
 * constraint cut at a fixed character can lose the condition that decides the
 * judgment. Counts bound only how many entries are listed, never their text.
 * @param {unknown} value - the list.
 * @param {number} maxItems - limit on entries.
 * @returns {unknown} the list, possibly with an omission note appended.
 */
function listNote(value, maxItems) {
  if (!Array.isArray(value)) return value
  if (value.length <= maxItems) return value
  return [...value.slice(0, maxItems), `…[${value.length - maxItems} more omitted]`]
}

/** Largest number of entries the agent lists in one tool call. */
const AGENT_CAPS = {
  claims: 10,
  constraints: 10,
  verifications: 10,
}

function clip(text, limit) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1)}…`
}

/**
 * Register the two roles, their guidance, and the panel.
 * @param {object} ctx - host plugin context.
 * @param {unknown} rawConfig - the plugin row's config.
 * @returns {Promise<void>} when the plugin is ready.
 */
export async function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)

  const store = new SettingsStore(join(resolveHarnessHome(), 'codex-supervisor'), {
    supervise: config.supervise,
    audit: config.audit,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    executable: config.executable,
    timeoutMs: config.timeoutMs,
  })
  await store.load()
  const settings = () => store.current()
  const stateDir = join(resolveHarnessHome(), 'codex-supervisor')

  // The switches belong to a conversation: one session may want supervision
  // while the next does not. Model, effort and timeout stay profile-wide.
  const sessions = new SessionRoleStore(stateDir)
  await sessions.load()
  // What each Codex thread has already been shown, so a resume sends only the delta.
  const threads = new ThreadStore(join(stateDir, 'threads.json'))
  /**
   * Freeze the switches of every conversation that already exists.
   *
   * A conversation that never opened the panel would otherwise keep following
   * the profile default, so editing the default later would move a conversation
   * that was already there. Seeding reads the defaults once, at startup, before
   * any edit can change them.
   * @returns {Promise<void>}
   */
  const seedKnownSessions = async () => {
    const root = join(resolveHarnessHome(), 'sessions')
    let workspaces
    try {
      workspaces = await readdir(root, { withFileTypes: true })
    } catch {
      return
    }
    for (const workspace of workspaces) {
      if (!workspace.isDirectory()) continue
      let entries
      try {
        entries = await readdir(join(root, workspace.name), { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue
        await sessions.ensure(entry.name, store.current()).catch(() => {})
      }
    }
  }
  await seedKnownSessions().catch(() => {})
  /**
   * Settings that apply to one session.
   * @param {{id?: string}|undefined} session - the agent's session.
   * @returns {object} resolved settings.
   */
  const settingsFor = session => sessions.resolve(session?.id, settings())

  // Per-agent audit state, declared here because the tool entry has to read it
  // before starting a consult: a re-audit of the wrong thread must not run at
  // all, or its PASS would reach the agent even though the state processor
  // ignores it.
  const auditState = new WeakMap()

  let resolvedFor
  let resolvedPath
  const resolveExecutablePath = async (configured = settings().executable) => {
    if (resolvedPath !== undefined && resolvedFor === configured) return resolvedPath
    const resolved = await locateCodex({
      configured,
      platform: process.platform,
      resolveExecutable: command => ctx.subprocess.resolveExecutable(command),
    })
    resolvedPath = resolved
    resolvedFor = configured
    return resolved
  }

  const detect = async current => {
    let detected
    try {
      detected = await detectCodexModels()
    } catch {
      detected = { model: '', effort: '', models: [], source: 'config' }
    }
    let executable
    try {
      executable = { path: await resolveExecutablePath(current.executable) }
    } catch (error) {
      executable = { error: error instanceof Error ? error.message : String(error) }
    }
    return { ...detected, executable, settingsFile: store.file }
  }

  /**
   * Collect the harness-owned evidence and run one role.
   * @param {object} spec - role inputs.
   * @returns {Promise<object>} the canonical tool value.
   */
  async function runRole(spec) {
    // A conversation that reached a tool before any event was recorded still
    // gets its pair before the switches are read.
    await sessions.ensure(spec.exec?.agent?.session?.id, store.current()).catch(() => {})
    const active = settingsFor(spec.exec?.agent?.session)
    if (!active[spec.flag]) {
      throw new Error(spec.flag === 'audit'
        ? 'Codex audits are turned off, so codex_audit does nothing. Do not retry: continue with your own judgment. The user can turn audits on from the Codex chip beside the input box.'
        : 'Codex supervision is turned off, so codex_supervise does nothing. Do not retry: continue with your own judgment. The user can turn supervision on from the Codex chip beside the input box.')
    }
    const session = spec.exec.agent?.session
    // `snapshotEvents()` reads the whole log, including the prefix a forked
    // session inherits — a fork's original request lives there. `ownEvents()`
    // would start after it and report that no request existed.
    // Both synchronous readers are deprecated in favour of session projections,
    // which need a schema library this dependency-free plugin cannot import.
    const readLog = typeof session?.snapshotEvents === 'function'
      ? () => session.snapshotEvents()
      : () => (typeof session?.ownEvents === 'function' ? session.ownEvents() : undefined)
    let events
    try {
      events = readLog()
    } catch {
      events = undefined
    }
    const workspace = await readWorkspaceFacts({
      subprocess: ctx.subprocess,
      cwd: spec.cwd,
      maxDiffChars: Number.POSITIVE_INFINITY,
    })
    const transcript = readTranscript(events)
    const files = await loadEvidence(spec.args.files, spec.cwd, {
      maxFileChars: Number.POSITIVE_INFINITY,
      maxTotalChars: Number.POSITIVE_INFINITY,
      maxFiles: Number.POSITIVE_INFINITY,
    })
    const record = {
      cwd: spec.cwd,
      transcript,
      workspace,
      files,
      agent: {
        // The agent's own account is kept whole too: cutting a plan or a claim
        // mid-sentence can hide the condition that decides the judgment.
        goal: spec.args.goal,
        plan: spec.role === 'supervise' ? spec.args.plan : undefined,
        outcome: spec.role === 'audit' ? spec.args.claimedOutcome : undefined,
        claims: listNote(spec.args.claims, AGENT_CAPS.claims),
        constraints: listNote(spec.args.constraints, AGENT_CAPS.constraints),
        verification: listNote(spec.args.verification, AGENT_CAPS.verifications),
        scope: spec.args.scope,
      },
    }
    // In the guide phase the supervisor should form its own view first: the
    // agent's own goal, plan and claims are withheld so its framing cannot
    // anchor Codex. Review and unblock judge an existing plan, and the audit
    // tests claims, so those phases keep the account.
    const phase = spec.args.phase ?? 'guide'
    if (spec.role === 'supervise' && phase === 'guide') {
      record.blind = true
      record.agent = {}
      record.transcript = { ...record.transcript, claims: [] }
    }
    // A resumed Codex thread remembers everything it was sent, so only what
    // changed since its last reply is sent again.
    const requested = typeof spec.args.thread === 'string' ? spec.args.thread : ''
    const prior = requested === '' ? undefined : threads.get(requested)
    const delta = prior !== undefined && prior.role === spec.role
      ? unseenSince(prior, transcript)
      : undefined
    const resumeKnown = delta !== undefined
    const bundleRecord = resumeKnown
      ? {
          ...record,
          transcript: { ...record.transcript, requests: delta.requests, calls: delta.calls, results: delta.results },
        }
      : record
    // The complete record goes to disk; the prompt carries the authoritative
    // short parts plus an index of absolute paths Codex may read.
    try {
      record.evidence = writeEvidenceBundle({ root: join(stateDir, 'evidence'), role: spec.role, record: bundleRecord, delta: resumeKnown })
    } catch (error) {
      console.warn('codex-supervisor: could not write the evidence files:', error)
      record.evidence = { dir: '', files: [] }
    }
    const prompt = resumeKnown
      ? buildResumePrompt(record, delta, spec.role, phase)
      : spec.role === 'audit'
        ? buildAuditPrompt(record)
        : buildSupervisePrompt(record, phase)
    const open = auditState.get(spec.exec?.agent)
    // While a rejection is open, that thread is the only audit that means
    // anything: a new one cannot close it, and its PASS would reach the agent.
    // Omitting the thread is refused too, or forgetting the argument would be
    // a way around the rule.
    if (spec.role === 'audit' && open?.repair != null && open.repair.thread !== '' && requested !== open.repair.thread) {
      throw new Error(
        `This task is being repaired against audit thread ${open.repair.thread}. `
        + (requested === ''
          ? `Pass thread "${open.repair.thread}" — a fresh audit cannot close an open rejection.`
          : `Re-audit that thread, not ${requested}; an audit of a different task cannot close this one.`),
      )
    }
    const executablePath = await resolveExecutablePath(active.executable)
    const result = await runConsult({
      subprocess: ctx.subprocess,
      executable: executablePath,
      prompt,
      cwd: spec.cwd,
      timeoutMs: active.timeoutMs,
      signal: spec.exec.signal,
      isResume: typeof spec.args.thread === 'string' && spec.args.thread !== '',
      threadId: spec.args.thread,
      model: active.model,
      reasoningEffort: active.reasoningEffort,
      verdicts: spec.verdicts,
    })
    // Each consult spends the expensive model's tokens on a small, counted call.
    // Recording them keeps the cost of supervision measurable instead of guessed.
    try {
      if (result.usage !== undefined && result.usage !== null) {
        mkdirSync(stateDir, { recursive: true })
        appendFileSync(join(stateDir, 'usage.jsonl'), `${JSON.stringify({
          at: new Date().toISOString(),
          role: spec.role,
          model: active.model,
          usage: result.usage,
        })}\n`)
      }
    } catch {
      // A missing counter must never break the consult itself.
    }
    // Remember what this thread has now seen so the next resume can send only
    // the change. A failed write only costs that next resume its shortcut.
    if (typeof result.threadId === 'string' && result.threadId !== '') {
      threads.record(result.threadId, {
        role: spec.role,
        requests: transcript.requests.length,
        calls: transcript.calls.length,
        results: transcript.results.length,
        at: Date.now(),
      })
    }
    const report = spec.role === 'audit' ? auditReportOf(result.answer, result.verdict) : null
    return {
      answer: result.answer,
      verdict: result.verdict,
      threadId: result.threadId,
      durationMs: result.durationMs,
      model: active.model,
      sources: describeSources(record).join(' · '),
      // A rejection is only useful if it says how to get to PASS. When the model
      // forgets, say so instead of presenting the verdict as actionable.
      ...spec.role === 'audit'
        ? {
            repairPlan: report.plan,
            complete: report.complete,
            problems: report.problems,
            evidenceRequest: report.evidenceRequest,
            // A rejection that came back without a thread id cannot be re-audited.
            // This result is then a new audit that replaces it, and it says so
            // instead of passing itself off as the answer to that rejection.
            supersedes: open?.repair != null && open.repair.thread === '',
          }
        : {},
    }
  }

  /**
   * Shared registration for one role.
   * @param {object} spec - role wiring.
   * @returns {void}
   */
  function registerRole(spec) {
    ctx.effect(() => ctx.tools.register({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: {
        schema: RESULT_SCHEMA,
        render: (_args, value) => {
          const incomplete = value.complete === false
          const missing = Array.isArray(value.problems) && value.problems.length > 0
            ? value.problems.join('; ')
            : 'no usable repair plan'
          const needsEvidence = typeof value.evidenceRequest === 'string' && value.evidenceRequest !== ''
          const header = [
            `Codex ${spec.role}${value.model === '' ? '' : ` (${value.model})`}`,
            `${Math.round(value.durationMs / 1000)}s`,
            ...value.verdict === '' ? [] : [value.verdict],
            ...incomplete ? [`INCOMPLETE: ${missing}`] : [],
            ...needsEvidence ? ['EVIDENCE NEEDED'] : [],
          ].join(' · ')
          const lines = [header, `evidence — ${value.sources}`]
          const closed = spec.role === 'audit' && (value.verdict === 'PASS' || value.verdict === 'PASS WITH ISSUES')
          if (value.threadId !== '') {
            lines.push(closed
              ? `thread: ${value.threadId} (closed — start a new audit without a thread for any later work; do not reuse this one)`
              : `thread: ${value.threadId} (pass as \`thread\` to continue)`)
          }
          if (needsEvidence) {
            lines.push('', 'The audit could not rule without more evidence. Provide the missing material and re-audit the same thread; do not apply a repair plan that does not exist.')
          } else if (incomplete) {
            lines.push('', `This audit rejected the work without enough to act on (${missing}). Ask for the missing part in the same thread before acting on it.`)
          }
          lines.push('', value.answer)
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      presentCall: args => ({
        card: 'generic',
        title: `Codex ${spec.role}: ${clip(args.goal ?? args.question ?? '', 62)}`,
        kind: 'other',
        rawInput: {
          ...spec.role === 'supervise' ? { phase: args.phase ?? 'guide' } : {},
          goal: args.goal,
          ...args.thread === undefined ? {} : { thread: args.thread },
        },
      }),
      async execute(args, exec) {
        if (exec.agent === undefined) {
          throw new Error(`${spec.name} needs an owning agent session: the original user requests come from its log`)
        }
        const cwd = await resolveCwd(ctx, exec.agent, exec.signal)
        return runRole({ role: spec.role, flag: spec.flag, args, exec, cwd, verdicts: spec.verdicts })
      },
    }, {
      // Each role is hidden from the model while its own switch is off, so an
      // unused role costs nothing in the prompt and cannot be called by habit.
      when: context => settingsFor(context?.agent?.session)[spec.flag],
    }), `codex-supervisor: ${spec.name}`)
  }

  registerRole({
    name: 'codex_supervise',
    role: 'supervise',
    flag: 'supervise',
    description: SUPERVISE_DESCRIPTION,
    parameters: SUPERVISE_PARAMETERS,
    verdicts: SUPERVISE_VERDICTS,
  })
  registerRole({
    name: 'codex_audit',
    role: 'audit',
    flag: 'audit',
    description: AUDIT_DESCRIPTION,
    parameters: AUDIT_PARAMETERS,
    verdicts: AUDIT_VERDICTS,
  })

  // The audit reminder fires once work has changed files; this one fires when a
  // task begins, which is the moment the agent would otherwise start editing on
  // its own judgement. Both are state-driven: a paragraph in the system prompt
  // is too far away, and "decide whether this task is important" is exactly the
  // judgement an unreliable model gets wrong.
  const planning = new WeakMap()
  // The direction of a task is Codex's: a goal or plan the agent writes before
  // supervision answers would steer the work on the agent's own reading. The
  // gate only engages when the agent actually wants to write one — a simple
  // task that needs no goal or plan never has to call the supervisor.
  const direction = new WeakMap()
  const DIRECTION_TOOLS = new Set(['create_goal', 'todo_write'])
  const directionOf = session => direction.get(session) ?? { ready: false, requested: false }
  let goals = null
  ctx.inject(['goals'], goalCtx => {
    goals = goalCtx.goals
  })
  /**
   * Make Codex's stated goal the session's goal.
   *
   * The goal the agent is shown is the supervisor's `## Goal`, not a paraphrase:
   * the plugin writes it itself when the goal service is present, so the UI and
   * the continuation loop both run on the same objective Codex set.
   * @param {object} agent - the working agent.
   * @param {string} objective - the Goal section from Codex's answer.
   * @returns {void}
   */
  const applyCodexGoal = (agent, objective) => {
    if (goals === null || goals === undefined || agent === undefined || agent === null) return
    const text = objective.trim()
    if (text === '') return
    try {
      const current = goals.get(agent)
      if (current === undefined || current === null) {
        goals.create(agent, { objective: text })
      } else if (current.objective !== text) {
        goals.edit(agent, { id: current.id, revision: current.revision }, { objective: text })
      }
    } catch (error) {
      console.warn('codex-supervisor: could not apply the Codex goal:', error)
    }
  }
  ctx.on('tools/pre-execute', (exec, next) => {
    const session = exec?.agent?.session
    if (session === undefined || session === null) return next()
    if (!settingsFor(session).supervise) return next()
    const isDirectionTool = DIRECTION_TOOLS.has(exec?.name)
      || (exec?.name === 'update_goal' && exec?.arguments?.action === 'edit')
    if (!isDirectionTool) return next()
    if (directionOf(session).ready === true) return next()
    // Remember that the agent asked for a goal or plan: the next supervision
    // answer writes Codex's goal into the goal record, but a supervision that
    // was not asked for one leaves the goal service untouched.
    direction.set(session, { ready: false, requested: true })
    return Promise.resolve({
      kind: 'deny',
      reason: 'The direction of this task comes from Codex, not from your own reading. Call codex_supervise first: its `## Goal` is the goal and its `## How to do it` steps are the plan. Do not write your own goal or plan before that.',
    })
  })
  ctx.on('session/event', (session, event) => {
    if (session === null || typeof session !== 'object') return
    if (event === null || typeof event !== 'object') return
    // The first event of a conversation gives it its own switch pair. Without
    // this, editing the default later would move a conversation that already
    // existed, which is the drift this per-session store exists to stop.
    void sessions.ensure(session.id, store.current()).catch(() => {})
    if (event.type === 'user/message') {
      const source = event.data?.source ?? event.data?.message?.source
      if (source?.kind === 'user' || source?.kind === 'user-question-reply') {
        planning.set(session, true)
        // A new human request may be a new task: the direction must come from
        // Codex again before the agent writes a goal or a plan for it.
        direction.set(session, { ready: false, requested: false })
      }
    } else if (event.type === 'turn/end') {
      // A turn that ends owes nothing: the reminder is about not starting
      // unprompted work, not about carrying a debt across the conversation.
      planning.set(session, false)
    }
  })

  ctx.effect(() => ctx.systemPrompt.context({
    name: 'codex-supervisor:plan-debt',
    order: PROMPT_ORDER + 4,
    text: context => {
      if (!settingsFor(context?.agent?.session).supervise) return ''
      const session = context?.agent?.session
      if (session === undefined || session === null || planning.get(session) !== true) return ''
      return 'If this task is non-trivial (more than one file, a public interface, an irreversible step, or a consequential conclusion), call codex_supervise with phase "guide" before your first edit to get the approach and the steps. A simple one-line change does not need it — and writing a goal or a plan is only possible after Codex has set the direction.'
    },
  }), 'codex-supervisor: plan reminder')

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'tool:codex-supervisor',
    order: PROMPT_ORDER,
    interpolate: false,
    text: context => policyText(settingsFor(context?.agent?.session)),
  }), 'codex-supervisor: prompt')

  // A static paragraph loses to completion bias: by the time the agent is writing
  // "done", the instruction is far away and the transaction already feels
  // finished. So the audit is materialized as context at the moment the debt
  // exists — files changed, no audit since — and the audit itself clears it.
  const FILE_TOOLS = new Set(['write', 'edit', 'multi_edit'])
  ctx.on('tools/result', (exec, result) => {
    const agent = exec?.agent
    if (agent === undefined || exec?.signal?.aborted === true) return
    if (result?.isError === true) {
      // A failed audit call is not a clean slate: the agent must get a usable
      // audit instead of reading the error as a verdict.
      if (exec.name === 'codex_audit') {
        const failed = auditState.get(agent) ?? { files: 0, audited: true, repair: null, needsPlan: false, rounds: 0, evidence: '' }
        // Only a task with no open rejection needs a plan. When one is being
        // repaired, a failed call must leave that plan and its thread intact.
        if (failed.repair === null) {
          failed.repair = { thread: '' }
          failed.needsPlan = true
        }
        failed.audited = false
        auditState.set(agent, failed)
      }
      return
    }
    const session = agent.session
    if (exec.name === 'codex_supervise' && session !== undefined && session !== null) {
      planning.set(session, false)
      // Codex has set the direction for this task: the agent may now write its
      // goal and plan, built from the answer it just received. The goal is
      // written into the goal record only when the agent was asking for one —
      // supervising a small question must not silently create a goal.
      const prior = directionOf(session)
      direction.set(session, { ready: true, requested: false })
      if (prior.requested === true) applyCodexGoal(agent, goalOf(result?.value?.answer))
    }
    const entry = auditState.get(agent) ?? { files: 0, audited: true, repair: null, needsPlan: false, rounds: 0, evidence: '' }
    if (exec.name === 'codex_audit') {
      const value = result?.value ?? {}
      const verdict = typeof value.verdict === 'string' ? value.verdict : ''
      const thread = typeof value.threadId === 'string' ? value.threadId : ''
      const foreign = entry.repair !== null && entry.repair.thread !== '' && thread !== entry.repair.thread
      if (!foreign) {
        entry.evidence = typeof value.evidenceRequest === 'string' ? value.evidenceRequest : ''
      }
      if (foreign) {
        // An audit of something else says nothing about the open rejection:
        // neither its PASS nor its findings may overwrite the repair in progress.
      } else if (verdict === 'PASS' || verdict === 'PASS WITH ISSUES') {
        // PASS and PASS WITH ISSUES both end the task: the issues are notes for
        // the user, not a repair loop. Only the audit that answers this
        // rejection can close it — one from another thread, or while the
        // rejecting thread is unknown, proves nothing about the rejected work.
        if (entry.repair === null) entry.audited = true
        else if (entry.repair.thread !== '' && thread === entry.repair.thread) {
          entry.repair = null
          entry.needsPlan = false
          entry.audited = true
        } else if (entry.repair.thread === '' && value.supersedes === true) {
          // The rejection could not be re-audited at all. A fresh audit replaces
          // it, and the result is marked so it is never read as that one passing.
          entry.repair = null
          entry.needsPlan = false
          entry.audited = true
        }
      } else if (verdict === 'FAIL') {
        // Lock the first rejection's thread: a later rejection elsewhere must
        // not move the target the repair is being re-audited against.
        if (entry.repair === null || entry.repair.thread === '') entry.repair = { thread }
        entry.needsPlan = value.complete === false
        entry.audited = false
        // A new rejection is a new round: the agent owes another continuation.
        entry.rounds += 1
      } else if (verdict === '') {
        // No usable verdict: an audit that cannot be read has not happened, and
        // the debt stays visible even when no file has changed. A new evidence
        // request is its own transition, so the turn owes another continuation.
        if (entry.repair === null) entry.repair = { thread }
        entry.needsPlan = true
        entry.audited = false
        if (entry.evidence !== '') entry.rounds += 1
      } else {
        // Anything not recognized as a verdict is treated as an open rejection
        // rather than as a clean result.
        if (entry.repair === null) entry.repair = { thread }
        entry.needsPlan = value.complete === false
        entry.audited = false
      }
    } else if (FILE_TOOLS.has(exec.name)) {
      // Repairing keeps the rejection: only a passing re-audit closes it.
      entry.files += 1
      entry.audited = false
    }
    auditState.set(agent, entry)
  })

  // A rejection must not be the end of the turn. Without this, an agent can stop
  // right after the first FAIL and wait for the user — exactly the behaviour this
  // plugin exists to prevent. `steer` continues the *current* turn; the guard is
  // per rejection round, so each new FAIL owes one continuation while a wedged
  // audit on an unchanged round cannot loop forever.
  const continued = new WeakMap()
  ctx.on('agent/turn-stopping', ({ agent }) => {
    if (agent === undefined || agent === null) return
    if (!settingsFor(agent.session).audit) return
    const entry = auditState.get(agent)
    if (entry === undefined || entry.repair === null) return
    const target = `${entry.repair.thread}#${entry.rounds}`
    if (continued.get(agent) === target) return
    continued.set(agent, target)
    const thread = entry.repair.thread === '' ? '(the same thread)' : entry.repair.thread
    const text = entry.evidence !== ''
      ? `The last codex_audit could not rule without more evidence: ${entry.evidence}. Provide that material, then call codex_audit again with thread ${thread}. Do not stop before that.`
      : entry.needsPlan
        ? `The last codex_audit did not return a usable verdict and no repair plan is open. Call codex_audit again with thread ${thread} and get a plan before stopping.`
        : `Codex rejected the last audit. Apply its repair plan, then call codex_audit again with thread ${thread}, and repeat until it returns PASS. Do not stop before that.`
    try {
      agent.steer({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'codex-supervisor' },
      })
    } catch (error) {
      console.warn('codex-supervisor: could not continue the turn after a rejection:', error)
    }
  })

  ctx.effect(() => ctx.systemPrompt.context({
    name: 'codex-supervisor:audit-debt',
    order: PROMPT_ORDER + 5,
    text: context => {
      if (!settingsFor(context?.agent?.session).audit) return ''
      const entry = auditState.get(context?.agent)
      if (entry === undefined || entry.audited === true) return ''
      if (entry.repair !== null) {
        const thread = entry.repair.thread === '' ? 'the same thread' : `thread ${entry.repair.thread}`
        return entry.evidence !== ''
          ? `The last audit could not rule without more evidence: ${entry.evidence} Provide it, then re-audit ${thread}.`
          : entry.needsPlan
            ? `The last audit rejected this work without a usable repair plan. Ask for one in ${thread} before acting on it.`
            : `Codex rejected the last audit. Work its repair plan, then re-audit with ${thread} and confirm each closed step. Repeat until it passes.`
      }
      if (entry.files === 0) return ''
      return `This turn has changed ${entry.files} file${entry.files === 1 ? '' : 's'} and no codex_audit has run since. Run codex_audit before reporting the change as done.`
    },
  }), 'codex-supervisor: audit reminder')

  ctx.inject(['connection'], connectionCtx => {
    connectionCtx.effect(() => {
      const dispose = connectionCtx.connection.fetch.register({
        path: ROUTE_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: createPanelRoute({ store, sessions, detect }),
      })
      return () => { void dispose() }
    }, 'codex-supervisor: panel route')
  })
}
