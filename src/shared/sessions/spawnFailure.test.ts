import { describe, it, expect } from 'vitest'
import {
  classifySpawnFailure,
  describeSpawnFailure,
  diagnoseFailure,
  explainSpawnFailure,
  keepsOwnWords,
  formatHeadroom
} from './spawnFailure'

describe('classifySpawnFailure', () => {
  it('reads the tmux fork-failed ENXIO text as pty exhaustion, not memory', () => {
    expect(classifySpawnFailure('create window failed: fork failed: Device not configured')).toBe('pty-exhausted')
    expect(classifySpawnFailure('Error: ENXIO: open /dev/ptmx')).toBe('pty-exhausted')
  })
  it('reads EAGAIN / ENOMEM as a resources failure', () => {
    expect(classifySpawnFailure('fork failed: Resource temporarily unavailable')).toBe('resources')
    expect(classifySpawnFailure('spawn EAGAIN')).toBe('resources')
    expect(classifySpawnFailure('ENOMEM: Cannot allocate memory')).toBe('resources')
  })
  it('reads ENOSPC as disk', () => {
    expect(classifySpawnFailure('ENOSPC: no space left on device, write')).toBe('disk')
  })
  it('reads exit 127 / command not found as a missing CLI', () => {
    expect(classifySpawnFailure('zsh: command not found: kimi')).toBe('cli-missing')
    expect(classifySpawnFailure('pane exited with code 127')).toBe('cli-missing')
  })
  it("falls back to unknown, including node-pty's errno-less posix_spawnp text", () => {
    expect(classifySpawnFailure('posix_spawnp failed.')).toBe('unknown')
    expect(classifySpawnFailure('')).toBe('unknown')
  })
})

describe('describeSpawnFailure', () => {
  it('names slot usage and the restart remedy for pty exhaustion', () => {
    const m = describeSpawnFailure('pty-exhausted', { ptySlotsUsed: 509, ptySlotsMax: 511, memoryPressure: 100 })
    expect(m).toContain('pty table exhausted: 509 of 511 pseudo-terminals in use on this Mac')
    expect(m).toContain('NOT a memory problem')
    // Vibechemy is not blamed outright when its own share of the table is unknown.
    expect(m).not.toContain('Vibechemy holds most of them')
    expect(m).toContain('restart Vibechemy (usually the holder) or whatever process is holding them')
  })
  it('blames Vibechemy only when its own held count is known to be most of the table', () => {
    const h = { ptySlotsUsed: 509, ptySlotsMax: 511, memoryPressure: 100 }
    expect(describeSpawnFailure('pty-exhausted', h, { mcHeld: 440 })).toContain(
      'Vibechemy holds 440 of them and must be restarted to free them'
    )
    expect(describeSpawnFailure('pty-exhausted', h, { mcHeld: 20 })).toContain(
      'restart Vibechemy (usually the holder) or whatever process is holding them'
    )
  })
  it('degrades honestly when headroom is unknown', () => {
    expect(describeSpawnFailure('pty-exhausted', null)).toContain('pty slot usage unknown')
  })
  it('explainSpawnFailure pairs kind and message', () => {
    expect(explainSpawnFailure('ENOSPC')).toEqual({ kind: 'disk', message: describeSpawnFailure('disk') })
  })
  it('formatHeadroom renders unknowns as ?', () => {
    expect(formatHeadroom({ ptySlotsUsed: 12, ptySlotsMax: null, memoryPressure: 88 })).toBe(
      'pty 12/?, memory level 88/100'
    )
    expect(formatHeadroom(null)).toBe('headroom unknown')
  })
})

it('keeps file refusals from the host and a dead pane even when pseudo-terminals are exhausted', () => {
  const full = { ptySlotsUsed: 511, ptySlotsMax: 511, memoryPressure: 100 }
  const refusal = 'Cannot read a nonempty file for MC_ROLE: /tmp/absent'
  const captured = `Error: Process exited during startup: previous notice\n${refusal}\n\nPane is dead (status 1, now)`
  for (const text of [refusal, 'FileEnvError: ' + refusal, captured]) {
    expect(diagnoseFailure(text, full)).toMatchObject({ kind: 'env-from-file', message: refusal })
  }
  const issue = 'The launch specifies MC_ROLE more than once.'
  expect(diagnoseFailure('FileEnvError: ' + issue, full)).toMatchObject({ kind: 'env-from-file', message: issue })
  expect(keepsOwnWords('env-from-file')).toBe(true)
  expect(classifySpawnFailure(`Command failed: tmux respawn-pane printf "${refusal}"\nENOSPC`)).toBe('disk')
})

