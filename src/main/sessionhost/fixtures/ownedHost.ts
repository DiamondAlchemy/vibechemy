// Test entry only. The production host outlives its app. A test host belongs
// to the suite runner even when the test deliberately kills its Electron app.
import '../main'
import { createConnection } from 'node:net'

declare const TEST_RUNNER_PORT: number
const owner = createConnection(TEST_RUNNER_PORT, '127.0.0.1')
owner.unref()
// Losing the runner, including a reset, goes through the same close handler.
owner.on('error', () => owner.destroy())
owner.once('close', function stop(): void {
  if (process.listenerCount('SIGTERM')) process.emit('SIGTERM', 'SIGTERM')
  else setTimeout(stop, 25).unref() // The host may still be opening its listener.
})
