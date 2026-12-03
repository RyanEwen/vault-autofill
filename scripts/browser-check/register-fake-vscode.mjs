import { registerHooks } from 'node:module'

/** Resolves `vscode` to the stand-in for both `require` and `import`, for running controllers outside VS Code. */
const fake = new URL('./fake-vscode.mjs', import.meta.url).href

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'vscode') {
      return { url: fake, format: 'module', shortCircuit: true }
    }
    return next(specifier, context)
  },
})
