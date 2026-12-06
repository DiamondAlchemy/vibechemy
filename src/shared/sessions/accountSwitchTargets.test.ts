import { expect, it } from 'vitest'
import { claudeAccountTargets } from './accountSwitchTargets'
const profiles = [
  { id: 'p1', label: 'Personal', agentId: 'claude' },
  { id: 'p2', label: 'Work', agentId: 'claude' }
]
it('offers one explicit isolation action only for a legacy row on the existing same store', () => {
  expect(claudeAccountTargets({ presetId: 'profile-p1-orch', accountProfileId: null }, profiles)).toEqual([
    { id: 'p1', label: "Isolate this pane's login (restart in place)", isolate: true },
    { id: null, label: 'Default login' },
    { id: 'p2', label: 'Work' }
  ])
  expect(claudeAccountTargets({ presetId: 'orchestrator', accountProfileId: 'p1' }, profiles)).toEqual([
    { id: null, label: 'Default login' },
    { id: 'p2', label: 'Work' }
  ])
})
