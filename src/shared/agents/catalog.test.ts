import { describe, it, expect } from 'vitest'
import { AGENT_CATALOG, agentCatalogFor, installLineFor, noteFor } from './catalog'
import { DEFAULT_OPENCODE_MODELS } from './opencode'
import { programArgs } from './windowsCommand'

describe('AGENT_CATALOG', () => {
  it('gives every family a title and a binary', () => {
    for (const f of AGENT_CATALOG) {
      expect(f.id, 'family id').toBeTruthy()
      expect(f.title, `title for ${f.id}`).toBeTruthy()
      expect(f.bin, `bin for ${f.id}`).toBeTruthy()
    }
  })

  it('titles name the FAMILY, never the models it happens to run', () => {
    // The OpenCode model roster is editable. Keep model names out of the family title so renaming
    // or removing a model immediately leaves the displayed list accurate.
    const opencode = AGENT_CATALOG.find((f) => f.id === 'opencode')!
    expect(opencode.title).toBe('OpenCode')

    // Generalised: no title may name a model from the editable roster, now or later.
    const modelWords = DEFAULT_OPENCODE_MODELS.flatMap((m) => m.label.split(/\s+/))
    for (const f of AGENT_CATALOG) {
      for (const w of modelWords) {
        expect(f.title.toLowerCase(), `${f.id} title must not name the model "${w}"`).not.toContain(w.toLowerCase())
      }
    }
  })

  it('keeps live preset membership for every family, including absolute commands and leads', () => {
    const presets = AGENT_CATALOG.map((f) => ({
      id: `live-${f.id}`,
      name: f.title,
      command: `/bin/${f.bin}`,
      args: [],
      env: {},
      isSeed: false
    }))
    const catalog = agentCatalogFor(presets)
    for (const f of catalog) expect(f.presets).toEqual([`live-${f.id}`])
    expect(agentCatalogFor([]).every((f) => f.presets.length === 0)).toBe(true)
    expect(agentCatalogFor([{ ...presets[0], command: 'claude-wrapper' }]).every((f) => f.presets.length === 0)).toBe(
      true
    )
  })

  it('has unique family ids', () => {
    const ids = AGENT_CATALOG.map((f) => f.id)
    expect(new Set(ids).size).toBe(ids.length)
  })
})

describe('install and sign-in lines per platform', () => {
  // The macOS and Linux strings the production Mac app types today, byte for byte.
  const POSIX = {
    claude: { install: 'npm i -g @anthropic-ai/claude-code', login: 'claude', auth: '~/.claude/.credentials.json' },
    codex: { install: 'npm i -g @openai/codex', login: 'codex login', auth: '~/.codex/auth.json' },
    cursor: {
      install: 'curl https://cursor.com/install -fsS | bash',
      login: 'cursor-agent login',
      auth: { cmd: 'cursor-agent status', ok: 'logged in' }
    },
    antigravity: { install: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', login: 'agy', auth: null },
    grok: { install: 'curl -fsSL https://x.ai/cli/install.sh | bash', login: 'grok', auth: null },
    kimi: {
      install: 'curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash',
      login: 'kimi login',
      auth: '~/.kimi-code/credentials/kimi-code.json'
    },
    opencode: {
      install: 'npm i -g opencode-ai',
      login: 'opencode auth login',
      auth: '~/.local/share/opencode/auth.json'
    }
  }
  const WINDOWS = {
    claude: 'irm https://claude.ai/install.ps1 | iex',
    codex: 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"',
    cursor: "irm 'https://cursor.com/install?win32=true' | iex",
    antigravity: 'irm https://antigravity.google/cli/install.ps1 | iex',
    grok: 'irm https://x.ai/cli/install.ps1 | iex',
    kimi: 'irm https://code.kimi.com/kimi-code/install.ps1 | iex',
    opencode: 'npm.cmd i -g opencode-ai'
  }

  it('keeps the macOS and Linux install, sign-in and probe strings exactly as they were', () => {
    expect(AGENT_CATALOG.map((f) => f.id)).toEqual(Object.keys(POSIX))
    for (const f of AGENT_CATALOG) {
      const want = POSIX[f.id as keyof typeof POSIX]
      expect(f.install, f.id).toBe(want.install)
      expect(f.login, f.id).toBe(want.login)
      for (const platform of ['darwin', 'linux']) expect(installLineFor(f, platform), f.id).toBe(want.install)
      if (typeof want.auth === 'string') expect(f.authFile, f.id).toBe(want.auth)
      else if (want.auth) expect(f.authCmd, f.id).toEqual(want.auth)
      else expect([f.authFile, f.authCmd], f.id).toEqual([undefined, undefined])
    }
  })

  it('gives each family its Windows line, which never needs bash or a bare npm', () => {
    for (const f of AGENT_CATALOG) {
      expect(installLineFor(f, 'win32'), f.id).toBe(WINDOWS[f.id as keyof typeof WINDOWS])
      expect(f.installWindows, f.id).not.toMatch(/\bbash\b|\bcurl\b|(^|[\s|;&])npm\s/)
    }
  })

  it('keeps every macOS and Linux card note exactly, and drops only the Homebrew hint on Windows', () => {
    const NOTES: Record<string, string | undefined> = {
      claude: 'type /login inside if it asks',
      codex: undefined,
      cursor: undefined,
      antigravity: 'first run signs in via Google; auth sits in the system keyring',
      grok: 'first run signs in via your X account; SuperGrok sub covers Grok image/video',
      kimi: 'signs in via the device-code flow; also on Homebrew as kimi-code',
      opencode: undefined
    }
    for (const f of AGENT_CATALOG) {
      for (const platform of ['darwin', 'linux']) expect(noteFor(f, platform), f.id).toBe(NOTES[f.id])
      const windows = noteFor(f, 'win32')
      expect(windows, f.id).toBe(f.id === 'kimi' ? 'signs in via the device-code flow' : NOTES[f.id])
      expect(windows ?? '', f.id).not.toMatch(/homebrew|brew /i)
    }
  })

  it('can run every sign-in and status line as its own program plus plain words, with no shell', () => {
    for (const f of AGENT_CATALOG) {
      if (f.login) expect(programArgs(f.login, f.bin), f.id).not.toBeNull()
      if (f.authCmd) expect(programArgs(f.authCmd.cmd, f.bin), f.id).not.toBeNull()
    }
  })
})
