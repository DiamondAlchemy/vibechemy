import type { AgentStatus } from './catalog'

/**
 * What one Agents page card shows, decided from its probed row. Pure, so every
 * state is tested without a DOM; AgentsSection.tsx renders exactly these decisions. A row with
 * neither Windows field (`launcher`, `accountProfilesNote`), which is every macOS and Linux
 * row, gives the decisions the page made before the Windows work.
 */
export interface AgentCardView {
  /** The headline chip: its words, its colour class and, for the launcher state, a hover title. */
  chip: { text: string; tone: 'on' | 'warn' | 'off'; title?: string }
  /** The sign-in chip. */
  auth: { text: string; tone: 'on' | 'warn' | 'dim' }
  showInstall: boolean
  /** "no one-line installer — install per the vendor's docs". */
  showNoInstaller: boolean
  showLogin: boolean
  /** Windows launcher-only state (a launcher the host refuses): the note, the path set apart, and why. */
  launcherNote: { lead: string; path: string; tail: string } | null
  showOpencodeEditor: boolean
  showProfilesEditor: boolean
  /**
   * The account editor's Windows wording: its note takes the place of the per-pane switch line, the
   * sign-in line follows the Sign in help, and the chip titles name a sign-in file, not the
   * Keychain. null on macOS and Linux, where the editor shows exactly as before.
   */
  profilesOnWindows: { note: string; signIn: string; signedOutTitle: string; unknownTitle: string } | null
}

export const CLAUDE_SIGN_IN_WINDOWS_LINE = 'If no browser opens, copy the link shown in the pane into your browser.'
export const PROFILE_SIGNED_OUT_TITLE_WINDOWS = 'No sign-in found yet — press Sign in'
export const PROFILE_UNKNOWN_TITLE_WINDOWS = "Could not check this account's sign-in — try again"

/** The words of a refused Settings write, without Electron's "Error invoking remote method" prefix. */
export function settingsRefusalText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '')
}

export const LAUNCHER_CHIP_TEXT = 'launcher only'
export const LAUNCHER_CHIP_TITLE = 'Found, but the session host refuses to start it'

export function agentCardView(a: AgentStatus): AgentCardView {
  const launcherOnly = !a.installed && !!a.launcher
  const version = a.version ? a.version.slice(0, 24) : ''
  const profiles = a.id === 'claude' && a.installed
  return {
    chip: a.installed
      ? { text: `installed${version ? ` · ${version}` : ''}`, tone: 'on' }
      : launcherOnly
        ? { text: LAUNCHER_CHIP_TEXT, tone: 'warn', title: LAUNCHER_CHIP_TITLE }
        : { text: 'not installed', tone: 'off' },
    auth:
      a.authed === true
        ? { text: 'signed in', tone: 'on' }
        : a.authed === false
          ? { text: 'not signed in', tone: 'warn' }
          : { text: 'sign-in unknown', tone: 'dim' },
    showInstall: !a.installed && !launcherOnly && !!a.install,
    showNoInstaller: !a.installed && !launcherOnly && !a.install,
    showLogin: (a.installed || launcherOnly) && !!a.login && a.authed !== true,
    launcherNote: launcherOnly
      ? {
          lead: `Found only a launcher script${version ? ` (${version})` : ''} at`,
          path: a.launcher!,
          tail: `. Panes cannot start it: ${a.launcherRefusal ?? 'the session host refuses it'}.`
        }
      : null,
    showOpencodeEditor: a.id === 'opencode' && a.installed,
    showProfilesEditor: profiles,
    profilesOnWindows:
      profiles && a.accountProfilesNote
        ? {
            note: a.accountProfilesNote,
            signIn: CLAUDE_SIGN_IN_WINDOWS_LINE,
            signedOutTitle: PROFILE_SIGNED_OUT_TITLE_WINDOWS,
            unknownTitle: PROFILE_UNKNOWN_TITLE_WINDOWS
          }
        : null
  }
}
