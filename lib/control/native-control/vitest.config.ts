// lib/control/native-control/vitest.config.ts
// Override vitest's parent-directory config discovery.
// Without this, vitest walks up to E:\god folder\vite.config.ts
// (Eddie's other project) and fails to load `vite` package.
//
// We use defineConfig from vitest/config, NOT vite, so we don't
// need vite as a runtime dependency.

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    testTimeout: 30_000,
    // Vitest's default reporter is fine; keep it terse for CI
    reporter: process.env.CI ? 'default' : 'verbose'
  },
  // No vite plugins. This is a pure TypeScript test run.
  // We deliberately don't extend the parent's react-based vite config.
});
