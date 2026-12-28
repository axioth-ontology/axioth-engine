// 린트: eslint의 권장 규칙 가운데 고장을 찾는 것만 쓴다(없는 이름, 쓰지 않는 변수, 닿지 않는 코드 등).
// 꾸밈과 정규식의 표기 취향은 보지 않는다. TypeScript 원본은 tsc로 검사하고, 생성된 모듈에는 아래 규칙을 적용한다.
import js from '@eslint/js';
import globals from 'globals';

export default [
  { ignores: ['**/node_modules/', 'dist/', '.cache/'] },
  js.configs.recommended,
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      'no-unused-vars': ['error', { args: 'none', caughtErrors: 'none', ignoreRestSiblings: true, varsIgnorePattern: '^_' }],
      'no-empty': ['error', { allowEmptyCatch: true }],
      // 제어 글자를 걸러 내는 정규식이 이 프로그램의 일이다.
      'no-control-regex': 'off',
      'no-irregular-whitespace': 'off',
      'no-regex-spaces': 'off',
      'no-useless-escape': 'off',
      'preserve-caught-error': 'off',
      'no-useless-assignment': 'off',
    },
  },
];
