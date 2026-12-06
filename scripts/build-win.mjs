/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain JavaScript cannot carry TypeScript annotations */
/**
 * Builds Windows x64 packages (`dir` for unpacked, `nsis` for the per-user installer)
 * via electron-builder's JS API.
 *
 * Guarantees for both `build:unpack:win` and `build:installer:win`:
 * - Refuses non-win32-x64 hosts and checks the pinned node-pty version and ConPTY prebuilds.
 * - Never inherits macOS's `/tmp/vibechemy-dist` output path on Windows: when no output
 *   override is passed, defaults to `dist` inside the checkout (excluded by the files allowlist).
 * - Honours `-c.directories.output=<dir>`, `--config.directories.output=<dir>`, `--output=<dir>`,
 *   leading `--` tokens, and `npm_config_c.directories.output` (when PowerShell 5.1 strips `--`).
 * - Prints the resolved output directory before invoking electron-builder.
 * - NSIS installer options and `win.publish: null` live in `electron-builder.yml` (single source
 *   of truth), so neither `resources/app-update.yml` nor `latest.yml` is emitted even by direct
 *   `electron-builder --win`, while top-level `publish` and macOS/Linux packaging stay untouched.
 */
import { existsSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assertWindowsNodePty } from './install-natives.mjs'

const require = createRequire(import.meta.url)

export const DEFAULT_WINDOWS_OUTPUT_DIR = 'dist'

export function assertWindowsBuildHost(platform = process.platform, arch = process.arch) {
  if (platform !== 'win32' || arch !== 'x64') {
    throw new Error(
      'Refusing to build a Windows x64 package on ' + platform + '-' + arch + '; run Windows builds on win32-x64.'
    )
  }
}

function stripLeadingSeparators(args) {
  let i = 0
  while (i < args.length && args[i] === '--') i++
  return args.slice(i)
}

function outputFromEnv(env) {
  for (const key of [
    'npm_config_c.directories.output',
    'npm_config_config.directories.output',
    'npm_config_c_directories_output',
    'npm_config_config_directories_output'
  ]) {
    const val = env?.[key]
    if (typeof val === 'string' && val.trim().length > 0) return val.trim()
  }
  return undefined
}

export function resolveWindowsOutputDir(cliArgs = [], env = process.env, projectDir = process.cwd(), pathApi = path) {
  const yargs = require('yargs')
  const { configureBuildCommand, normalizeOptions } = require('electron-builder/out/builder')
  const cleaned = stripLeadingSeparators(cliArgs)
  const parsed = configureBuildCommand(
    yargs(cleaned)
      .option('output', { type: 'string' })
      .parserConfiguration({ 'camel-case-expansion': false })
      .exitProcess(false)
  ).parse()
  const normalized = normalizeOptions(parsed)
  const cliConfig = normalized.config && typeof normalized.config === 'object' ? { ...normalized.config } : {}
  const cliDirs = cliConfig.directories && typeof cliConfig.directories === 'object' ? { ...cliConfig.directories } : {}

  const explicitOutput =
    (typeof cliDirs.output === 'string' && cliDirs.output.trim()) ||
    (typeof parsed.output === 'string' && parsed.output.trim()) ||
    outputFromEnv(env) ||
    ''

  const output = explicitOutput || DEFAULT_WINDOWS_OUTPUT_DIR
  const resolved = pathApi.resolve(projectDir, output)

  return { output, resolved, cliConfig, cliDirs }
}

export function buildWindowsConfig(
  mode,
  cliArgs = [],
  { env = process.env, projectDir = process.cwd(), pathApi = path } = {}
) {
  if (mode !== 'dir' && mode !== 'nsis') {
    throw new Error('Unknown Windows build mode: ' + String(mode) + ' (expected "dir" or "nsis").')
  }
  const { output, resolved, cliConfig, cliDirs } = resolveWindowsOutputDir(cliArgs, env, projectDir, pathApi)
  const cliWin = cliConfig.win && typeof cliConfig.win === 'object' ? { ...cliConfig.win } : {}

  const config = {
    ...cliConfig,
    directories: {
      ...cliDirs,
      output
    }
  }

  if (Object.keys(cliWin).length > 0) {
    config.win = cliWin
  }

  return { config, outputDir: resolved }
}

export async function runWindowsBuild(
  mode,
  cliArgs = process.argv.slice(3),
  {
    platform = process.platform,
    arch = process.arch,
    env = process.env,
    projectDir = process.cwd(),
    pathApi = path,
    requireFn = require,
    buildFn,
    log = console.log
  } = {}
) {
  assertWindowsBuildHost(platform, arch)
  assertWindowsNodePty(requireFn, arch, 'electron (win32-x64)')
  const { config, outputDir } = buildWindowsConfig(mode, cliArgs, { env, projectDir, pathApi })
  log('Windows build (' + mode + ') output directory: ' + outputDir)
  const { Platform, Arch, DIR_TARGET, build } = requireFn('electron-builder')
  const target = mode === 'dir' ? DIR_TARGET : 'nsis'
  return await (buildFn ?? build)({
    targets: Platform.WINDOWS.createTarget(target, Arch.x64),
    publish: 'never',
    config
  })
}

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))
) {
  const [mode, ...rest] = process.argv.slice(2)
  runWindowsBuild(mode, rest).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = error?.status || 1
  })
}
