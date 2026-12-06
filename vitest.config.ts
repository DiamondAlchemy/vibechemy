import { resolve } from 'path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: { alias: { '@shared': resolve('src/shared') } },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'launcher/**/*.test.mjs'],
    setupFiles: ['src/testSetup.ts'],
    globalSetup: ['src/testGlobalSetup.ts'],
    pool: 'forks' // native modules (better-sqlite3, node-pty) are happier in forked processes
  }
})
