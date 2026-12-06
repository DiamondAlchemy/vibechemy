/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain JavaScript cannot carry TypeScript annotations */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  asarLookupPath,
  formatAsarEntries,
  formatPackageManifest,
  listPackageContents,
  resolveResourcesDir
} from './list-package.mjs'
import pkg from '../../package.json' with { type: 'json' }

const require = createRequire(import.meta.url)
const asar = require('@electron/asar')
const { Arch, Packager, Platform } = require('app-builder-lib')
const { AppInfo } = require('app-builder-lib/out/appInfo')
const { getFileMatchers, getMainFileMatchers, getNodeModuleFileMatcher } = require('app-builder-lib/out/fileMatcher')

const scriptPath = fileURLToPath(new URL('./list-package.mjs', import.meta.url))
const repoRoot = join(dirname(scriptPath), '..', '..')

async function makeSamplePackage(resourcesDir, contents = {}) {
  const indexCode = contents.indexCode ?? 'console.log(1)\n'
  const addonBytes = contents.addonBytes ?? 'bin'
  const helperBytes = contents.helperBytes ?? '#!/bin/sh\n'
  const extraFiles = contents.extraFiles ?? {}
  const src = mkdtempSync(join(tmpdir(), 'vc-pkg-src-'))
  try {
    mkdirSync(join(src, 'out', 'main'), { recursive: true })
    mkdirSync(join(src, 'node_modules', 'demo'), { recursive: true })
    writeFileSync(join(src, 'package.json'), '{"name":"demo"}\n')
    writeFileSync(join(src, 'out', 'main', 'index.js'), indexCode)
    writeFileSync(join(src, 'node_modules', 'demo', 'addon.node'), addonBytes)
    for (const [rel, body] of Object.entries(extraFiles)) {
      const full = join(src, rel)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, body)
    }
    mkdirSync(resourcesDir, { recursive: true })
    await asar.createPackageWithOptions(src, join(resourcesDir, 'app.asar'), { unpack: '*.node' })
    mkdirSync(join(resourcesDir, 'scripts'), { recursive: true })
    writeFileSync(join(resourcesDir, 'scripts', 'fetch-parakeet.sh'), helperBytes)
    mkdirSync(join(resourcesDir, 'en.lproj'), { recursive: true })
    writeFileSync(join(resourcesDir, 'icon.icns'), 'icns')
  } finally {
    rmSync(src, { recursive: true, force: true })
  }
}

test('resolveResourcesDir supports macOS .app, macOS out dir, Windows unpacked dir, and direct resources dir', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mc-pkg-resolve-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const macOut = join(root, 'mac-arm64')
  const macApp = join(macOut, 'Vibechemy.app')
  const macRes = join(macApp, 'Contents', 'Resources')
  await makeSamplePackage(macRes)

  assert.equal(resolveResourcesDir(macOut), macRes)
  assert.equal(resolveResourcesDir(macApp), macRes)
  assert.equal(resolveResourcesDir(macRes), macRes)

  const winOut = join(root, 'win-unpacked')
  const winRes = join(winOut, 'resources')
  await makeSamplePackage(winRes)

  assert.equal(resolveResourcesDir(winOut), winRes)
  assert.equal(resolveResourcesDir(winRes), winRes)

  assert.throws(() => resolveResourcesDir(join(root, 'missing')), /Could not find app\.asar/)
})

