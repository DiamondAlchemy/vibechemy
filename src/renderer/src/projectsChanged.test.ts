import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

async function withNativeEvents(): Promise<{
  native: EventEmitter
  onProjectsChanged: (cb: () => void) => () => void
}> {
  const native = new EventEmitter()
  const subscribe = (name: string) => (cb: (value: unknown) => void) => {
    native.on(name, cb)
    return () => {
      native.off(name, cb)
    }
  }
  vi.stubGlobal('window', {
    api: Object.fromEntries(
      ['onData', 'onExit', 'onViewerFailed', 'onMcEvent'].map((n) => [n, subscribe(n)])
    )
  })
  const { onProjectsChanged } = await import('./projectsChanged')
  return { native, onProjectsChanged }
}

// A project registered through the control plane must refresh the sidebar, just as one registered
// with the New project button does.
describe('onProjectsChanged', () => {
  it('calls back on a projects event only, through the one shared native listener', async () => {
    const { native, onProjectsChanged } = await withNativeEvents()
    const sidebar = vi.fn()
    const app = vi.fn()
    const offSidebar = onProjectsChanged(sidebar)
    const offApp = onProjectsChanged(app)
    expect(native.listenerCount('onMcEvent')).toBe(1)
    native.emit('onMcEvent', { kind: 'sessions' })
    native.emit('onMcEvent', { kind: 'projects' })
    expect(sidebar).toHaveBeenCalledTimes(1)
    expect(app).toHaveBeenCalledTimes(1)
    offSidebar()
    native.emit('onMcEvent', { kind: 'projects' })
    expect(sidebar).toHaveBeenCalledTimes(1)
    expect(app).toHaveBeenCalledTimes(2)
    offApp()
    expect(native.listenerCount('onMcEvent')).toBe(0)
  })
})

// The views that keep their own copy of the project list must refresh it on that event. Read from the
// source, as App.header.test.ts does, so the wiring is checked without mounting the window.
describe('views holding a project list listen for projects events', () => {
  it.each(['components/Sidebar.tsx', 'App.tsx'])('%s', (file) => {
    const source = readFileSync(join(__dirname, file), 'utf8')
    expect(source).toMatch(/import \{ onProjectsChanged \} from '(\.\.\/|\.\/)projectsChanged'/)
    expect(source).toMatch(/onProjectsChanged\(/)
  })
})
