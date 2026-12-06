/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain JavaScript cannot carry TypeScript annotations */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const posixCommands = {
  postinstall: ['electron-builder', 'install-app-deps'],
  'rebuild:electron': ['electron-rebuild', '-f', '-w', 'better-sqlite3,node-pty'],
  'rebuild:node': ['npm', 'rebuild', 'better-sqlite3', 'node-pty']
}

export function nativeCommand(hook, platform, versions, arch) {
  if (hook === 'rebuild:electron:win') {
    if (platform !== 'win32' || arch !== 'x64') {
      throw new Error(
        'Refusing to build a Windows x64 package on ' + platform + '-' + arch + '; run build:unpack:win on win32-x64.'
      )
    }
    const version = versions.electron
    return {
      command: 'prebuild-install',
      args: ['--runtime=electron', '--target=' + version, '--platform=win32', '--arch=x64'],
      target: 'electron ' + version + ' (win32-x64)'
    }
  }
  if (!Object.hasOwn(posixCommands, hook)) throw new Error('Unknown native install hook: ' + hook)
  if (platform !== 'win32') {
    const [command, ...args] = posixCommands[hook]
    return { command, args }
  }
  const runtime = hook === 'rebuild:node' ? 'node' : 'electron'
  const version = versions[runtime]
  return {
    command: 'prebuild-install',
    args: ['--runtime=' + runtime, '--target=' + version, '--platform=win32', '--arch=' + arch],
    target: runtime + ' ' + version + ' (win32-' + arch + ')'
  }
}

export function assertWindowsNodePty(
  require = createRequire(import.meta.url),
  arch = process.arch,
  target = 'win32-' + arch
) {
  // node-pty ships N-API binaries shared by Node and Electron. Rebuilding it would require Visual Studio.
  const ptyPkgPath = require.resolve('node-pty/package.json')
  const pty = dirname(ptyPkgPath)
  const projectPkgPath = join(pty, '..', '..', 'package.json')
  const pinnedPty = existsSync(projectPkgPath)
    ? JSON.parse(readFileSync(projectPkgPath, 'utf8')).dependencies?.['node-pty']
    : undefined
  const installedPty = JSON.parse(readFileSync(ptyPkgPath, 'utf8')).version
  if (!pinnedPty || installedPty !== pinnedPty) {
    throw new Error(
      'node_modules has node-pty ' +
        (installedPty || 'missing') +
        ', package.json pins ' +
        (pinnedPty || 'missing') +
        '. Run npm ci first.'
    )
  }

  for (const binding of ['conpty.node', 'conpty_console_list.node']) {
    const path = join(pty, 'prebuilds', 'win32-' + arch, binding)
    if (!existsSync(path)) throw new Error('Missing node-pty prebuild for ' + target + ': ' + path)
  }
}

export function installNatives(
  hook,
  platform = process.platform,
  require = createRequire(import.meta.url),
  arch = process.arch
) {
  const versions = { node: process.versions.node }
  if (platform === 'win32' && hook !== 'rebuild:node') versions.electron = require('electron/package.json').version
  const { command, args, target } = nativeCommand(hook, platform, versions, arch)
  if (platform !== 'win32') {
    execFileSync(command, args, { stdio: 'inherit' })
    return
  }

  assertWindowsNodePty(require, arch, target)

  // Use SQLite's own prebuild installer directly. Its npm install script falls back to node-gyp.
  try {
    const sqlite = require.resolve('better-sqlite3/package.json')
    const installer = createRequire(sqlite).resolve(command + '/bin.js')
    console.log('Installing better-sqlite3 prebuild for ' + target)
    execFileSync(process.execPath, [installer, ...args], { cwd: dirname(sqlite), stdio: 'inherit' })
  } catch (error) {
    throw new Error('Could not install the better-sqlite3 prebuild for ' + target + ': ' + error.message)
  }
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
) {
  try {
    installNatives(process.argv[2])
  } catch (error) {
    console.error(error.message)
    process.exitCode = error.status || 1
  }
}
