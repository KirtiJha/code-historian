import { defineConfig } from 'vitest/config';
import * as path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      // Stub the VS Code API so modules that transitively import it (e.g. the
      // logger) can be exercised in a plain Node test environment.
      vscode: path.resolve(__dirname, 'test/stubs/vscode.ts'),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
  },
});
