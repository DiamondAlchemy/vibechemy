import { expect, it } from 'vitest'
import { SEED_PRESETS, shellCommand } from './seeds'

it('uses Windows PowerShell on Windows even with SHELL set', () => {
  expect(shellCommand('win32', {})).toBe('powershell.exe')
  expect(shellCommand('win32', { SHELL: '/bin/bash' })).toBe('powershell.exe')
})

it.each(['darwin', 'linux'] as const)('keeps the configured shell or zsh on %s', (platform) => {
  expect(shellCommand(platform, { SHELL: '/bin/fish' })).toBe('/bin/fish')
  expect(shellCommand(platform, {})).toBe('zsh')
})

it('uses the platform command in the shipped shell preset', () => {
  expect(SEED_PRESETS.find((p) => p.id === 'shell')?.command).toBe(shellCommand())
})
