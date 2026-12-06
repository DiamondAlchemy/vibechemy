/**
 * Builds the application menu template.
 *
 * On the tmux backend (macOS and Linux defaults) the menu is unchanged:
 * Edit, View (without Chromium page-zoom bindings), Window, plus appMenu on macOS.
 * On the host backend (Windows, or dev with MC_SESSION_BACKEND=host) a File menu
 * adds "Quit and Close All Panes..." so the operator can stop the detached session host.
 */
import type { MenuItemConstructorOptions } from 'electron'
import type { SessionBackendKind } from '../sessions/selectBackend'

export interface AppMenuOptions {
  platform: NodeJS.Platform
  backendKind: SessionBackendKind
  onQuitAndCloseAllPanes?: () => void
}

export function buildAppMenuTemplate({
  platform,
  backendKind,
  onQuitAndCloseAllPanes
}: AppMenuOptions): MenuItemConstructorOptions[] {
  const menuTemplate: MenuItemConstructorOptions[] = [
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    { role: 'windowMenu' }
  ]

  if (backendKind === 'host') {
    menuTemplate.unshift({
      label: 'File',
      submenu: [
        {
          label: 'Quit and Close All Panes...',
          click: () => onQuitAndCloseAllPanes?.()
        }
      ]
    })
  }

  if (platform === 'darwin') menuTemplate.unshift({ role: 'appMenu' })
  return menuTemplate
}
