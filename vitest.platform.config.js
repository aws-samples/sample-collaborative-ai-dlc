import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['lambda/shared/platform/test/**/*.test.js'],
    globalSetup: ['./test/platform-setup.js'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    maxWorkers: 2,
  },
});
