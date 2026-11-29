import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    passWithNoTests: true,
  },
  define: {
    __FC_RUNS__: Number(process.env.FC_RUNS ?? 300),
  },
});
