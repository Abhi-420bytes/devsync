import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    // The VS Code extension's tests run against a stand-in for the `vscode` module (the real one exists only
    // inside VS Code's extension host).
    alias: { vscode: fileURLToPath(new URL('./apps/vscode-extension/test/fake-vscode.ts', import.meta.url)) },
  },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'services/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'tests/**/*.test.ts'],
    pool: 'forks',
    testTimeout: 15_000,
  },
});
