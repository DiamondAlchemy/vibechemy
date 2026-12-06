import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  parseArgs: vi.fn(),
  startServer: vi.fn(),
  failRead: [] as string[],
  failAppend: [] as string[],
  reads: 0
}))

vi.mock('./args', () => ({ parseArgs: h.parseArgs }))
vi.mock('./server', () => ({ startServer: h.startServer }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  const held = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: held`), { code })
  return {
    ...fs,
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      h.reads++
      const code = h.failRead.shift()
      if (code) throw held(code)
      return fs.readFileSync(...args)
    }) as typeof fs.readFileSync,
    appendFileSync: ((...args: Parameters<typeof fs.appendFileSync>) => {
      const code = h.failAppend.shift()
      if (code) throw held(code)
      return fs.appendFileSync(...args)
    }) as typeof fs.appendFileSync
  }
})

const tokenFile = fileURLToPath(import.meta.url)

function host(log?: string): { close: ReturnType<typeof vi.fn>; stop: () => void } {
  let stop!: () => void
  const closed = new Promise<void>((resolve) => (stop = resolve))
  const close = vi.fn(async () => {})
  h.parseArgs.mockReturnValue({ socket: 'unused', tokenFile, scrollback: 0, exitWhenEmpty: false, log })
  h.startServer.mockImplementation(async () => ({ closed, close }))
  return { close, stop }
}

async function runMain(): Promise<void> {
  vi.resetModules()
  await import('./main')
  await vi.waitFor(() => expect(h.startServer).toHaveBeenCalledOnce())
}

const exitCode = process.exitCode
afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  h.failRead.length = 0
  h.failAppend.length = 0
  h.reads = 0
  process.exitCode = exitCode
})

it('clears ELECTRON_RUN_AS_NODE before the host starts accepting requests', async () => {
  vi.stubEnv('ELECTRON_RUN_AS_NODE', '1')
  const { stop } = host()
  let flagAtStartup: string | undefined = 'unset'
  h.startServer.mockImplementationOnce(async () => {
    flagAtStartup = process.env.ELECTRON_RUN_AS_NODE
    return { closed: Promise.resolve(), close: async () => {} }
  })
  await runMain()
  stop()
  expect(flagAtStartup).toBeUndefined()
})

it('reads the key file again after a sharing violation on the first read', async () => {
  const { stop } = host()
  h.failRead.push('EBUSY')
  await runMain()
  stop()
  expect(h.reads).toBe(2)
  expect(h.startServer.mock.calls[0][0].token).toBe(
    (await vi.importActual<typeof import('node:fs')>('node:fs')).readFileSync(tokenFile, 'utf8').trim()
  )
})

it('gives up on the key file after the bounded retries, and never retries a missing one', async () => {
  host()
  h.failRead.push('EPERM', 'EPERM', 'EPERM')
  vi.resetModules()
  await import('./main')
  await vi.waitFor(() => expect(process.exitCode).toBe(1))
  expect(h.reads).toBe(3)
  expect(h.startServer).not.toHaveBeenCalled()

  process.exitCode = exitCode
  h.reads = 0
  h.failRead.push('ENOENT')
  vi.resetModules()
  await import('./main')
  await vi.waitFor(() => expect(process.exitCode).toBe(1))
  expect(h.reads).toBe(1)
})

it('keeps serving when host.log cannot be appended to, and stops cleanly', async () => {
  const { close, stop } = host('/unused/host.log')
  h.failAppend.push('EACCES', 'EACCES')
  await runMain()
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(close).not.toHaveBeenCalled()
  stop()
  await vi.waitFor(() => expect(close).toHaveBeenCalledOnce())
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(h.failAppend).toEqual([])
  expect(process.exitCode).toBe(exitCode)
})
