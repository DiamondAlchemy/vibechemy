/**
 * AgentSetupService probes installed agent CLIs and their sign-in status. On macOS and Linux a
 * login shell supplies the PATH a GUI process can lack, including ~/.local/bin and
 * /opt/homebrew/bin. Windows loads windowsAgentProbe.ts on demand and runs the resolved programs
 * directly.
 *
 * Install and sign-in actions run visibly in a terminal pane. The probe checks file existence
 * without reading credential contents.
 */
import type { Preset } from '@shared/types'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { agentCatalogFor, type AgentStatus } from '../../shared/agents/catalog'
import type { WindowsProbeOptions } from './windowsAgentProbe'

const expand = (p: string): string => (p.startsWith('~') ? p.replace('~', homedir()) : p)

function loginShell(cmd: string, timeout: number): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('/bin/zsh', ['-lc', cmd], { timeout, windowsHide: true }, (err, stdout) =>
      resolve(err ? null : String(stdout).trim())
    )
  })
}

export interface AgentProbeOptions extends WindowsProbeOptions {
  /** Which probe to run (default process.platform). */
  platform?: NodeJS.Platform
}

export class AgentSetupService {
  constructor(
    private readonly livePresets: () => readonly Preset[],
    private readonly options: AgentProbeOptions = {}
  ) {}

  probeAll(): Promise<AgentStatus[]> {
    if ((this.options.platform ?? process.platform) === 'win32') {
      return import('./windowsAgentProbe').then((windows) =>
        windows.probeWindowsFamilies(agentCatalogFor(this.livePresets()), this.options)
      )
    }
    return Promise.all(
      agentCatalogFor(this.livePresets()).map(async (f): Promise<AgentStatus> => {
        const binPath = await loginShell(`command -v ${f.bin}`, 5_000)
        const installed = !!binPath
        // Version is best-effort decoration — a hanging/quirky CLI must never wedge the card.
        const version = installed ? await loginShell(`${f.bin} --version 2>/dev/null | head -1`, 8_000) : null
        let authed: boolean | null = null
        if (f.authFile) authed = existsSync(expand(f.authFile))
        else if (f.authCmd && installed) {
          const out = await loginShell(f.authCmd.cmd, 10_000)
          authed = out === null ? null : new RegExp(f.authCmd.ok, 'i').test(out)
        }
        return {
          id: f.id,
          title: f.title,
          bin: f.bin,
          presets: f.presets,
          installed,
          version: version || null,
          authed,
          install: f.install,
          login: f.login,
          note: f.note
        }
      })
    )
  }
}
