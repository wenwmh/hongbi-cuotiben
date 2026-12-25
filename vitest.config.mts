import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/schema/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', 'apps/web/**'],
    testTimeout: 15000,
  },
});
