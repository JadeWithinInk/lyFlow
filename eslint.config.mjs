import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default defineConfig(
  {
    ignores: ['**/node_modules/**', '**/dist/**'],
  },
  {
    linterOptions: { reportUnusedDisableDirectives: 'error' },
  },
  {
    files: ['{app,packages,examples}/**/*.{js,mjs}'],
    extends: [js.configs.recommended],
    languageOptions: {
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      'no-unused-vars': [
        'error',
        { varsIgnorePattern: '^_', argsIgnorePattern: '^_', ignoreRestSiblings: true },
      ],
    },
  },
  {
    files: ['{app,packages,examples}/**/*.{ts,tsx}'],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['packages/visualization/*.d.ts', 'packages/editor/*.d.ts'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // 传输层等按接口实现 Promise 方法，同步给出结果也写成 async，不要求函数体里必须有 await。
      '@typescript-eslint/require-await': 'off',
      // 未使用的局部变量和参数由 tsc 的 noUnusedLocals / noUnusedParameters 检查。
      '@typescript-eslint/no-unused-vars': 'off',
      // Zustand 的 action 用方法简写声明、用闭包实现，不依赖 this；规则在这里只有误报。
      '@typescript-eslint/unbound-method': 'off',
      '@typescript-eslint/no-floating-promises': [
        'error',
        {
          allowForKnownSafeCalls: [
            { from: 'package', package: 'node:test', name: ['test', 'describe', 'it', 'suite'] },
          ],
        },
      ],
    },
  },
  {
    files: ['{app,packages/editor,examples}/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat['recommended-latest']],
    rules: {
      // 以下两条只在启用 React Compiler 时有意义：一条报编译器放弃优化，一条要求把 effect 里的
      // 同步 setState 改成渲染期派生。项目没有启用编译器，这些写法在 React 18/19 下行为正确。
      'react-hooks/preserve-manual-memoization': 'off',
      'react-hooks/set-state-in-effect': 'off',
    },
  },
);
