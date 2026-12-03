import { spawnSync } from 'node:child_process'
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'

/**
 * Packages the built extension as a `.vsix` under `.artifacts/packages/<version>/` (LAYOUT-10).
 * Run through `npm run package`, which builds in production mode first.
 *
 * The Marketplace shows a CHANGELOG.md, but the repo keeps one notes file per version
 * (release-notes/, REL-6, DOCS-11). So a CHANGELOG.md is assembled from those files for the
 * package only, and removed again afterwards; it is never committed.
 */

const { name, version } = JSON.parse(readFileSync('package.json', 'utf8'))
const outDir = `.artifacts/packages/${version}`
mkdirSync(outDir, { recursive: true })

/** Versions newest first, compared numerically part by part. */
const versions = readdirSync('release-notes')
  .filter((file) => /^\d+\.\d+\.\d+\.md$/.test(file))
  .map((file) => file.slice(0, -3))
  .sort((a, b) => {
    const left = a.split('.').map(Number)
    const right = b.split('.').map(Number)
    return right[0] - left[0] || right[1] - left[1] || right[2] - left[2]
  })

const changelog = ['# Changelog', '']
for (const entry of versions) {
  changelog.push(
    `## ${entry}`,
    '',
    readFileSync(`release-notes/${entry}.md`, 'utf8').trim(),
    '',
  )
}
writeFileSync('CHANGELOG.md', changelog.join('\n'))

try {
  const result = spawnSync(
    process.execPath,
    [
      'node_modules/@vscode/vsce/vsce',
      'package',
      '--no-dependencies',
      '--out',
      `${outDir}/${name}-${version}.vsix`,
    ],
    { stdio: 'inherit' },
  )
  process.exitCode = result.status ?? 1
} finally {
  rmSync('CHANGELOG.md', { force: true })
}