describe('refineWithHeadroom / diagnoseFailure', () => {
  const full = { ptySlotsUsed: 505, ptySlotsMax: 511, memoryPressure: 100 }
  const roomy = { ptySlotsUsed: 120, ptySlotsMax: 511, memoryPressure: 100 }
  it('reads the errno-less posix_spawnp failure as exhaustion only when the table is near full', () => {
    expect(diagnoseFailure('posix_spawnp failed.', full).kind).toBe('pty-exhausted')
    expect(diagnoseFailure('posix_spawnp failed.', roomy).kind).toBe('unknown')
    expect(diagnoseFailure('posix_spawnp failed.', null).kind).toBe('unknown')
  })
  it('never overrides a kind the text already identified', () => {
    expect(diagnoseFailure('ENOSPC', full).kind).toBe('disk')
  })
  it('keeps the raw text and headroom alongside the message', () => {
    const d = diagnoseFailure('create window failed: fork failed: Device not configured', full)
    expect(d).toMatchObject({ kind: 'pty-exhausted', raw: expect.stringContaining('fork failed'), headroom: full })
    expect(d.message).toContain('505 of 511')
  })
})

// A profile error must retain its repair instructions even on a full pty table.
it.each(['custody lost', 'ENOSPC: no space left on device', 'EACCES: permission denied'])(
  'classifies wrapped profile failures before generic errno/headroom: %s',
  (reason) => {
    const error = `Claude profile "Work Claude" (p1) could not be prepared: ${reason}. Repair the profile and retry.`
    const full = { ptySlotsUsed: 511, ptySlotsMax: 511, memoryPressure: 100 }
    expect(classifySpawnFailure(`Error invoking remote method: Error: ${error}`)).toBe('profile-config')
    expect(explainSpawnFailure(error).message).toBe(error)
    expect(diagnoseFailure(error, full)).toMatchObject({ kind: 'profile-config', message: error, raw: error })
  }
)

// A launcher refusal keeps the host's own sentence on every surface, even on a full pty table.
it.each([
  'Error: Cannot start the .cmd launcher: argument 2 holds a percent sign (%), which cmd.exe would read differently',
  'Unsupported host launch: Cannot start the .cmd launcher: argument 2 holds a percent sign (%), which cmd.exe would read differently\nstartup output'
])('classifies a launcher refusal before generic errno and headroom: %j', (text) => {
  const sentence =
    'Cannot start the .cmd launcher: argument 2 holds a percent sign (%), which cmd.exe would read differently'
  const full = { ptySlotsUsed: 511, ptySlotsMax: 511, memoryPressure: 100 }
  expect(classifySpawnFailure(text)).toBe('launcher-refused')
  expect(explainSpawnFailure(text).message).toBe(sentence)
  expect(diagnoseFailure(text, full)).toMatchObject({ kind: 'launcher-refused', message: sentence, raw: text })
  expect(keepsOwnWords('launcher-refused')).toBe(true)
  expect(keepsOwnWords('unknown')).toBe(false)
})

// Only the host's own sentence at the start of the message is a refusal: a program on
// any platform that prints the words, and a line that joins several blockers, are not misread.
it('never classifies a program that prints the refusal words, and keeps only the refusal from joined blockers', () => {
  const sentence =
    'Cannot start the .cmd launcher: argument 2 holds a percent sign (%), which cmd.exe would read differently'
  const full = { ptySlotsUsed: 511, ptySlotsMax: 511, memoryPressure: 100 }
  // SessionManager diagnoses `${raw}\n${startupOutput}`: the words in the program's output.
  const printed = `StartupExitError: Process exited during startup\n${sentence}\nENOSPC: no space left on device`
  expect(classifySpawnFailure(printed)).toBe('disk')
  expect(diagnoseFailure(`Error: Process exited during startup\n${sentence}`, full).kind).toBe('pty-exhausted')
  const joined = `Error: Unsupported host launch: ${sentence}; Invalid environment variable name "BAD=KEY" (empty or contains "=").`
  expect(diagnoseFailure(joined, full)).toMatchObject({ kind: 'launcher-refused', message: sentence })
  const otherFirst = `Error: Unsupported host launch: Invalid environment variable name "BAD=KEY" (empty or contains "=").; ${sentence}`
  expect(classifySpawnFailure(otherFirst)).toBe('unknown')
})