test('listPackageContents and CLI output deterministic asar, unpacked, and extraResources sections', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mc-pkg-list-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const winOut = join(root, 'win-unpacked')
  await makeSamplePackage(join(winOut, 'resources'))

  const contents = listPackageContents(winOut)
  assert.ok(contents.asar.includes('pack   : /out/main/index.js'))
  assert.ok(contents.asar.includes('unpack : /node_modules/demo/addon.node'))
  assert.deepEqual(contents.unpacked, ['node_modules/', 'node_modules/demo/', 'node_modules/demo/addon.node'])
  assert.deepEqual(contents.extraResources, ['scripts/', 'scripts/fetch-parakeet.sh'])

  const first = formatPackageManifest(contents)
  const second = formatPackageManifest(listPackageContents(winOut))
  assert.equal(first, second)

  const cli = spawnSync(process.execPath, [scriptPath, winOut], { encoding: 'utf8' })
  assert.equal(cli.status, 0, cli.stderr)
  assert.equal(cli.stdout, first)

  const badCli = spawnSync(process.execPath, [scriptPath, join(root, 'nope')], { encoding: 'utf8' })
  assert.equal(badCli.status, 1)
  assert.match(badCli.stderr, /Could not find app\.asar/)
})

test('list-package --hash includes sha256 digests and distinguishes different file contents', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mc-pkg-hash-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const pkgA = join(root, 'pkg-a')
  const pkgB = join(root, 'pkg-b')
  await makeSamplePackage(join(pkgA, 'resources'), { indexCode: 'v1\n', addonBytes: 'bin-a', helperBytes: 'sh-a' })
  await makeSamplePackage(join(pkgB, 'resources'), { indexCode: 'v2\n', addonBytes: 'bin-b', helperBytes: 'sh-b' })

  // Names-only mode lists both identically despite different code.
  assert.equal(formatPackageManifest(listPackageContents(pkgA)), formatPackageManifest(listPackageContents(pkgB)))

  const sha = (s) => createHash('sha256').update(s).digest('hex')
  const hashedA = listPackageContents(pkgA, { hash: true })
  const hashedB = listPackageContents(pkgB, { hash: true })
  assert.notEqual(formatPackageManifest(hashedA), formatPackageManifest(hashedB))

  assert.ok(hashedA.asar.includes(sha('v1\n') + '  pack   : /out/main/index.js'))
  assert.ok(hashedA.asar.includes(sha('bin-a') + '  unpack : /node_modules/demo/addon.node'))
  assert.ok(hashedA.asar.includes('-  pack   : /out'))
  assert.ok(hashedA.unpacked.includes(sha('bin-a') + '  node_modules/demo/addon.node'))
  assert.ok(hashedA.unpacked.includes('-  node_modules/'))
  assert.ok(hashedA.extraResources.includes(sha('sh-a') + '  scripts/fetch-parakeet.sh'))
  assert.ok(hashedA.extraResources.includes('-  scripts/'))

  const cliA = spawnSync(process.execPath, [scriptPath, '--hash', pkgA], { encoding: 'utf8' })
  assert.equal(cliA.status, 0, cliA.stderr)
  assert.equal(cliA.stdout, formatPackageManifest(hashedA))
  // Path order under --hash matches unhashed path order line for line.
  const stripHash = (lines) => lines.map((line) => line.replace(/^(?:[0-9a-f]{64}|-) {2}/, ''))
  assert.deepEqual(stripHash(hashedA.asar), listPackageContents(pkgA).asar)
  assert.deepEqual(stripHash(hashedA.unpacked), listPackageContents(pkgA).unpacked)
  assert.deepEqual(stripHash(hashedA.extraResources), listPackageContents(pkgA).extraResources)
})

