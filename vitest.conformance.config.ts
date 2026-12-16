import { defineConfig } from 'vitest/config'
import path from 'path'

export default defineConfig({
  resolve: {
    alias: {
      '@sandbank.dev/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@sandbank.dev/daytona': path.resolve(__dirname, 'packages/daytona/src/index.ts'),
      '@sandbank.dev/e2b': path.resolve(__dirname, 'packages/e2b/src/index.ts'),
      '@sandbank.dev/flyio': path.resolve(__dirname, 'packages/flyio/src/index.ts'),
      '@sandbank.dev/tuist': path.resolve(__dirname, 'packages/tuist/src/index.ts'),
    },
  },
  test: {
    include: ['test/conformance/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 180_000,
  },
})
