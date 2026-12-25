import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/unit/**/*.test.ts'] } },
      {
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts'],
          // One database for all files. Each creates its own users and orders, so they can run in parallel.
          globalSetup: 'test/global-setup.ts',
        },
      },
    ],
  },
});
