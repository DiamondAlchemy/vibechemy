import type { Preset } from '../types'

/**
 * Catalog of install and sign-in actions for each agent CLI. AgentSetupService probes the machine
 * and Settings renders the result. Vendor sign-in runs in a visible terminal pane. The authFile and
 * authCmd fields let the probe detect the resulting status.
 */

export interface AgentFamily {
  /** Stable id for the family (one card per family; a family can back several presets). */
  id: string
  title: string
  /**
   * Binary probed via a LOGIN shell (`zsh -lc`) — GUI apps don't see ~/.local/bin otherwise. On
   * Windows it is found by the session host's own rules instead (main/agents/programFinder.ts).
   */
  bin: string
  /** Preset ids this family powers (spawn chips, tombstone mapping). */
  presets: string[]
  /** Shell one-liner that installs the CLI (macOS and Linux); absent = point at vendor docs. */
  install?: string
  /**
   * The same for Windows, typed into a Windows PowerShell 5.1 pane, where script files (.ps1) are
   * blocked by the default execution policy and there is no bash. Absent = point at vendor docs.
   * Each line carries the page it was read on and the date; none of them has been run by us.
   */
  installWindows?: string
  /** The vendor's own interactive sign-in, run in a visible pane. */
  login?: string
  /**
   * Main expands the home-relative sign-in path via homedir(). Claude and Codex use these paths on
   * Windows. The Windows locations for Kimi and OpenCode still need verification.
   */
  authFile?: string
  /**
   * Fallback auth probe: run cmd, match output (case-insensitive regex source). On Windows the
   * words after the program name are passed to the resolved program with no shell (programArgs),
   * and `login` is typed as that program's full path plus the same words.
   */
  authCmd?: { cmd: string; ok: string }
  /** One-line operator hint shown on the card. */
  note?: string
  /** The same hint on Windows, where it differs (absent = `note`). */
  noteWindows?: string
}

export const AGENT_CATALOG: Omit<AgentFamily, 'presets'>[] = [
  {
    id: 'claude',
    title: 'Claude Code',
    bin: 'claude',
    install: 'npm i -g @anthropic-ai/claude-code',
    // Claude’s Windows PowerShell installer places claude.exe in %USERPROFILE%\.local\bin. See
    // code.claude.com/docs/en/setup.
    installWindows: 'irm https://claude.ai/install.ps1 | iex',
    login: 'claude',
    authFile: '~/.claude/.credentials.json',
    note: 'type /login inside if it asks'
  },
  {
    id: 'codex',
    title: 'Codex',
    bin: 'codex',
    install: 'npm i -g @openai/codex',
    // The Codex Windows standalone installer supplies its own execution-policy wrapper and installs
    // under %LOCALAPPDATA%\Programs\OpenAI\Codex\bin. See learn.chatgpt.com/docs/codex/cli.md.
    installWindows: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
    login: 'codex login',
    authFile: '~/.codex/auth.json'
  },
  {
    id: 'cursor',
    title: 'Cursor',
    bin: 'cursor-agent',
    install: 'curl https://cursor.com/install -fsS | bash',
    // Cursor’s native Windows installer documents the executable as agent. If it installs only
    // under that name, a cursor-agent probe can miss it. See cursor.com/docs/cli/installation.
    installWindows: "irm 'https://cursor.com/install?win32=true' | iex",
    login: 'cursor-agent login',
    authCmd: { cmd: 'cursor-agent status', ok: 'logged in' }
  },
  {
    id: 'antigravity',
    title: 'Antigravity',
    bin: 'agy',
    // Antigravity uses the system keyring. Keep the sign-in indicator neutral because there is no
    // file to probe. Running agy starts Google Sign-In.
    install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
    // Antigravity’s default binary directory is %LOCALAPPDATA%\agy\bin. Include it in the boot PATH
    // repair.
    installWindows: 'irm https://antigravity.google/cli/install.ps1 | iex',
    login: 'agy',
    note: 'first run signs in via Google; auth sits in the system keyring'
  },
  {
    id: 'grok',
    title: 'Grok Build (xAI)',
    bin: 'grok',
    // Grok prompts for X-account sign-in on first run. Keep the indicator neutral until the probe
    // has a confirmed way to detect sign-in.
    install: 'curl -fsSL https://x.ai/cli/install.sh | bash',
    // The Windows installer command comes from x.ai/cli.
    installWindows: 'irm https://x.ai/cli/install.ps1 | iex',
    login: 'grok',
    note: 'first run signs in via your X account; SuperGrok sub covers Grok image/video'
  },
  {
    id: 'kimi',
    title: 'Kimi Code',
    bin: 'kimi',
    // Official installer (code.kimi.com docs); also packaged in homebrew-core as kimi-code.
    install: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
    // The kimi-code README documents a PowerShell installer without specifying a Windows
    // installation directory.
    installWindows: 'irm https://code.kimi.com/kimi-code/install.ps1 | iex',
    login: 'kimi login',
    // v0.24+ credential store — the same artifact the Usage panel's Kimi adapter reads.
    authFile: '~/.kimi-code/credentials/kimi-code.json',
    note: 'signs in via the device-code flow; also on Homebrew as kimi-code',
    // Homebrew is macOS and Linux only.
    noteWindows: 'signs in via the device-code flow'
  },
  {
    id: 'opencode',
    title: 'OpenCode',
    bin: 'opencode',
    install: 'npm i -g opencode-ai',
    // Use npm.cmd so PowerShell can run the installer even when its execution policy blocks
    // npm.ps1. The resulting opencode.cmd launcher runs through cmd.exe. The OpenCode documentation
    // also offers Windows zip downloads.
    installWindows: 'npm.cmd i -g opencode-ai',
    login: 'opencode auth login',
    authFile: '~/.local/share/opencode/auth.json'
  }
]

/** Materialize installed-status membership from the registry populated by current settings. */
export function agentCatalogFor(presets: readonly Preset[]): AgentFamily[] {
  return AGENT_CATALOG.map((family) => ({
    ...family,
    presets: presets
      .filter((preset) => preset.command.trim().split('/').at(-1) === family.bin)
      .map((preset) => preset.id)
  }))
}

/** The install line for the machine the app runs on: the renderer receives one string. */
export function installLineFor(
  family: Pick<AgentFamily, 'install' | 'installWindows'>,
  platform: string
): string | undefined {
  return platform === 'win32' ? family.installWindows : family.install
}

/** The card hint for the machine the app runs on. */
export function noteFor(family: Pick<AgentFamily, 'note' | 'noteWindows'>, platform: string): string | undefined {
  return platform === 'win32' && family.noteWindows !== undefined ? family.noteWindows : family.note
}

/** Live status of one family, as probed on THIS machine. */
export interface AgentStatus {
  id: string
  title: string
  bin: string
  presets: string[]
  installed: boolean
  /**
   * Windows only, and only when no native program was found: the full path of a `.cmd` or `.bat`
   * launcher the session host refuses to start (a launcher it can start reads as installed). The
   * card says it is found but chips cannot start it; it never offers Install.
   */
  launcher?: string
  /** With `launcher`: why the session host refuses it, one plain clause from its own refusal. */
  launcherRefusal?: string
  /**
   * Set only by the Windows probe, on the Claude row: the line the account editor shows there in
   * place of the per-pane switch line (a running pane keeps the account it started with). Absent
   * on macOS and Linux, where the editor shows exactly as before.
   */
  accountProfilesNote?: string
  version: string | null
  /** true/false when probeable; null = no probe known (card shows —). */
  authed: boolean | null
  install?: string
  login?: string
  note?: string
}
