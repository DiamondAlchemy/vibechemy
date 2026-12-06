/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain JavaScript cannot carry TypeScript annotations */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const asar = require('@electron/asar')

export const USAGE = [
  'Usage: node src/packaging/list-package.mjs [--hash] <package-or-resources-dir>',
  'Lists entries under Contents/Resources (macOS) or resources (Windows): app.asar,',
  'app.asar.unpacked, and extra resources (excluding *.lproj and icon.icns).',
  'Does not inspect MacOS/, Frameworks/, Info.plist, or code signatures.',
  'Without --hash it lists names only; pass --hash to include a sha256 column for files.'
].join('\n')

function compareCodePoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function toPosix(pathValue) {
  return pathValue.replace(/\\/g, '/')
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

function sha256File(filePath) {
  return sha256(readFileSync(filePath))
}

function walkTree(dir, base = dir) {
  if (!existsSync(dir)) return []
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const rel = toPosix(relative(base, full))
    if (entry.isDirectory()) {
      out.push({ label: rel + '/', kind: 'dir', full })
      out.push(...walkTree(full, base))
    } else if (entry.isSymbolicLink()) {
      out.push({ label: rel + ' -> ' + toPosix(readlinkSync(full)), kind: 'link', full })
    } else {
      out.push({ label: rel, kind: 'file', full })
    }
  }
  return out.sort((a, b) => compareCodePoints(a.label, b.label))
}

function formatWalkEntries(entries, hash) {
  if (!hash) return entries.map((e) => e.label)
  return entries.map((e) => (e.kind === 'file' ? sha256File(e.full) : '-') + '  ' + e.label)
}

export function asarLookupPath(posixPath, pathSep = sep) {
  return pathSep === '/' ? posixPath : posixPath.split('/').join(pathSep)
}

export function formatAsarEntries(asarPath, unpackedRoot, rawEntries, hash, deps = {}) {
  const sorted = rawEntries.map(toPosix).sort(compareCodePoints)
  if (!hash) return sorted
  const asarApi = deps.asar ?? asar
  const pathSep = deps.pathSep ?? sep
  return sorted.map((line) => {
    const markerIdx = line.indexOf(' : /')
    if (markerIdx === -1) return '-  ' + line
    const innerPath = line.slice(markerIdx + 4)
    const lookupPath = asarLookupPath(innerPath, pathSep)
    const info = asarApi.statFile(asarPath, lookupPath, false)
    if ('files' in info || 'link' in info) return '-  ' + line
    if (info.unpacked) {
      const diskPath = join(unpackedRoot, ...innerPath.split('/'))
      return (existsSync(diskPath) ? sha256File(diskPath) : '-') + '  ' + line
    }
    return sha256(asarApi.extractFile(asarPath, lookupPath, false)) + '  ' + line
  })
}

export function resolveResourcesDir(targetPath) {
  const root = resolve(targetPath)
  const candidates = [
    root,
    join(root, 'Contents', 'Resources'),
    join(root, 'resources'),
    join(root, 'Vibechemy.app', 'Contents', 'Resources')
  ]
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'app.asar'))) return candidate
  }
  throw new Error('Could not find app.asar under ' + root + ' (checked: ' + candidates.join(', ') + ')')
}

export function listPackageContents(targetPath, options = {}) {
  const hash = options.hash === true
  const resourcesDir = resolveResourcesDir(targetPath)
  const asarPath = join(resourcesDir, 'app.asar')
  const unpackedRoot = join(resourcesDir, 'app.asar.unpacked')
  const asarEntries = formatAsarEntries(asarPath, unpackedRoot, asar.listPackage(asarPath, { isPack: true }), hash)
  const unpackedEntries = formatWalkEntries(walkTree(unpackedRoot), hash)

  const extraItems = []
  for (const entry of readdirSync(resourcesDir, { withFileTypes: true })) {
    if (
      entry.name === 'app.asar' ||
      entry.name === 'app.asar.unpacked' ||
      entry.name.endsWith('.lproj') ||
      entry.name === 'icon.icns'
    ) {
      continue
    }
    const full = join(resourcesDir, entry.name)
    if (entry.isDirectory()) {
      extraItems.push({ label: entry.name + '/', kind: 'dir', full })
      extraItems.push(...walkTree(full, resourcesDir))
    } else if (entry.isSymbolicLink()) {
      extraItems.push({ label: entry.name + ' -> ' + toPosix(readlinkSync(full)), kind: 'link', full })
    } else {
      extraItems.push({ label: entry.name, kind: 'file', full })
    }
  }
  extraItems.sort((a, b) => compareCodePoints(a.label, b.label))
  const extraResources = formatWalkEntries(extraItems, hash)

  return {
    resourcesDir,
    asar: asarEntries,
    unpacked: unpackedEntries,
    extraResources
  }
}

export function formatPackageManifest(contents) {
  return [
    '[asar]',
    ...contents.asar,
    '',
    '[unpacked]',
    ...contents.unpacked,
    '',
    '[extraResources]',
    ...contents.extraResources,
    ''
  ].join('\n')
}

export function parseCliArgs(argv) {
  let hash = false
  let help = false
  const positional = []
  for (const arg of argv) {
    if (arg === '--hash') hash = true
    else if (arg === '--help' || arg === '-h') help = true
    else if (arg.startsWith('-')) throw new Error('Unknown option: ' + arg)
    else positional.push(arg)
  }
  return { hash, help, target: positional[0], extra: positional.slice(1) }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2))
    if (parsed.help) {
      process.stdout.write(USAGE + '\n')
    } else if (!parsed.target || parsed.extra.length > 0) {
      console.error(USAGE)
      process.exitCode = 1
    } else {
      process.stdout.write(formatPackageManifest(listPackageContents(parsed.target, { hash: parsed.hash })))
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
