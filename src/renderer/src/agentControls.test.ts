import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { Preset, SessionRecord } from '@shared/types'
import { summonOrchestrator } from './summonOrchestrator'
import { CommandBar } from './components/CommandBar'
import { OrchestratorDock } from './components/OrchestratorDock'

vi.mock('./api', () => ({ api: {} }))
vi.mock('./components/TerminalPane', () => ({ TerminalPane: () => null }))
vi.mock('./components/TombstonePane', () => ({ TombstonePane: () => null }))

describe('agent controls', () => {
  it('activates the spawned lead before a failing refresh and keeps the summon error clear', async () => {
    const lead = { id: 'lead' } as SessionRecord
    const activate = vi.fn()
    const showError = vi.fn()
    const refresh = vi.fn().mockRejectedValue(new Error('refresh failed'))
    await summonOrchestrator(async () => lead, activate, refresh, showError)
    expect(activate).toHaveBeenCalledExactlyOnceWith(lead)
    expect(refresh).toHaveBeenCalledOnce()
    expect(activate).toHaveBeenCalledBefore(refresh)
    expect(showError).not.toHaveBeenCalled()
  })

  it('reports a failed spawn and leaves selection and refresh alone', async () => {
    const activate = vi.fn()
    const refresh = vi.fn()
    const showError = vi.fn()
    await summonOrchestrator(vi.fn().mockRejectedValue(new Error('spawn failed')), activate, refresh, showError)
    expect(showError).toHaveBeenCalledExactlyOnceWith('spawn failed')
    expect(activate).not.toHaveBeenCalled()
    expect(refresh).not.toHaveBeenCalled()
  })

  it('updates the command bar when the parent supplies new presets', () => {
    const render = (presets: Preset[]): string =>
      renderToStaticMarkup(createElement(CommandBar, { projectId: null, presets, onRan: () => {} }))
    const shell: Preset = { id: 'shell', name: 'Shell', command: 'sh', args: [], env: {} }
    expect(render([])).not.toContain('Shell</button>')
    expect(render([shell])).toContain('Shell</button>')
    expect(render([])).not.toContain('Shell</button>')
  })

  it('shows a failed summon in the dock even when no lead was opened', () => {
    const html = renderToStaticMarkup(
      createElement(OrchestratorDock, {
        orchestrators: [],
        activeOrch: null,
        presets: [],
        leadIds: [],
        onSelectOrch: () => {},
        onCloseOrch: () => {},
        onSummon: () => {},
        summonError: 'The selected agent could not start.'
      })
    )
    expect(html).toContain('role="alert">The selected agent could not start.')
  })
})
