import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    name: 'autoapply/invariants',
    files: ['src/autoapply/**/*.ts', 'tests/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['tests/*.ts', 'tests/*/*.ts'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      'no-empty': ['error', { allowEmptyCatch: false }],
      // IMPORTANT: Keep all no-restricted-syntax selectors in this single block
      // because ESLint flat config replaces (does not merge) duplicate rule entries.
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'CallExpression[callee.property.name="catch"] > ArrowFunctionExpression[body.type="BlockStatement"][body.body.length=0]',
          message:
            'Silent .catch(() => {}) is banned. Use safeFieldOp() so failures are counted and logged to field-gaps.jsonl.',
        },
        {
          selector:
            'CallExpression[callee.property.name="catch"] > FunctionExpression[body.body.length=0]',
          message:
            'Silent .catch(function() {}) is banned. Use safeFieldOp() with typed error reasons.',
        },
        {
          selector: 'Literal[value="default_step"]',
          message:
            'Constant "default_step" hash is banned. Compute structural step fingerprint from URL + field keys.',
        },
      ],
    },
  }
);
