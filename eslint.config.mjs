import tseslint from 'typescript-eslint'
export default [
  { ignores: ['dist/**'] },
  { files: ['src/**/*.ts'], languageOptions: { parser: tseslint.parser }, plugins: { '@typescript-eslint': tseslint.plugin }, rules: { '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }], 'no-debugger': 'error' } },
  { files: ['test/**/*.mjs'], rules: { 'no-debugger': 'error' } },
]
