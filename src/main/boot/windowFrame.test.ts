import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { windowFrameOptions } from './windowFrame'

describe('windowFrameOptions', () => {
  it('keeps the integrated title bar, traffic-light position, and autoHideMenuBar on macOS and Linux', () => {
    for (const platform of ['darwin', 'linux'] as const) {
      expect(windowFrameOptions(platform)).toEqual({
        autoHideMenuBar: true,
        titleBarStyle: 'hiddenInset',
        trafficLightPosition: { x: 14, y: 13 }
      })
    }
  })

  it('uses the default window frame and keeps the menu bar visible on Windows', () => {
    expect(windowFrameOptions('win32')).toEqual({ autoHideMenuBar: false })
  })

  it('is spread into the main window options with the real platform and no hardcoded autoHideMenuBar', () => {
    const index = readFileSync(resolve('src/main/index.ts'), 'utf8')
    const window = index.slice(index.indexOf('mainWindow = new BrowserWindow({'))
    expect(window.slice(0, window.indexOf('webPreferences'))).toContain('...windowFrameOptions(process.platform),')
    expect(index).not.toMatch(/titleBarStyle|trafficLightPosition|autoHideMenuBar/)
  })
})