test('formatAsarEntries uses platform separators for asar lookups while keeping forward-slash output', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mc-pkg-winsep-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const unpackedRoot = join(root, 'app.asar.unpacked')
  mkdirSync(join(unpackedRoot, 'node_modules', 'demo'), { recursive: true })
  writeFileSync(join(unpackedRoot, 'node_modules', 'demo', 'addon.node'), 'win-addon')

  assert.equal(asarLookupPath('out/main/index.js', '\\'), 'out\\main\\index.js')
  assert.equal(asarLookupPath('out/main/index.js', '/'), 'out/main/index.js')

  const seenStat = []
  const seenExtract = []
  const fakeWinAsar = {
    statFile(_asarPath, p) {
      seenStat.push(p)
      if (p.includes('/')) throw new Error(`"${p}" was not found in this archive`)
      if (p === 'out' || p === 'out\\main') return { files: {} }
      if (p === 'node_modules\\demo\\addon.node') return { unpacked: true, size: 9 }
      if (p === 'out\\main\\index.js') return { size: 6, offset: '0' }
      throw new Error(`"${p}" was not found in this archive`)
    },
    extractFile(_asarPath, p) {
      seenExtract.push(p)
      if (p.includes('/')) throw new Error(`"${p}" was not found in this archive`)
      if (p === 'out\\main\\index.js') return Buffer.from('win-js')
      throw new Error(`"${p}" was not found in this archive`)
    }
  }

  const rawWinEntries = [
    'pack   : \\out',
    'pack   : \\out\\main',
    'pack   : \\out\\main\\index.js',
    'unpack : \\node_modules\\demo\\addon.node'
  ]
  const sha = (s) => createHash('sha256').update(s).digest('hex')
  const hashed = formatAsarEntries('fake.asar', unpackedRoot, rawWinEntries, true, {
    asar: fakeWinAsar,
    pathSep: '\\'
  })

  assert.deepEqual(seenStat, ['out', 'out\\main', 'out\\main\\index.js', 'node_modules\\demo\\addon.node'])
  assert.deepEqual(seenExtract, ['out\\main\\index.js'])
  assert.deepEqual(hashed, [
    '-  pack   : /out',
    '-  pack   : /out/main',
    sha('win-js') + '  pack   : /out/main/index.js',
    sha('win-addon') + '  unpack : /node_modules/demo/addon.node'
  ])
})

test('list-package usage states what the lister covers and does not cover', () => {
  const help = spawnSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' })
  assert.equal(help.status, 0)
  assert.match(help.stdout, /--hash/)
  assert.match(help.stdout, /Contents\/Resources/)
  assert.match(help.stdout, /Info\.plist/)
  assert.match(help.stdout, /names only/i)

  const noArg = spawnSync(process.execPath, [scriptPath], { encoding: 'utf8' })
  assert.equal(noArg.status, 1)
  assert.match(noArg.stderr, /--hash/)
  assert.match(noArg.stderr, /Contents\/Resources/)
})

test(
  'listPackageContents records symlink targets in unpacked and extraResources',
  { skip: process.platform === 'win32' },
  async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'mc-pkg-symlink-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const res = join(root, 'win-unpacked', 'resources')
    await makeSamplePackage(res)
    symlinkSync('addon.node', join(res, 'app.asar.unpacked', 'node_modules', 'demo', 'current.node'))
    symlinkSync('fetch-parakeet.sh', join(res, 'scripts', 'current-helper.sh'))

    const plain = listPackageContents(join(root, 'win-unpacked'))
    assert.ok(plain.unpacked.includes('node_modules/demo/current.node -> addon.node'))
    assert.ok(plain.extraResources.includes('scripts/current-helper.sh -> fetch-parakeet.sh'))

    const hashed = listPackageContents(join(root, 'win-unpacked'), { hash: true })
    assert.ok(hashed.unpacked.includes('-  node_modules/demo/current.node -> addon.node'))
    assert.ok(hashed.extraResources.includes('-  scripts/current-helper.sh -> fetch-parakeet.sh'))
  }
)

test('listPackageContents sorts asar and unpacked entries in code-point order', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mc-pkg-sort-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const res = join(root, 'win-unpacked', 'resources')
  await makeSamplePackage(res, {
    extraFiles: {
      'y_lower.js': 'y',
      'b_lower.js': 'b',
      '_mid.js': '_m',
      'Z_upper.js': 'Z',
      'A_upper.js': 'A'
    }
  })

  const { asar: entries } = listPackageContents(join(root, 'win-unpacked'))
  const order = entries.filter((e) => /^pack {3}: \/(?:A_upper|Z_upper|_mid|b_lower|y_lower)\.js$/.test(e))
  assert.deepEqual(order, [
    'pack   : /A_upper.js',
    'pack   : /Z_upper.js',
    'pack   : /_mid.js',
    'pack   : /b_lower.js',
    'pack   : /y_lower.js'
  ])
  // Code-point sorting places pack entries before unpack entries even when unpack comes earlier in the tree.
  assert.ok(
    entries.indexOf('pack   : /package.json') < entries.indexOf('unpack : /node_modules/demo/addon.node'),
    'expected sorted asar list to place pack entries before unpack entries'
  )
})

