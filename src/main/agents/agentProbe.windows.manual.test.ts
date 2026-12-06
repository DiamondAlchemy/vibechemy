/**
 * MANUAL, READ-ONLY check of the Agents page probe on a real Windows machine.
 * Skipped everywhere else, and on Windows unless MC_AGENT_PROBE=1. Run from the repository root in PowerShell using a scratch folder:
 *
 *   $env:TEMP = $env:TMP = 'C:\work\vibechemy-tests\tmp-agentprobe'; mkdir $env:TEMP -Force | Out-Null
 *   $env:MC_AGENT_PROBE = '1'
 *   node node_modules\vitest\vitest.mjs run src/main/agents/agentProbe.windows.manual.test.ts
 *
 * It prints one line per agent family, read from the row the page receives: installed / launcher
 * only / not found, the resolved path, the first line of `--version`, whether the sign-in file
 * exists, and the sign-in line the card would type (it fails if the finder disagrees with a row);
 * then gh and cloudflared, both on this process's environment as it is and on the repaired copy,
 * labelled, since the app's services read the app's own environment. It runs only what the Agents page runs
 * (`--version`, and `cursor-agent status` when Cursor is found), starts no pane, runs no
 * installer and writes nothing: the PATH repair is applied to a copy of the environment.
 * (The vitest harness itself makes and removes one mct-* folder under TEMP.)
 */
import { describe, expect, it } from 'vitest'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import { agentCatalogFor, type AgentStatus } from '@shared/agents/catalog'
import { findNativeProgram, findWindowsProgram } from './programFinder'
import { probeWindowsFamilies } from './windowsAgentProbe'

/** The card's state, read from the row the page receives. */
const stateOf = (row: AgentStatus): 'installed' | 'launcher only' | 'not found' =>
  row.installed ? 'installed' : row.launcher ? 'launcher only' : 'not found'

describe.runIf(process.platform === 'win32' && process.env.MC_AGENT_PROBE === '1')(
  'Agents page probe on this Windows machine (manual, read-only)',
  () => {
    it('prints what the Agents page would show', async () => {
      const env: Record<string, string | undefined> = { ...process.env } // a copy: the repair touches only this
      const families = agentCatalogFor([])
      const rows = await probeWindowsFamilies(families, { env }) // repairs env's PATH first, as the page does
      const mismatches: string[] = []
      const lines = families.map((f, i) => {
        const row = rows[i]
        // The row carries the launcher path but not a native one; the finder (same env) gives that,
        // and must agree with the row on the state.
        const found = findWindowsProgram(f.bin, env)
        const finderState = { installed: 'installed', launcher: 'launcher only', missing: 'not found' }[found.state]
        if (finderState !== stateOf(row)) mismatches.push(`${f.id}: row ${stateOf(row)}, finder ${finderState}`)
        const signInFile = f.authFile?.startsWith('~/') ? win32.join(homedir(), f.authFile.slice(2)) : null
        return [
          f.id.padEnd(11),
          stateOf(row).padEnd(13),
          `path=${row.launcher ?? (found.state === 'installed' ? found.path : '-')}`,
          ...(row.launcherRefusal ? [`refused because ${row.launcherRefusal}`] : []),
          `version=${rows[i].version ?? '-'}`,
          `sign-in file=${signInFile ? `${existsSync(signInFile) ? 'exists' : 'absent'} ${signInFile}` : 'none known'}`,
          `authed=${rows[i].authed}`,
          `login line=${rows[i].login ?? '-'}`
        ].join(' | ')
      })
      // Background lookups use the app process environment. Report both the original environment
      // and a copy with the boot PATH repair applied.
      for (const bin of ['gh', 'cloudflared'])
        lines.push(
          `${bin.padEnd(11)} | native, this process.env as is=${findNativeProgram(bin, process.env) ?? '-'}` +
            ` | native, repaired copy=${findNativeProgram(bin, env) ?? '-'}`
        )
      console.log(['AGENTS PAGE PROBE (read-only)', ...lines, ...mismatches.map((m) => 'MISMATCH ' + m)].join('\n'))
      expect(rows.map((r) => r.id)).toEqual(families.map((f) => f.id))
      expect(mismatches).toEqual([])
    }, 120_000)
  }
)
