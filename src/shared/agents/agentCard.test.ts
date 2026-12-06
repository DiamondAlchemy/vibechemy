import { describe, expect, it } from 'vitest'
import { agentCardView, LAUNCHER_CHIP_TEXT, LAUNCHER_CHIP_TITLE, settingsRefusalText } from './agentCard'
import type { AgentStatus } from './catalog'

const row = (over: Partial<AgentStatus>): AgentStatus => ({
  id: 'codex',
  title: 'Codex',
  bin: 'codex',
  presets: [],
  installed: false,
  version: null,
  authed: null,
  ...over
})

/**
 * Pin the existing macOS and Linux card states for rows that carry neither Windows field.
 */
function before(a: AgentStatus): unknown {
  return {
    chip: {
      text: a.installed ? `installed${a.version ? ` · ${a.version.slice(0, 24)}` : ''}` : 'not installed',
      tone: a.installed ? 'on' : 'off'
    },
    auth: {
      text: a.authed === true ? 'signed in' : a.authed === false ? 'not signed in' : 'sign-in unknown',
      tone: a.authed === true ? 'on' : a.authed === false ? 'warn' : 'dim'
    },
    showInstall: !!(!a.installed && a.install),
    showNoInstaller: !a.installed && !a.install,
    showLogin: !!(a.installed && a.login && a.authed !== true),
    launcherNote: null,
    showOpencodeEditor: a.id === 'opencode' && a.installed,
    showProfilesEditor: a.id === 'claude' && a.installed,
    profilesOnWindows: null
  }
}

describe('agentCardView', () => {
  it('gives every row without the Windows fields exactly the decisions the page made before', () => {
    let checked = 0
    for (const id of ['claude', 'opencode', 'codex', 'grok'])
      for (const installed of [true, false])
        for (const version of [null, '', '1.2.3', 'a version string much longer than twenty-four'])
          for (const authed of [true, false, null])
            for (const install of [undefined, 'npm i -g x'])
              for (const login of [undefined, 'x login']) {
                const a = row({ id, installed, version, authed, install, login, note: 'n' })
                const view = agentCardView(a)
                expect(view, JSON.stringify(a)).toEqual(before(a))
                expect(view.chip, JSON.stringify(a)).not.toHaveProperty('title')
                checked++
              }
    expect(checked).toBe(4 * 2 * 4 * 3 * 2 * 2)
  })

  it('installed: green chip with the version, Log in until signed in, no Install', () => {
    const view = agentCardView(row({ installed: true, version: '0.172.0', install: 'irm x | iex', login: 'l' }))
    expect(view.chip).toEqual({ text: 'installed · 0.172.0', tone: 'on' })
    expect([view.showInstall, view.showNoInstaller, view.showLogin, view.launcherNote]).toEqual([
      false,
      false,
      true,
      null
    ])
    expect(agentCardView(row({ installed: true, login: 'l', authed: true })).showLogin).toBe(false)
  })

  it('launcher only (one the host refuses): short chip, the note with the reason, Log in, never Install', () => {
    const path = 'C:\\Profiles\\me\\AppData\\Roaming\\npm\\codex.cmd'
    const reason = 'its path holds a caret (^), which cmd.exe would read differently'
    const view = agentCardView(
      row({ launcher: path, launcherRefusal: reason, version: '0.1', login: `& "${path}" login`, authed: false })
    )
    expect(view.chip).toEqual({ text: LAUNCHER_CHIP_TEXT, tone: 'warn', title: LAUNCHER_CHIP_TITLE })
    expect(LAUNCHER_CHIP_TEXT).toBe('launcher only')
    expect(LAUNCHER_CHIP_TITLE).toBe('Found, but the session host refuses to start it')
    expect(view.showInstall).toBe(false)
    expect(view.showNoInstaller).toBe(false)
    expect(view.showLogin).toBe(true)
    expect(view.launcherNote).toEqual({
      lead: 'Found only a launcher script (0.1) at',
      path,
      tail: '. Panes cannot start it: its path holds a caret (^), which cmd.exe would read differently.'
    })
    // Even if a row carried an install line, the launcher state never offers it.
    expect(agentCardView(row({ launcher: path, install: 'irm x | iex' })).showInstall).toBe(false)
    expect(agentCardView(row({ launcher: path })).launcherNote).toMatchObject({
      lead: 'Found only a launcher script at',
      tail: '. Panes cannot start it: the session host refuses it.'
    })
  })

  it('not installed: Install when a line exists, the vendor-docs note when none, no Log in', () => {
    expect(agentCardView(row({ install: 'irm x | iex', login: 'l' }))).toMatchObject({
      chip: { text: 'not installed', tone: 'off' },
      showInstall: true,
      showNoInstaller: false,
      showLogin: false
    })
    expect(agentCardView(row({}))).toMatchObject({ showInstall: false, showNoInstaller: true })
  })

  it('a launcher field on an installed row changes nothing: installed wins', () => {
    const a = row({ installed: true, launcher: 'C:\\x\\codex.cmd', login: 'l' })
    expect(agentCardView(a)).toEqual(before(a))
  })

  it('shows the account editor on Windows with its Windows wording, and on macOS and Linux exactly as before', () => {
    const note = 'On Windows a pane keeps the account it started with.'
    const claude = row({ id: 'claude', installed: true, accountProfilesNote: note })
    expect(agentCardView(claude)).toMatchObject({
      showProfilesEditor: true,
      profilesOnWindows: {
        note,
        signIn: 'If no browser opens, copy the link shown in the pane into your browser.',
        signedOutTitle: 'No sign-in found yet — press Sign in',
        unknownTitle: "Could not check this account's sign-in — try again"
      }
    })
    expect(agentCardView({ ...claude, installed: false })).toMatchObject({
      showProfilesEditor: false,
      profilesOnWindows: null
    })
    expect(agentCardView({ ...claude, accountProfilesNote: undefined })).toMatchObject({
      showProfilesEditor: true,
      profilesOnWindows: null
    })
    // The OpenCode editor needs a native install, never a launcher.
    expect(agentCardView(row({ id: 'opencode', launcher: 'C:\\x\\opencode.cmd' })).showOpencodeEditor).toBe(false)
  })
})

describe('settingsRefusalText', () => {
  it("keeps the main process's sentence and drops Electron's prefix", () => {
    const sentence = 'Remove one account at a time. Nothing was changed.'
    expect(settingsRefusalText(new Error(`Error invoking remote method 'settings:set': Error: ${sentence}`))).toBe(
      sentence
    )
    expect(settingsRefusalText(new Error(sentence))).toBe(sentence)
    expect(settingsRefusalText('plain text')).toBe('plain text')
  })
})
