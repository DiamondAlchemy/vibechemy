import { afterEach, expect, it, vi } from 'vitest'
import { initUpdater, installUpdateNow } from './updater'

const updater = vi.hoisted(() => ({
  on: vi.fn(),
  checkForUpdates: vi.fn(async () => {}),
  quitAndInstall: vi.fn(),
  autoDownload: false,
  autoInstallOnAppQuit: false
}))
vi.mock('electron', () => ({ app: { isPackaged: true } }))
vi.mock('electron-updater', () => ({ autoUpdater: updater }))

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!
afterEach(() => {
  Object.defineProperty(process, 'platform', platform)
  vi.useRealTimers()
  vi.clearAllMocks()
})

it('leaves a packaged Windows app on manual updates', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' })
  vi.useFakeTimers()
  initUpdater(() => null)
  await vi.advanceTimersByTimeAsync(60_000)
  installUpdateNow()
  expect(updater.on).not.toHaveBeenCalled()
  expect(updater.checkForUpdates).not.toHaveBeenCalled()
  expect(updater.quitAndInstall).not.toHaveBeenCalled()
})

it('keeps the packaged Mac check and explicit installation', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' })
  vi.useFakeTimers()
  initUpdater(() => null)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(updater.checkForUpdates).toHaveBeenCalledOnce()
  installUpdateNow()
  expect(updater.quitAndInstall).toHaveBeenCalledOnce()
})
