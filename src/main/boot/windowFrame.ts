/**
 * The main window's frame options per platform. macOS (and Linux, unchanged)
 * get the integrated title bar with the traffic lights over our custom
 * .titlebar and an auto-hidden menu bar; Windows gets the default frame with
 * its normal window buttons and a visible menu bar (`autoHideMenuBar: false`)
 * so `File > Quit and Close All Panes...` is always on screen without Alt.
 * Pure: type-only Electron import.
 */
import type { BrowserWindowConstructorOptions } from 'electron'

export type WindowFrameOptions = Pick<
  BrowserWindowConstructorOptions,
  'titleBarStyle' | 'trafficLightPosition' | 'autoHideMenuBar'
>

export function windowFrameOptions(platform: NodeJS.Platform): WindowFrameOptions {
  if (platform === 'win32') return { autoHideMenuBar: false }
  return { autoHideMenuBar: true, titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 13 } }
}
