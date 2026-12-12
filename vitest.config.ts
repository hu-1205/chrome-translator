import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'happy-dom',
    globals: true,
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    exclude: ['tests/e2e/**', 'node_modules/**', '.output/**', '.wxt/**'],
    setupFiles: ['tests/setup/chrome-mock.ts'],
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html', 'lcov'],
      include: ['utils/**/*.ts', 'entrypoints/content/domain.ts', 'entrypoints/content/page-translator.ts'],
      exclude: ['**/*.d.ts', 'utils/types.ts'],
    },
  },
});
