import type { ExecFileException, execFile as nodeExecFile } from 'node:child_process'
import {
  claudeCredsStatus,
  claudeSubscriptionType,
  type ClaudeCredsStatus,
  type KeychainLookupResult
} from '@shared/agents/credsStatus'

export const PROFILE_KEYCHAIN_TIMEOUT_MS = 3_000

type ExecFile = typeof nodeExecFile

interface ExecResult {
  error: ExecFileException | null
  stdout: string
}

export interface ClaudeProfileStatusReader {
  read(service: string, includeTier: boolean): Promise<ClaudeCredsStatus>
}

function lookupResult(error: ExecFileException | null): KeychainLookupResult {
  const numericCode = error && typeof error.code === 'string' ? Number(error.code) : error?.code
  return {
    exitCode: error ? (typeof numericCode === 'number' && Number.isFinite(numericCode) ? numericCode : null) : 0,
    error: error !== null
  }
}

/**
 * A bounded, per-service single-flight reader. Presence checks never request the credential value;
 * the separate `-w` read can only run when the caller passes the existing Keychain opt-in.
 */
export function createClaudeProfileStatusReader(
  execFile: ExecFile,
  timeoutMs = PROFILE_KEYCHAIN_TIMEOUT_MS
): ClaudeProfileStatusReader {
  const inFlight = new Map<string, Promise<ClaudeCredsStatus>>()

  const run = (service: string, includePassword: boolean): Promise<ExecResult> =>
    new Promise((resolve) => {
      const args = ['find-generic-password', '-s', service]
      if (includePassword) args.push('-w')
      execFile('security', args, { timeout: timeoutMs, encoding: 'utf8', windowsHide: true }, (error, stdout) => {
        resolve({ error, stdout })
      })
    })

  return {
    read(service, includeTier) {
      const pending = inFlight.get(service)
      if (pending) return pending

      const next = (async () => {
        const { error } = await run(service, false)
        const detected = claudeCredsStatus(lookupResult(error))
        if (detected.state !== 'signed-in' || !includeTier) return detected

        const tierResult = await run(service, true)
        return {
          ...detected,
          subscriptionType: tierResult.error ? null : claudeSubscriptionType(tierResult.stdout)
        }
      })().finally(() => inFlight.delete(service))

      inFlight.set(service, next)
      return next
    }
  }
}
