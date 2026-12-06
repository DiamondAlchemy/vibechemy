/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain JavaScript cannot carry TypeScript annotations */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { installNatives, nativeCommand } from './install-natives.mjs'
import pkg from '../package.json' with { type: 'json' }

const versions = { node: '22.23.5', electron: '39.8.10' }
const legacy = {
  postinstall: ['electron-builder', 'install-app-deps'],
  'rebuild:electron': ['electron-rebuild', '-f', '-w', 'better-sqlite3,node-pty'],
  'rebuild:node': ['npm', 'rebuild', 'better-sqlite3', 'node-pty']
}

for (const platform of ['darwin', 'linux']) {
  test(platform + ' preserves the native commands, patch order and helper fix', () => {
    for (const [hook, [command, ...args]] of Object.entries(legacy)) {
      assert.deepEqual(nativeCommand(hook, platform, versions, 'arm64'), { command, args })
      const prefix = hook === 'postinstall' ? 'patch-package --error-on-fail && ' : ''
      assert.equal(pkg.scripts[hook], prefix + 'node scripts/install-natives.mjs ' + hook + ' && npm run fix:ptyhelper')
    }
  })
}

for (const [hook, runtime] of Object.entries({
  postinstall: 'electron',
  'rebuild:electron': 'electron',
  'rebuild:node': 'node'
})) {
  test('Windows ' + hook + ' requests only the matching SQLite prebuild', () => {
    assert.deepEqual(nativeCommand(hook, 'win32', versions, 'x64'), {
      command: 'prebuild-install',
      args: ['--runtime=' + runtime, '--target=' + versions[runtime], '--platform=win32', '--arch=x64'],
      target: runtime + ' ' + versions[runtime] + ' (win32-x64)'
    })
  })
}

test('the lifecycle hooks select the right ABI', () => {
  assert.equal(pkg.scripts.pretest, 'npm run rebuild:node')
  assert.equal(pkg.scripts.predev, 'npm run rebuild:electron')
  assert.equal(pkg.scripts.prestart, 'npm run rebuild:electron')
})

test('Windows runs the SQLite package installer in its own directory, checks the node-pty pin, and reports missing prebuilds', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mc native install '))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fromProject = createRequire(join(root, 'package.json'))
  const pty = join(root, 'node_modules/node-pty')
  const binaries = join(pty, 'prebuilds', 'win32-x64')
  const sqlite = join(root, 'node_modules/better-sqlite3')
  const installer = join(sqlite, 'node_modules/prebuild-install')
  const electron = join(root, 'node_modules/electron')
  mkdirSync(binaries, { recursive: true })
  mkdirSync(installer, { recursive: true })
  mkdirSync(electron, { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'node-pty': '1.2.0-beta.15' } }))
  writeFileSync(join(pty, 'package.json'), JSON.stringify({ version: '1.1.0' }))
  writeFileSync(join(sqlite, 'package.json'), '{}')
  writeFileSync(join(electron, 'package.json'), JSON.stringify({ version: '39.8.10' }))

  const installNode = () => installNatives('rebuild:node', 'win32', fromProject, 'x64')
  assert.throws(
    installNode,
    /node_modules has node-pty 1\.1\.0, package\.json pins 1\.2\.0-beta\.15\. Run npm ci first\./
  )

  writeFileSync(join(pty, 'package.json'), '{}')
  assert.throws(
    installNode,
    /node_modules has node-pty missing, package\.json pins 1\.2\.0-beta\.15\. Run npm ci first\./
  )

  writeFileSync(join(pty, 'package.json'), JSON.stringify({ version: '1.2.0-beta.15' }))
  assert.throws(installNode, /Missing node-pty prebuild for node .*conpty\.node/)
  for (const file of ['conpty.node', 'conpty_console_list.node']) writeFileSync(join(binaries, file), '')
  writeFileSync(
    join(installer, 'bin.js'),
    "require('node:fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)))"
  )
  installNode()
  assert.deepEqual(JSON.parse(readFileSync(join(sqlite, 'args.json'), 'utf8')), [
    '--runtime=node',
    '--target=' + process.versions.node,
    '--platform=win32',
    '--arch=x64'
  ])

  installNatives('rebuild:electron:win', 'win32', fromProject, 'x64')
  assert.deepEqual(JSON.parse(readFileSync(join(sqlite, 'args.json'), 'utf8')), [
    '--runtime=electron',
    '--target=39.8.10',
    '--platform=win32',
    '--arch=x64'
  ])

  writeFileSync(join(installer, 'bin.js'), 'process.exit(1)')
  assert.throws(installNode, /Could not install the better-sqlite3 prebuild for node /)
})

test('rebuild:electron:win refuses non-win32-x64 hosts and is wired into build:unpack:win and build:installer:win', () => {
  assert.equal(
    pkg.scripts['build:unpack:win'],
    'node scripts/install-natives.mjs rebuild:electron:win && npm run build && node scripts/build-win.mjs dir'
  )
  assert.equal(
    pkg.scripts['build:installer:win'],
    'node scripts/install-natives.mjs rebuild:electron:win && npm run build && node scripts/build-win.mjs nsis'
  )
  for (const [platform, arch] of [
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'x64'],
    ['win32', 'arm64']
  ]) {
    assert.throws(
      () => nativeCommand('rebuild:electron:win', platform, versions, arch),
      new RegExp('Refusing to build a Windows x64 package on ' + platform + '-' + arch)
    )
  }
  assert.deepEqual(nativeCommand('rebuild:electron:win', 'win32', versions, 'x64'), {
    command: 'prebuild-install',
    args: ['--runtime=electron', '--target=' + versions.electron, '--platform=win32', '--arch=x64'],
    target: 'electron ' + versions.electron + ' (win32-x64)'
  })

  if (process.platform !== 'win32' || process.arch !== 'x64') {
    const script = fileURLToPath(new URL('./install-natives.mjs', import.meta.url))
    const result = spawnSync(process.execPath, [script, 'rebuild:electron:win'], { encoding: 'utf8' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Refusing to build a Windows x64 package/)
  }
})

test('POSIX helper fix matches chmod +x and skips symbolic links', { skip: process.platform === 'win32' }, (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mc-helper-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const helperScript = fileURLToPath(new URL('./fix-ptyhelper.mjs', import.meta.url))
  const fix = () => execFileSync(process.execPath, [helperScript], { cwd: root })
  fix() // A missing node-pty is harmless.
  const pty = join(root, 'node_modules/node-pty')
  for (const dir of ['build/Release', 'prebuilds/darwin-arm64', 'linked'])
    mkdirSync(join(pty, dir), { recursive: true })
  const helpers = ['build/Release/spawn-helper', 'prebuilds/darwin-arm64/spawn-helper'].map((path) => join(pty, path))
  const other = join(pty, 'other')
  for (const file of [...helpers, other]) {
    writeFileSync(file, '')
    chmodSync(file, 0o640)
  }
  symlinkSync(other, join(pty, 'linked/spawn-helper'))
  fix()
  for (const helper of helpers) assert.equal(lstatSync(helper).mode & 0o777, 0o640 | (0o111 & ~process.umask()))
  assert.equal(lstatSync(other).mode & 0o777, 0o640)
})

test('an absolute script path through a directory link runs the native hook', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-install-link-'))
  try {
    const alias = join(dir, 'linked scripts')
    symlinkSync(fileURLToPath(new URL('.', import.meta.url)), alias, 'junction')
    const result = spawnSync(process.execPath, [join(alias, 'install-natives.mjs'), 'test-invalid-hook'], {
      encoding: 'utf8'
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /Unknown native install hook: test-invalid-hook/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
