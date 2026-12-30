import eslint from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'node_modules', 'coverage', 'test-results', 'playwright-report'] },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
  },
  {
    files: ['tests/**/*.{ts,tsx}'],
    ignores: ['tests/support/listen.ts'],
    rules: {
      'no-restricted-syntax': ['error', {
        selector: "CallExpression[callee.property.name='listen']",
        message: "Test servers start with `serve(app)` from tests/support/listen.ts: a bare listen() binds '::', so another process can own the same port on 127.0.0.1 and the test's fetch reaches it.",
      }],
    },
  },
);
