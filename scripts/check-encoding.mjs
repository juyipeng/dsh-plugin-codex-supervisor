/**
 * Fail when a shipped text file contains a replacement character.
 *
 * A PowerShell read/replace/write round trip silently turned em dashes and
 * arrows into U+FFFD once; this catches that class of damage before it is
 * published, when it is cheap to fix and expensive to discover.
 * @module codex-supervisor/scripts/check-encoding
 */

import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const skip = new Set(['node_modules', '.git'])
const extensions = new Set(['.md', '.js', '.mjs', '.json', '.yml', '.yaml', '.svg'])
const failures = []

/**
 * Visit every text file below one directory.
 * @param {string} directory - directory to scan.
 * @returns {void}
 */
function walk(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue
    const full = join(directory, entry.name)
    if (entry.isDirectory()) {
      walk(full)
      continue
    }
    const dot = entry.name.lastIndexOf('.')
    if (dot === -1 || !extensions.has(entry.name.slice(dot))) continue
    const text = readFileSync(full, 'utf8')
    const bad = text.split('\n')
      .map((line, index) => ({ index, line }))
      .filter(item => item.line.includes('\uFFFD'))
    for (const item of bad) failures.push(`${relative(root, full)}:${item.index + 1}: ${item.line.trim().slice(0, 100)}`)
  }
}

walk(root)

if (failures.length > 0) {
  console.error(`encoding check failed: ${failures.length} line(s) contain U+FFFD\n${failures.join('\n')}`)
  process.exit(1)
}
console.log('encoding check passed')
