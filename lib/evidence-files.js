/**
 * Write the complete evidence record to disk so Codex can read what it needs by
 * absolute path instead of receiving one enormous prompt.
 *
 * The prompt then carries the short, authoritative parts (the human requests,
 * the agent's account) and an index of these files. Nothing is truncated: if
 * the record is large, the model chooses which file to open.
 * @module codex-supervisor/lib/evidence-files
 */
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, dirname } from 'node:path'

/** How many evidence bundles to keep on disk. */
const KEEP_BUNDLES = 40

/**
 * Join labeled blocks into a readable markdown file.
 * @param {Array<{title: string, items: string[], empty: string}>} groups - sections.
 * @returns {string} file text.
 */
function sections(groups) {
  const parts = []
  for (const group of groups) {
    const lines = group.items.length === 0 ? [group.empty] : group.items.map((item, index) => `${index + 1}. ${item}`)
    parts.push(`## ${group.title}\n\n${lines.join('\n\n')}`)
  }
  return parts.join('\n\n')
}

/**
 * Remove all but the newest bundles so the directory stays bounded.
 * @param {string} root - evidence root.
 */
function prune(root) {
  let names
  try {
    names = readdirSync(root)
  } catch {
    return
  }
  if (names.length <= KEEP_BUNDLES) return
  const ranked = names
    .map(name => ({ name, time: statSync(join(root, name)).mtimeMs }))
    .sort((left, right) => right.time - left.time)
  for (const stale of ranked.slice(KEEP_BUNDLES)) {
    try {
      rmSync(join(root, stale.name), { recursive: true, force: true })
    } catch {
      // A bundle that cannot be removed is not worth failing a consult over.
    }
  }
}

/**
 * Write one consult's evidence to its own directory.
 * @param {object} input - bundle inputs.
 * @param {string} input.root - directory that holds bundles.
 * @param {'supervise'|'audit'} input.role - which role is asking.
 * @param {object} input.record - the complete evidence record.
 * @returns {{dir: string, files: Array<{path: string, description: string}>}} the bundle.
 */
export function writeEvidenceBundle({ root, role, record, delta = false }) {
  const dir = join(root, `${role}-${Date.now()}-${randomUUID().slice(0, 8)}`)
  mkdirSync(dir, { recursive: true })
  const files = []
  const add = (name, text, description) => {
    const path = join(dir, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text, 'utf8')
    files.push({ path, description })
  }
  const fresh = delta ? 'new ' : ''

  const transcript = record.transcript ?? {}
  add('requests.md', sections([
    { title: 'Human requests (verbatim, oldest first)', items: transcript.requests ?? [], empty: delta ? 'No new human request since the last reply.' : 'No human request was recorded.' },
    { title: 'Latest assistant statement', items: (transcript.claims ?? []).slice(-1), empty: 'No assistant message was recorded.' },
  ]), `${(transcript.requests ?? []).length} ${fresh}human requests, verbatim`)

  add('activity.md', sections([
    { title: 'Tool calls (oldest first)', items: transcript.calls ?? [], empty: delta ? 'No new tool call since the last reply.' : 'No tool call was recorded.' },
    { title: 'Tool results (raw, oldest first)', items: transcript.results ?? [], empty: delta ? 'No new tool result since the last reply.' : 'No tool result was recorded.' },
  ]), `${(transcript.calls ?? []).length} ${fresh}tool calls, ${(transcript.results ?? []).length} ${fresh}results`)

  const workspace = record.workspace ?? {}
  if (workspace.repo === true) {
    add('workspace.md', sections([
      { title: 'git status', items: [workspace.status ?? ''], empty: '' },
      { title: 'git diff --stat', items: [workspace.diffStat ?? ''], empty: '' },
      { title: 'Diff note', items: workspace.note === undefined ? [] : [workspace.note], empty: 'The diff is complete.' },
    ]), 'git status and diff stat')
    add('diff.patch', workspace.diff ?? '', `diff against HEAD (${(workspace.diff ?? '').length} characters)`)
  }

  const quoted = record.files ?? []
  const failures = quoted.filter(block => typeof block.text !== 'string' || block.error !== undefined)
  const loaded = quoted.filter(block => typeof block.text === 'string' && block.error === undefined)
  if (loaded.length > 0) {
    const listing = loaded.map(block => {
      const range = block.firstLine === undefined ? '' : `:${block.firstLine}-${block.lastLine}`
      const why = block.why === undefined ? '' : ` — ${block.why}`
      return `${block.path}${range}${why}`
    })
    add('quoted-files.md', sections([
      { title: 'Quoted files requested by the agent', items: listing, empty: '' },
    ]), `${loaded.length} quoted files`)
    loaded.forEach((block, index) => {
      const base = block.path.split(/[\\/]/).pop() ?? 'file'
      const safe = base.replace(/[^\w.-]+/g, '_').slice(0, 60)
      const header = `# ${block.path}${block.firstLine === undefined ? '' : ` (lines ${block.firstLine}-${block.lastLine})`}\n`
      add(join('files', `${index + 1}-${safe}.txt`), `${header}\n${block.text}`, `quoted file: ${block.path}`)
    })
  }
  if (failures.length > 0) {
    add('quoted-files-errors.md', sections([
      {
        title: 'Quoted file requests that could not be loaded',
        items: failures.map(block => `${block.path}: ${block.error ?? 'no text'}`),
        empty: '',
      },
    ]), `${failures.length} quoted file requests failed`)
  }

  prune(root)
  return { dir, files }
}
