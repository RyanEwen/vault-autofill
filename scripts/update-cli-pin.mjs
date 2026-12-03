import { readFileSync, writeFileSync } from 'node:fs'

/**
 * Pins the Bitwarden CLI release the extension downloads, with the SHA-256 GitHub publishes for
 * each build, by rewriting CLI_PIN in src/vault/cli-installer.ts.
 *
 * Usage: node scripts/update-cli-pin.mjs [version]   (latest CLI release when no version is given)
 *
 * Only the "oss" builds are pinned: they contain Bitwarden's GPL-licensed code and nothing else.
 */

const FILE = 'src/vault/cli-installer.ts'
const PLATFORMS = {
  'linux-x64': 'linux',
  'linux-arm64': 'linux-arm64',
  'darwin-x64': 'macos',
  'darwin-arm64': 'macos-arm64',
  'win32-x64': 'windows',
}

/** Reads one page of releases, or a single release by tag. */
async function github(path) {
  const response = await fetch(
    `https://api.github.com/repos/bitwarden/clients/${path}`,
    {
      headers: { accept: 'application/vnd.github+json' },
    },
  )
  if (!response.ok) {
    throw new Error(`GitHub answered ${response.status} for ${path}`)
  }
  return response.json()
}

const requested = process.argv[2]
const release = requested
  ? await github(`releases/tags/cli-v${requested}`)
  : (await github('releases?per_page=30')).find(
      (entry) =>
        entry.tag_name.startsWith('cli-v') && !entry.prerelease && !entry.draft,
    )
if (!release) {
  throw new Error('No CLI release found')
}
const version = release.tag_name.replace(/^cli-v/, '')

const builds = {}
for (const [key, name] of Object.entries(PLATFORMS)) {
  const file = `bw-oss-${name}-${version}.zip`
  const asset = release.assets.find((entry) => entry.name === file)
  if (!asset?.digest?.startsWith('sha256:')) {
    throw new Error(
      `${file} is missing from ${release.tag_name}, or has no published SHA-256`,
    )
  }
  builds[key] = { file, sha256: asset.digest.slice('sha256:'.length) }
}

const source = readFileSync(FILE, 'utf8')
const start = source.indexOf('export const CLI_PIN = {')
const end = source.indexOf('\n}\n', start)
if (start < 0 || end < 0) {
  throw new Error(`Could not find CLI_PIN in ${FILE}`)
}

const lines = [
  'export const CLI_PIN = {',
  `  version: '${version}',`,
  '  builds: {',
]
for (const [key, build] of Object.entries(builds)) {
  lines.push(
    `    '${key}': {`,
    `      file: '${build.file}',`,
    `      sha256: '${build.sha256}',`,
    '    },',
  )
}
lines.push('  } as Record<string, { file: string; sha256: string }>,')
writeFileSync(
  FILE,
  source.slice(0, start) + lines.join('\n') + source.slice(end),
)
console.log(
  `Pinned Bitwarden CLI ${version}. Run npm run format, then npm run validate.`,
)
