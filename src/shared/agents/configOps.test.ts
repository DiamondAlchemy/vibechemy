import { describe, it, expect } from 'vitest'
import {
  applyConfigAction,
  agentConfigSnapshot,
  configActionRequiresConfirm,
  HIDDEN_CUSTOM_AGENT_COMMAND,
  type AgentConfigAction
} from './configOps'
import { DEFAULT_OPENCODE_MODELS, OPENCODE_MODELS_KEY, parseOpencodeModels, presetsFromModels } from './opencode'
import { CUSTOM_AGENTS_KEY } from './custom'
import { PROFILES_KEY } from './profiles'

const store = (init: Record<string, string> = {}): { read: (k: string) => string | null; map: Map<string, string> } => {
  const map = new Map(Object.entries(init))
  return { read: (k) => map.get(k) ?? null, map }
}

describe('configActionRequiresConfirm', () => {
  it('requires confirmation for arbitrary-exec creation and destructive removes only', () => {
    const required: AgentConfigAction['action'][] = [
      'add_custom_agent',
      'remove_custom_agent',
      'remove_account',
      'remove_opencode_model'
    ]
    const benign: AgentConfigAction['action'][] = [
      'set_model',
      'add_opencode_model',
      'add_account',
      'rename_account',
      'set_account_role'
    ]

    for (const action of required) expect(configActionRequiresConfirm(action), action).toBe(true)
    for (const action of benign) expect(configActionRequiresConfirm(action), action).toBe(false)
  })
})

describe('applyConfigAction', () => {
  it('set_model writes the model and/or effort keys', () => {
    const { read } = store()
    const r = applyConfigAction(read, {
      action: 'set_model',
      family: 'codex',
      role: 'lead',
      model: 'gpt-5.6-sol',
      effort: 'ultra'
    })
    expect(r.writes).toEqual([
      { key: 'agent.model.codex.lead', value: 'gpt-5.6-sol' },
      { key: 'agent.effort.codex.lead', value: 'ultra' }
    ])
    expect(() => applyConfigAction(read, { action: 'set_model', family: 'claude', role: 'lead' })).toThrow(
      /provide model/
    )
  })
  it('add_opencode_model appends to the DEFAULT roster; duplicate slug rejected; remove by label', () => {
    const s = store()
    const add = applyConfigAction(s.read, {
      action: 'add_opencode_model',
      label: 'GLM 6',
      slug: 'zai-coding-plan/glm-6'
    })
    expect(add.writes[0].key).toBe(OPENCODE_MODELS_KEY)
    // An unset roster inherits the live defaults; adding a model must preserve them.
    const afterAdd = JSON.parse(add.writes[0].value) as { label: string }[]
    expect(afterAdd.slice(0, -1)).toEqual(DEFAULT_OPENCODE_MODELS)
    expect(afterAdd.at(-1)?.label).toBe('GLM 6')
    s.map.set(OPENCODE_MODELS_KEY, add.writes[0].value)
    expect(() =>
      applyConfigAction(s.read, { action: 'add_opencode_model', label: 'dupe', slug: 'zai-coding-plan/glm-6' })
    ).toThrow(/already exists/)
    const rm = applyConfigAction(s.read, { action: 'remove_opencode_model', ref: 'glm 6' })
    expect((JSON.parse(rm.writes[0].value) as { label: string }[]).map((m) => m.label)).not.toContain('GLM 6')
  })
  it('binds an OpenCode slug as one model argument rather than executable argv', () => {
    const slug = 'provider/model; touch /tmp/not-executed'
    const add = applyConfigAction(store().read, { action: 'add_opencode_model', label: 'Adversarial', slug })
    const preset = presetsFromModels(parseOpencodeModels(add.writes[0].value)).at(-1)!

    expect(preset.command).toBe('opencode')
    expect(preset.args).toEqual(['-m', slug])
  })
  it('custom agent add/remove round-trip', () => {
    const s = store()
    const add = applyConfigAction(s.read, { action: 'add_custom_agent', label: 'Aider', command: 'aider' })
    s.map.set(CUSTOM_AGENTS_KEY, add.writes[0].value)
    const rm = applyConfigAction(s.read, { action: 'remove_custom_agent', ref: 'aider' })
    expect(JSON.parse(rm.writes[0].value)).toEqual([])
    expect(() => applyConfigAction(s.read, { action: 'remove_custom_agent', ref: 'ghost' })).toThrow(/not found/)
  })
  it('account add/rename/role/remove — sign-in stays a human step (summary says so)', () => {
    const s = store()
    const add = applyConfigAction(s.read, { action: 'add_account', label: 'Work Claude', accountRole: 'both' })
    expect(add.summary).toMatch(/Sign in/)
    s.map.set(PROFILES_KEY, add.writes[0].value)
    const ren = applyConfigAction(s.read, { action: 'rename_account', ref: 'work claude', label: 'Team Claude' })
    s.map.set(PROFILES_KEY, ren.writes[0].value)
    const role = applyConfigAction(s.read, {
      action: 'set_account_role',
      ref: 'Team Claude',
      accountRole: 'orchestrator'
    })
    s.map.set(PROFILES_KEY, role.writes[0].value)
    const parsed = JSON.parse(s.map.get(PROFILES_KEY)!)
    expect(parsed[0].label).toBe('Team Claude')
    expect(parsed[0].role).toBe('orchestrator')
    const rm = applyConfigAction(s.read, { action: 'remove_account', ref: 'team claude' })
    expect(JSON.parse(rm.writes[0].value)).toEqual([])
    // macOS and Linux delete the saved login after the save, best effort; Windows saves only after the folder is gone.
    expect(rm.summary).toBe(
      'removed account "Team Claude" (its chips are gone; its saved login is deleted with it, best effort)'
    )
    const onWindows = applyConfigAction(s.read, { action: 'remove_account', ref: 'team claude' }, 'win32')
    expect(onWindows.summary).toBe(
      'removed account "Team Claude" (its chips are gone; its saved login, if it had one, was deleted)'
    )
  })
})

describe('agentConfigSnapshot', () => {
  it('reports effective models (settings override defaults) + rosters', () => {
    const s = store({ 'agent.model.claude.lead': 'claude-successor-6' })
    const snap = agentConfigSnapshot(s.read)
    expect(snap.models.find((m) => m.family === 'claude' && m.role === 'lead')!.model).toBe('claude-successor-6')
    expect(snap.models.find((m) => m.family === 'claude' && m.role === 'worker')!.model).toBe('opus')
    expect(Array.isArray(snap.opencodeModels)).toBe(true)
    expect(snap.accounts).toEqual([])
  })

  it('redacts custom commands on request without changing labels or stored data', () => {
    const command = 'agent --api-key inline-secret'
    const raw = JSON.stringify([{ id: 'custom-secret-agent', label: 'Secret Agent', command }])
    const s = store({ [CUSTOM_AGENTS_KEY]: raw })

    expect(agentConfigSnapshot(s.read).customAgents[0].command).toBe(command)
    expect(agentConfigSnapshot(s.read, { redactCommands: true }).customAgents).toEqual([
      { id: 'custom-secret-agent', label: 'Secret Agent', command: HIDDEN_CUSTOM_AGENT_COMMAND }
    ])
    expect(s.map.get(CUSTOM_AGENTS_KEY)).toBe(raw)
  })
})
