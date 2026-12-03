import { context, build } from 'esbuild'

/**
 * Bundles the extension (Node, CommonJS) and the two scripts injected into pages (browser IIFEs,
 * loaded from `dist/page/` at activation).
 *
 * Flags: `--production` minifies and drops source maps; `--watch` rebuilds on change.
 */

const production = process.argv.includes('--production')
const watch = process.argv.includes('--watch')

const shared = {
  bundle: true,
  sourcemap: production ? false : 'inline',
  minify: production,
  logLevel: 'info',
  legalComments: 'none',
}

const builds = [
  {
    ...shared,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['vscode'],
  },
  {
    ...shared,
    entryPoints: ['src/page/autofill-world.ts', 'src/page/passkey-shim.ts'],
    outdir: 'dist/page',
    platform: 'browser',
    format: 'iife',
    target: 'chrome130',
    // Injected into every page, so no inline source maps there.
    sourcemap: false,
  },
]

if (watch) {
  for (const options of builds) {
    const watcher = await context(options)
    await watcher.watch()
  }
} else {
  await Promise.all(builds.map((options) => build(options)))
}
