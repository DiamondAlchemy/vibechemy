import { readdir } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import type { Headroom } from '@shared/sessions/spawnFailure'

export type { Headroom }

/**
 * Cheap machine-headroom probe for spawn/attach diagnostics.
 *
 * - ptySlotsUsed: count of /dev/ttysNNN nodes. This is the Mac-wide pty-table occupancy the kernel
 *   admits against; `lsof /dev/ptmx` undercounts it (slots held only by a slave), and lsof is far
 *   too slow for a hot path, so it is never used here.
 * - ptySlotsMax: kern.tty.ptmx_max, read once and cached (a boot-time constant).
 * - memoryPressure: kern.memorystatus_level (100 = normal, lower = worse). Never os.freemem, which
 *   reports near-zero on a healthy Mac because the page cache counts as used.
 *
 * Results are cached ~5 s so a burst of spawns or list_workers polls costs one readdir.
 */

export const HEADROOM_TTL_MS = 5_000
const SYSCTL_TIMEOUT_MS = 1_500

export interface HeadroomDeps {
  listDev: () => Promise<string[]>
  sysctl: (name: string) => Promise<string>
  now: () => number
}

const defaultDeps: HeadroomDeps = {
  listDev: () => readdir('/dev'),
  sysctl: (name) =>
    new Promise((resolve, reject) => {
      execFile('/usr/sbin/sysctl', ['-n', name], { timeout: SYSCTL_TIMEOUT_MS, windowsHide: true }, (err, stdout) =>
        err ? reject(err) : resolve(String(stdout))
      )
    }),
  now: () => Date.now()
}

function parseIntOrNull(s: string): number | null {
  const n = Number.parseInt(s.trim(), 10)
  return Number.isFinite(n) ? n : null
}

export function createHeadroomProbe(deps: HeadroomDeps = defaultDeps): () => Promise<Headroom> {
  let cached: { at: number; value: Headroom } | null = null
  let inflight: Promise<Headroom> | null = null
  // A successful ptmx_max read is cached for the process lifetime; a failed one is retried next probe.
  let ptySlotsMax: number | null = null

  const measure = async (): Promise<Headroom> => {
    const [used, max, mem] = await Promise.all([
      deps
        .listDev()
        .then((names) => names.filter((n) => /^ttys\d+$/.test(n)).length)
        .catch(() => null),
      ptySlotsMax != null
        ? Promise.resolve(ptySlotsMax)
        : deps
            .sysctl('kern.tty.ptmx_max')
            .then(parseIntOrNull)
            .catch(() => null),
      deps
        .sysctl('kern.memorystatus_level')
        .then(parseIntOrNull)
        .catch(() => null)
    ])
    if (max != null) ptySlotsMax = max
    return { ptySlotsUsed: used, ptySlotsMax: max, memoryPressure: mem }
  }

  return async () => {
    if (cached && deps.now() - cached.at < HEADROOM_TTL_MS) return cached.value
    if (inflight) return inflight
    inflight = measure()
      .then((value) => {
        cached = { at: deps.now(), value }
        return value
      })
      .finally(() => {
        inflight = null
      })
    return inflight
  }
}

/** The process-wide probe (shared cache) used by spawn/attach/list_workers. */
export const probeHeadroom = createHeadroomProbe()
