import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import security from 'eslint-plugin-security';
import tseslint from 'typescript-eslint';

/**
 * Lint policy.
 *
 * The rules that are errors rather than warnings are the ones that have a
 * security or correctness consequence. Style is Prettier's job and is
 * switched off here so the two never argue.
 */
export default tseslint.config(
  {
    ignores: ['**/dist/**', '**/.next/**', '**/node_modules/**', '**/coverage/**'],
  },

  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  security.configs.recommended,

  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // --- Correctness ------------------------------------------------------
      // An unawaited promise in a handler is a silent failure and, in a
      // transaction, a connection leak.
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/require-await': 'error',

      // --- Type safety ------------------------------------------------------
      // `any` in a request handler is how unvalidated input reaches a query.
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unsafe-assignment': 'error',
      '@typescript-eslint/no-unsafe-argument': 'error',
      '@typescript-eslint/no-unsafe-member-access': 'error',
      '@typescript-eslint/no-unsafe-return': 'error',
      // A non-null assertion on request input asserts something the type
      // system cannot see and the attacker controls.
      '@typescript-eslint/no-non-null-assertion': 'warn',

      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],

      // --- Security ---------------------------------------------------------
      'security/detect-object-injection': 'off', // too noisy; covered by types
      'security/detect-non-literal-fs-filename': 'error',
      'security/detect-child-process': 'error',
      'security/detect-eval-with-expression': 'error',
      'security/detect-unsafe-regex': 'error',
      'security/detect-possible-timing-attacks': 'warn',

      // Never compare secrets with ==; see HashService and SignatureService.
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-console': ['warn', { allow: ['error', 'warn'] }],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
    },
  },

  /**
   * Files outside a TypeScript project: config files, and the package test
   * files that tsconfig excludes from the build. Type-aware rules need a
   * program, so they are switched off here rather than left to fail parsing.
   */
  {
    files: ['**/*.mjs', '**/*.js', '**/*.test.ts'],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: {
      // Config files run in Node, so `process` and friends are legitimate.
      // Without the TypeScript program, the base `no-undef` rule has no other
      // way to know that.
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        __dirname: 'readonly',
        module: 'writable',
        require: 'readonly',
      },
    },
  },

  // Tests may be looser: fixtures legitimately use loose types.
  {
    files: ['**/*.test.ts', '**/*.spec.ts', '**/test/**'],
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-non-null-assertion': 'off',
      'no-console': 'off',
    },
  },

  // Migrations and scripts run outside the app and write to stdout.
  {
    files: ['**/migrate.ts', '**/seed.ts', '**/scripts/**'],
    rules: {
      'no-console': 'off',
      'security/detect-non-literal-fs-filename': 'off',
    },
  },

  prettier,
);
