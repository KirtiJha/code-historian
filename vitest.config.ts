import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Only run our unit tests for pure, dependency-free modules. Anything that
    // imports the `vscode` module is exercised manually / via the extension host.
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
