import { describe, it, expect, vi, type Mock } from 'vitest'
import { createHeadroomProbe, HEADROOM_TTL_MS } from './headroom'

interface Fakes {
  listDev: Mock<() => Promise<string[]>>
  sysctl: Mock<(name: string) => Promise<string>>
  now: () => number
}

function deps(over: { listDev?: () => Promise<string[]>; sysctl?: (name: string) => Promise<string> } = {}): {
  d: Fakes
  advance: (ms: number) => number
} {
  let t = 1_000
  const d: Fakes = {
    listDev: vi.fn(over.listDev ?? (async () => ['ttys000', 'ttys001', 'ttys123', 'tty', 'ttyp0', 'ptmx', 'ttys12x'])),
    sysctl: vi.fn(over.sysctl ?? (async (name: string) => (name === 'kern.tty.ptmx_max' ? '511\n' : '97\n'))),
    now: () => t
  }
  return { d, advance: (ms: number) => (t += ms) }
}

describe('headroom probe', () => {
  it('counts only /dev/ttysNNN nodes and reads the two sysctls', async () => {
    const { d } = deps()
    expect(await createHeadroomProbe(d)()).toEqual({ ptySlotsUsed: 3, ptySlotsMax: 511, memoryPressure: 97 })
  })

  it('caches for the TTL and reads ptmx_max once for the process lifetime', async () => {
    const { d, advance } = deps()
    const probe = createHeadroomProbe(d)
    await probe()
    await probe()
    expect(d.listDev).toHaveBeenCalledTimes(1)
    advance(HEADROOM_TTL_MS + 1)
    await probe()
    expect(d.listDev).toHaveBeenCalledTimes(2)
    expect(d.sysctl.mock.calls.filter((c) => c[0] === 'kern.tty.ptmx_max')).toHaveLength(1)
    expect(d.sysctl.mock.calls.filter((c) => c[0] === 'kern.memorystatus_level')).toHaveLength(2)
  })

  it('degrades each field to null independently instead of throwing', async () => {
    const { d } = deps({
      listDev: async () => {
        throw new Error('EACCES')
      },
      sysctl: async () => {
        throw new Error('timeout')
      }
    })
    expect(await createHeadroomProbe(d)()).toEqual({ ptySlotsUsed: null, ptySlotsMax: null, memoryPressure: null })
  })
})
