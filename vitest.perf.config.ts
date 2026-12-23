import { defineConfig } from 'vitest/config';

/** Performance budgets (`pnpm test:perf`): kept out of `pnpm test` so timing noise never fails the normal suite. */
export default defineConfig({
  test: { include: ['services/*/perf/**/*.perf.ts'], pool: 'forks', testTimeout: 120_000, hookTimeout: 120_000 },
});
