import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  // 1. Globally ignore build output and dependency directories
  {
    ignores: ['dist/**', 'node_modules/**', 'build/**', 'packages/*/dist/**'],
  },

  // 2. Official ESLint base JS recommended rules
  js.configs.recommended,

  // 3. Official TypeScript recommended rules
  ...tseslint.configs.recommended,

  // 4. Custom / fine-tuned rules
  {
    files: ['**/*.ts', '**/*.tsx'],
    rules: {
      // Allow console.log (some presets may warn by default)
      'no-console': 'off',
      // Leave unused-variable checking to the TS-aware rule
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      // Allow explicit `any` (configurable; strict projects may set 'warn' or 'error')
      '@typescript-eslint/no-explicit-any': 'warn',
    },
  },

  // 5. Architectural boundary: client session domain must not import client bot UI layer
  {
    files: ['packages/client/src/session/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '../bot',
                '../bot/*',
                '../../bot',
                '../../bot/*',
                '../../../bot',
                '../../../bot/*',
              ],
              message: 'packages/client/src/session must not import from packages/client/src/bot.',
            },
          ],
        },
      ],
    },
  },

  // 6. Architectural boundary: client low-level modules must not import session or bot layers
  {
    files: [
      'packages/client/src/agent/**/*.ts',
      'packages/client/src/git/**/*.ts',
      'packages/client/src/archive/**/*.ts',
      'packages/client/src/workspace/**/*.ts',
      'packages/client/src/zentao/**/*.ts',
    ],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '../session',
                '../session/*',
                '../../session',
                '../../session/*',
                '../../../session',
                '../../../session/*',
                '../bot',
                '../bot/*',
                '../../bot',
                '../../bot/*',
                '../../../bot',
                '../../../bot/*',
              ],
              message:
                'Client low-level modules (agent, git, archive, workspace, zentao) must not import from packages/client/src/session or packages/client/src/bot.',
            },
          ],
        },
      ],
    },
  },
);
