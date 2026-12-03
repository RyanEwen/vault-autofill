import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'

// The shared flat-config skeleton (STYLE-3) without the React parts: this repo has no React.
export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      'dist/**',
      '.artifacts/**',
      'tmp/**',
      // Worktrees inside the checkout are other branches, linted there.
      '.worktrees/**',
      // Upstream VS Code type declarations, copied verbatim.
      'src/types/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { globals: { ...globals.node } },
  },
  {
    files: ['**/*.ts'],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    // Scripts injected into browser pages run in the page, not in Node.
    files: ['src/page/**/*.ts'],
    languageOptions: { globals: { ...globals.browser } },
  },
)
