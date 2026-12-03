import { spawnSync } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

/**
 * Finds every `*.test.ts` and `*.test.mjs` by walking the tree (TEST-5) and runs them with Node's
 * test runner, using tsx for TypeScript (TEST-1).
 */

const root = process.cwd()
const skipped = new Set([
  'node_modules',
  'dist',
  '.artifacts',
  '.worktrees',
  '.git',
  'tmp',
])

/** Collects test files under a folder, skipping dependencies and build output. */
function findTests(folder) {
  const found = []
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (skipped.has(entry.name)) {
      continue
    }
    const path = join(folder, entry.name)
    if (entry.isDirectory()) {
      found.push(...findTests(path))
    } else if (/\.test\.(ts|mjs)$/.test(entry.name)) {
      found.push(relative(root, path))
    }
  }
  return found
}

const files = findTests(root).sort()
if (files.length === 0) {
  console.error('No test files found.')
  process.exit(1)
}

const result = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', ...files],
  { stdio: 'inherit' },
)
process.exit(result.status ?? 1)