test('package.json defines build:unpack:win without macOS-only steps while preserving macOS scripts', () => {
  assert.equal(
    pkg.scripts['build:unpack:win'],
    'node scripts/install-natives.mjs rebuild:electron:win && npm run build && node scripts/build-win.mjs dir'
  )
  assert.equal(pkg.scripts['build:unpack'], 'npm run rebuild:electron && npm run build && electron-builder --dir')
  assert.equal(pkg.scripts['build:mac'], 'npm run rebuild:electron && npm run build && electron-builder --mac')
  assert.equal(
    pkg.scripts['build:installer:win'],
    'node scripts/install-natives.mjs rebuild:electron:win && npm run build && node scripts/build-win.mjs nsis'
  )
  assert.equal(
    pkg.scripts['test:packaging'],
    'node --test src/packaging/list-package.test.mjs src/packaging/windows-installer.test.mjs src/packaging/windows-exe-resources.test.mjs scripts/install-natives.test.mjs'
  )
})

const COMMON_FILES = ['out/**', 'resources/**', 'package.json', '!**/.vscode/*']

test('electron-builder.yml validates and scopes Windows changes without altering macOS packaging', async () => {
  const packager = new Packager({ projectDir: repoRoot })
  await packager.validateConfig()
  packager._appInfo = new AppInfo(packager, null)
  packager._framework = { name: 'electron' }

  assert.equal(packager.config.appId, 'com.vibechemy.app')
  assert.equal(packager.config.productName, 'Vibechemy')
  assert.equal(packager.config.afterPack, 'build/afterPack.js')
  assert.equal(packager.config.directories.output, '/tmp/vibechemy-dist')
  assert.equal(packager.config.npmRebuild, false)
  assert.deepEqual(packager.config.files, [])
  assert.deepEqual(packager.config.asarUnpack, [
    'resources/**',
    'node_modules/better-sqlite3/**',
    'node_modules/node-pty/**',
    'node_modules/sherpa-onnx-node/**',
    'node_modules/sherpa-onnx-darwin-arm64/**'
  ])
  assert.deepEqual(packager.config.mac.target, ['dmg', 'zip'])
  assert.equal(packager.config.mac.artifactName, '${name}-${version}-${arch}.${ext}')
  assert.equal(packager.config.dmg.artifactName, '${name}-${version}-${arch}.${ext}')
  assert.deepEqual(packager.config.mac.files, [...COMMON_FILES, '!node_modules/node-pty/prebuilds/**'])
  assert.equal(packager.config.mac.entitlementsInherit, undefined)
  assert.equal(packager.config.mac.notarize, false)
  assert.deepEqual(packager.config.win.files, [
    ...COMMON_FILES,
    '!node_modules/node-pty/prebuilds/!(win32-${arch})',
    '!node_modules/node-pty/prebuilds/!(win32-${arch})/**',
    '!node_modules/sherpa-onnx-*',
    '!node_modules/sherpa-onnx-*/**'
  ])
  assert.deepEqual(packager.config.linux.files, [...COMMON_FILES, '!node_modules/node-pty/prebuilds/**'])

  // macOS arm64 contract
  const macHelper = await packager.createHelper(Platform.MAC)
  const macOut = join(repoRoot, 'dist', 'test-mac')
  const macOpts = macHelper.createGetFileMatchersOptions(macOut, Arch.arm64, macHelper.platformSpecificBuildOptions)
  const macMain = getMainFileMatchers(
    repoRoot,
    join(macOut, 'app'),
    macOpts.macroExpander,
    macHelper.platformSpecificBuildOptions,
    macHelper,
    macOut,
    false
  )
  assert.equal(macMain.length, 1)
  assert.equal(macHelper.appInfo.productFilename, 'Vibechemy')
  const macAppFilter = macMain[0].createFilter()
  const checkApp = (filter, rel, isDir = false) => filter(join(repoRoot, rel), { isDirectory: () => isDir })
  const excludedAppEntries = [
    ['.env', false],
    ['.env.local', false],
    ['.vscode/settings.json', false],
    ['tsconfig.json', false],
    ['src/main', true],
    ['src/testSetup.ts', false],
    ['launcher/bin/vibechemy.js', false],
    ['.github/workflows/release.yml', false]
  ]
  for (const [excluded, isDir] of excludedAppEntries) {
    assert.equal(checkApp(macAppFilter, excluded, isDir), false, 'macOS must exclude ' + excluded)
  }
  for (const kept of ['package.json', 'out/main/index.js', 'out/main/sessionhost.js']) {
    assert.equal(checkApp(macAppFilter, kept), true, 'macOS must keep ' + kept)
  }

  const macNmFilter = getNodeModuleFileMatcher(
    repoRoot,
    join(macOut, 'app'),
    macOpts.macroExpander,
    macHelper.platformSpecificBuildOptions,
    packager
  ).createFilter()
  const macExtra = macHelper.getExtraFileMatchers(true, join(macOut, 'out'), macOpts) ?? []
  assert.deepEqual(
    macExtra.map((m) => ({
      from: relative(repoRoot, m.from).replace(/\\/g, '/'),
      to: relative(macHelper.getResourcesDir(join(macOut, 'out')), m.to).replace(/\\/g, '/'),
      patterns: m.patterns
    })),
    [{ from: 'scripts/fetch-parakeet.sh', to: 'scripts/fetch-parakeet.sh', patterns: [] }]
  )
  const check = (filter, rel) => filter(join(repoRoot, rel), { isDirectory: () => false, moduleFullFilePath: rel })
  assert.equal(check(macNmFilter, 'node_modules/node-pty/build/Release/pty.node'), true)
  assert.equal(check(macNmFilter, 'node_modules/node-pty/build/Release/spawn-helper'), true)
  assert.equal(check(macNmFilter, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node'), true)
  assert.equal(check(macNmFilter, 'node_modules/node-pty/prebuilds/darwin-arm64/pty.node'), false)
  assert.equal(check(macNmFilter, 'node_modules/node-pty/prebuilds/win32-x64/conpty.node'), false)
  assert.equal(check(macNmFilter, 'node_modules/sherpa-onnx-node/sherpa-onnx.js'), true)
  assert.equal(check(macNmFilter, 'node_modules/sherpa-onnx-darwin-arm64/sherpa-onnx.node'), true)

  // Windows x64 contract
  const winHelper = await packager.createHelper(Platform.WINDOWS)
  const winOut = join(repoRoot, 'dist', 'test-win')
  const winOpts = winHelper.createGetFileMatchersOptions(winOut, Arch.x64, winHelper.platformSpecificBuildOptions)
  const winMain = getMainFileMatchers(
    repoRoot,
    join(winOut, 'app'),
    winOpts.macroExpander,
    winHelper.platformSpecificBuildOptions,
    winHelper,
    winOut,
    false
  )
  assert.equal(winMain.length, 1)
  assert.equal(winHelper.appInfo.productFilename, 'vibechemy')
  assert.equal(winHelper.platformSpecificBuildOptions.signAndEditExecutable, false)
  const winAppFilter = winMain[0].createFilter()
  for (const [excluded, isDir] of excludedAppEntries) {
    assert.equal(checkApp(winAppFilter, excluded, isDir), false, 'Windows must exclude ' + excluded)
  }
  for (const kept of ['package.json', 'out/main/index.js', 'out/main/sessionhost.js']) {
    assert.equal(checkApp(winAppFilter, kept), true, 'Windows must keep ' + kept)
  }

  const winExtra = winHelper.getExtraFileMatchers(true, join(winOut, 'out'), winOpts) ?? []
  assert.deepEqual(winExtra, [])

  const winNmFilter = getNodeModuleFileMatcher(
    repoRoot,
    join(winOut, 'app'),
    winOpts.macroExpander,
    winHelper.platformSpecificBuildOptions,
    packager
  ).createFilter()
  assert.equal(check(winNmFilter, 'node_modules/node-pty/prebuilds/win32-x64/conpty.node'), true)
  assert.equal(check(winNmFilter, 'node_modules/node-pty/prebuilds/win32-x64/conpty_console_list.node'), true)
  assert.equal(check(winNmFilter, 'node_modules/node-pty/prebuilds/win32-x64/conpty/conpty.dll'), true)
  assert.equal(check(winNmFilter, 'node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe'), true)
  assert.equal(check(winNmFilter, 'node_modules/node-pty/prebuilds/win32-arm64/conpty.node'), false)
  assert.equal(check(winNmFilter, 'node_modules/node-pty/prebuilds/darwin-arm64/pty.node'), false)
  assert.equal(check(winNmFilter, 'node_modules/node-pty/prebuilds/linux-x64/pty.node'), false)
  assert.equal(check(winNmFilter, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node'), true)
  assert.equal(check(winNmFilter, 'node_modules/sherpa-onnx-node/sherpa-onnx.js'), false)
  assert.equal(check(winNmFilter, 'node_modules/sherpa-onnx-win-x64/sherpa-onnx.node'), false)

  const winUnpack = getFileMatchers(packager.config, 'asarUnpack', join(winOut, 'app'), {
    macroExpander: winOpts.macroExpander,
    customBuildOptions: winHelper.platformSpecificBuildOptions,
    globalOutDir: winOut,
    defaultSrc: repoRoot
  })[0].createFilter()
  assert.equal(check(winUnpack, 'node_modules/node-pty/prebuilds/win32-x64/conpty.node'), true)
  assert.equal(check(winUnpack, 'node_modules/node-pty/prebuilds/win32-x64/conpty_console_list.node'), true)
  assert.equal(check(winUnpack, 'node_modules/node-pty/prebuilds/win32-x64/conpty/conpty.dll'), true)
  assert.equal(check(winUnpack, 'node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe'), true)
  assert.equal(check(winUnpack, 'node_modules/better-sqlite3/build/Release/better_sqlite3.node'), true)
  assert.equal(check(winUnpack, 'out/main/sessionhost.js'), false)
})

const PLATFORM_BLOCKS = [
  [Platform.MAC, Arch.arm64, 'mac'],
  [Platform.WINDOWS, Arch.x64, 'win'],
  [Platform.LINUX, Arch.x64, 'linux']
]

// Every path the built app resolves inside app.asar at run time (main/index.ts, sessionhost.js,
// the main chunks index.js requires, the renderer's script, stylesheet and fonts, the electron-vite
// icon asset, the optional mobile client).
const RUNTIME_APP_FILES = [
  'package.json',
  'out/main/index.js',
  'out/main/sessionhost.js',
  'out/main/chunks/launcher-0000.js',
  'out/preload/index.js',
  'out/renderer/index.html',
  'out/renderer/assets/index-0000.js',
  'out/renderer/assets/index-0000.css',
  'out/renderer/assets/font-latin-400-normal-0000.woff2',
  'out/mobile/index.html',
  'resources/icon.png'
]

// node-pty prebuilds each block must drop: macOS and Linux load the compiled build/Release only,
// Windows keeps prebuilds/win32-x64 alone.
const DROPPED_PTY_PREBUILDS = {
  mac: ['darwin-arm64/pty.node', 'darwin-arm64/spawn-helper', 'linux-x64/pty.node', 'win32-x64/conpty.node'],
  win: ['darwin-arm64/pty.node', 'linux-x64/pty.node', 'win32-arm64/conpty.node'],
  linux: ['linux-x64/pty.node', 'linux-arm64/pty.node', 'darwin-arm64/pty.node', 'win32-x64/conpty.node']
}

const MUST_NOT_SHIP = [
  ['.vibechemy/MEMORY.md', false],
  ['.vibechemy/LEARNINGS.md', false],
  ['.vibechemy', true],
  ['CLAUDE.md', false],
  ['AGENTS.md', false],
  ['GEMINI.md', false],
  ['README.md', false],
  ['GETTING-STARTED.md', false],
  ['docs/media/hero.png', false],
  ['docs', true],
  ['launcher/bin/vibechemy.js', false],
  ['launcher', true],
  ['.github/workflows/release.yml', false],
  ['.github', true],
  ['scripts/build-win.mjs', false],
  ['scripts/fetch-parakeet.sh', false],
  ['scripts', true],
  ['patches/node-pty+1.2.0-beta.15.patch', false],
  ['patches', true],
  ['vitest.config.ts', false],
  ['.prettierrc.yaml', false],
  ['.claude/settings.local.json', false],
  ['console-errors.log', false],
  ['tsconfig.node.tsbuildinfo', false],
  ['.env', false],
  ['.env.local', false],
  ['.npmrc', false],
  ['src/main/index.ts', false],
  ['dist/win-unpacked/vibechemy.exe', false],
  ['dist', true],
  ['dist-old/mac-arm64/Vibechemy.app/Contents/Info.plist', false],
  ['A-NEW-TOP-LEVEL-FILE.md', false],
  ['a-new-top-level-dir', true]
]

test('electron-builder files is an allowlist on every platform block', async () => {
  const packager = new Packager({ projectDir: repoRoot })
  await packager.validateConfig()
  packager._appInfo = new AppInfo(packager, null)
  packager._framework = { name: 'electron' }

  for (const [platform, arch, key] of PLATFORM_BLOCKS) {
    const files = packager.config[key].files
    assert.deepEqual(files.slice(0, COMMON_FILES.length), COMMON_FILES, key + ' files must start with the allowlist')
    const includes = files.filter((p) => !p.startsWith('!'))
    assert.deepEqual(includes, ['out/**', 'resources/**', 'package.json'], key + ' must include nothing else')

    const helper = await packager.createHelper(platform)
    const outDir = join(repoRoot, 'dist', 'test-' + key)
    const opts = helper.createGetFileMatchersOptions(outDir, arch, helper.platformSpecificBuildOptions)
    const main = getMainFileMatchers(
      repoRoot,
      join(outDir, 'app'),
      opts.macroExpander,
      helper.platformSpecificBuildOptions,
      helper,
      outDir,
      false
    )
    assert.equal(main.length, 1)
    const appFilter = main[0].createFilter()
    const ships = (rel, isDir = false) => appFilter(join(repoRoot, rel), { isDirectory: () => isDir })

    for (const rel of RUNTIME_APP_FILES) assert.equal(ships(rel), true, key + ' must ship ' + rel)
    const descends = ['out', 'out/main', 'out/main/chunks', 'out/preload', 'out/renderer', 'out/renderer/assets']
    for (const dir of [...descends, 'resources']) {
      assert.equal(ships(dir, true), true, key + ' must descend into ' + dir)
    }
    for (const [rel, isDir] of MUST_NOT_SHIP) assert.equal(ships(rel, isDir), false, key + ' must not ship ' + rel)

    // Whatever lands at the top of the checkout, only the allowlisted entries pass.
    const shipped = readdirSync(repoRoot, { withFileTypes: true })
      .filter((e) => ships(e.name, e.isDirectory()))
      .map((e) => e.name)
      .sort()
    const expected = ['out', 'package.json', 'resources'].filter((n) => existsSync(join(repoRoot, n)))
    assert.deepEqual(shipped, expected, key + ' top-level entries')

    const nmFilter = getNodeModuleFileMatcher(
      repoRoot,
      join(outDir, 'app'),
      opts.macroExpander,
      helper.platformSpecificBuildOptions,
      packager
    ).createFilter()
    const nm = (rel) => nmFilter(join(repoRoot, rel), { isDirectory: () => false, moduleFullFilePath: rel })
    assert.equal(nm('node_modules/better-sqlite3/lib/index.js'), true, key + ' keeps production modules')
    assert.equal(nm('node_modules/node-pty/lib/index.js'), true, key + ' keeps production modules')
    assert.equal(nm('node_modules/xmlbuilder/.vscode/launch.json'), false, key + ' still drops .vscode in modules')
    assert.equal(nm('node_modules/xmlbuilder/.vscode/settings.json'), false, key + ' drops every .vscode file')
    for (const rel of DROPPED_PTY_PREBUILDS[key]) {
      assert.equal(nm('node_modules/node-pty/prebuilds/' + rel), false, key + ' must not ship node-pty prebuild ' + rel)
    }
  }
})

// extraFiles and extraResources copy files into the package beside app.asar without passing the files
// allowlist, and asar false would ship the app folder as loose files: each is a side door, so each
// must stay exactly as it is today (no extraFiles anywhere, extraResources only the mac
// scripts/fetch-parakeet.sh pinned in the first electron-builder.yml test).
test('electron-builder.yml opens no side door around the files allowlist', async () => {
  const packager = new Packager({ projectDir: repoRoot })
  await packager.validateConfig()
  packager._appInfo = new AppInfo(packager, null)
  packager._framework = { name: 'electron' }

  // build/ holds the app icons and the Windows packaging hooks.
  assert.equal(packager.config.directories.buildResources, 'build')
  assert.equal(packager.buildResourcesDir, join(repoRoot, 'build'))

  // The macOS privacy prompts: macPackager runs Object.assign(appPlist, extendInfo), so extendInfo
  // must be a single mapping (a YAML sequence would write numeric keys 0/1/2 instead of the prompt keys).
  const assertMacExtendInfo = (extendInfo) => {
    assert.ok(
      extendInfo && typeof extendInfo === 'object' && !Array.isArray(extendInfo),
      'mac.extendInfo must be a single mapping, not a YAML sequence'
    )
    assert.deepEqual(Object.keys(extendInfo), [
      'NSMicrophoneUsageDescription',
      'NSDocumentsFolderUsageDescription',
      'NSDownloadsFolderUsageDescription'
    ])
    for (const [name, text] of Object.entries(extendInfo)) {
      assert.ok(typeof text === 'string' && text.length > 0, name + ' must carry its prompt text')
    }
  }
  assertMacExtendInfo(packager.config.mac.extendInfo)
  assert.throws(
    () =>
      assertMacExtendInfo([
        { NSMicrophoneUsageDescription: 'mic' },
        { NSDocumentsFolderUsageDescription: 'docs' },
        { NSDownloadsFolderUsageDescription: 'downloads' }
      ]),
    /must be a single mapping/
  )

  for (const [platform, arch, key] of PLATFORM_BLOCKS) {
    const helper = await packager.createHelper(platform)
    const outDir = join(repoRoot, 'dist', 'test-' + key)
    const appOutDir = join(outDir, 'out')
    const opts = helper.createGetFileMatchersOptions(outDir, arch, helper.platformSpecificBuildOptions)

    // computeAsarOptions reads the block's asar first, then the top-level one; null means asar is off.
    assert.deepEqual(
      await helper.computeAsarOptions(helper.platformSpecificBuildOptions),
      {},
      key + ' must pack app.asar with default options'
    )
    // getExtraFileMatchers merges the top-level and the block's lists.
    assert.deepEqual(helper.getExtraFileMatchers(false, appOutDir, opts) ?? [], [], key + ' must copy no extraFiles')
    if (key !== 'mac') {
      assert.deepEqual(
        helper.getExtraFileMatchers(true, appOutDir, opts) ?? [],
        [],
        key + ' must copy no extraResources'
      )
    }
  }
})
