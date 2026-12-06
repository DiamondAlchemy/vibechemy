import { lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

interface ArchiveName {
  stem: string
  id: string
  sequence: bigint
}

export function parseArchiveStem(stem: string): ArchiveName | undefined {
  const match = /^(?:([0-9]+)-)?([a-f0-9]{12}|damaged)$/.exec(stem)
  return match ? { stem, id: match[2], sequence: BigInt(match[1] ?? -1) } : undefined
}

export function generationArchives(folder: string, id: string): ArchiveName[] {
  if (!lstatSync(folder, { throwIfNoEntry: false })) return []
  const stems = new Set(
    readdirSync(folder)
      .filter((name) => /\.(json|key)$/.test(name))
      .map((name) => name.slice(0, name.lastIndexOf('.')))
  )
  const names: ArchiveName[] = []
  for (const stem of stems) {
    const name = parseArchiveStem(stem)
    if (name?.id === id) names.push(name)
  }
  return names.sort((a, b) => (a.sequence === b.sequence ? 0 : a.sequence > b.sequence ? -1 : 1))
}

// Each generation has one retirement slot. Its successive quarantine pairs
// have increasing sequence numbers, including after a backwards clock jump.
export function allocateArchiveStem(folder: string, area: 'quarantine' | 'retired', id: string): string {
  if (parseArchiveStem(id)?.id !== id) throw new Error('Invalid archive generation')
  if (area === 'quarantine') {
    const newest = generationArchives(folder, id)[0]
    return `${newest ? newest.sequence + 1n : 0n}-${id}`
  }
  const occupied = ['.json', '.key']
    .map((suffix) => join(folder, id + suffix))
    .find((file) => lstatSync(file, { throwIfNoEntry: false }))
  if (occupied) throw new Error(`Move the entry at ${occupied} aside and retry.`)
  return id
}
