import { defineConfig } from 'vitest/config';
export default defineConfig({test:{include:['packages/**/*.test.ts','apps/**/*.test.ts','evals/**/*.test.ts'],exclude:['**/node_modules/**','**/dist/**','apps/web/**'],testTimeout:15000}});
