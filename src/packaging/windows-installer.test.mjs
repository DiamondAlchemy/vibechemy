/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain JavaScript cannot carry TypeScript annotations */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path, { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import pkg from '../../package.json' with { type: 'json' }
import {
  assertWindowsBuildHost,
  buildWindowsConfig,
  DEFAULT_WINDOWS_OUTPUT_DIR,
  runWindowsBuild
} from '../../scripts/build-win.mjs'

const require = createRequire(import.meta.url)
const { Arch, Platform } = require('app-builder-lib')
const { AppInfo } = require('app-builder-lib/out/appInfo')
const { Packager } = require('app-builder-lib/out/packager')
const { getConfig } = require('app-builder-lib/out/util/config/config')
const { getAppUpdatePublishConfiguration, getPublishConfigs } = require('app-builder-lib/out/publish/PublishManager')

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const installerNshPath = join(repoRoot, 'build', 'installer.nsh')
const installerNsh = readFileSync(installerNshPath, 'utf8')

/**
 * Parses NSIS preprocessor (`!ifdef`/`!ifndef`/`!else`/`!endif`), macro (`!macro`/`!macroend`),
 * and LogicLib (`${If}`/`${IfNot}`/`${ElseIf}`/`${EndIf}`) nesting so assertions pin behaviour
 * rather than isolated substrings.
 */
function parseNshStructure(source) {
  const lines = source.split(/\r?\n/)
  const ppStack = []
  const macros = new Map()
  const topLevelLines = []
  let currentMacro = null

  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].trim()
    if (!trimmed || trimmed.startsWith(';') || trimmed.startsWith('#')) continue

    const ifdefMatch = /^!(ifdef|ifndef)\s+(\S+)$/i.exec(trimmed)
    if (ifdefMatch) {
      ppStack.push(`!${ifdefMatch[1].toLowerCase()} ${ifdefMatch[2]}`)
      continue
    }
    if (/^!else$/i.test(trimmed)) {
      assert.ok(ppStack.length > 0, `unexpected !else at line ${idx + 1}`)
      const top = ppStack[ppStack.length - 1]
      ppStack[ppStack.length - 1] = `${top}:else`
      continue
    }
    if (/^!endif$/i.test(trimmed)) {
      assert.ok(ppStack.length > 0, `unexpected !endif at line ${idx + 1}`)
      ppStack.pop()
      continue
    }

    const macroStart = /^!macro\s+(\S+)$/i.exec(trimmed)
    if (macroStart) {
      assert.equal(currentMacro, null, `nested !macro at line ${idx + 1}`)
      currentMacro = { name: macroStart[1], ppAtDef: [...ppStack], lines: [] }
      continue
    }
    if (/^!macroend$/i.test(trimmed)) {
      assert.ok(currentMacro, `unexpected !macroend at line ${idx + 1}`)
      assert.ok(!macros.has(currentMacro.name), `duplicate macro ${currentMacro.name}`)
      macros.set(currentMacro.name, currentMacro)
      currentMacro = null
      continue
    }

    if (currentMacro) {
      currentMacro.lines.push({ text: trimmed, pp: [...ppStack], lineNo: idx + 1 })
    } else {
      topLevelLines.push({ text: trimmed, lineNo: idx + 1 })
    }
  }
  assert.equal(ppStack.length, 0, 'unclosed !ifdef/!ifndef')
  assert.equal(currentMacro, null, 'unclosed !macro')
  assert.deepEqual(topLevelLines, [], 'build/installer.nsh must contain no top-level statements outside !macro blocks')
  return macros
}

function annotateLogicLib(macroLines) {
  const ifStack = []
  const annotated = []
  for (const entry of macroLines) {
    const { text } = entry
    if (/^\$\{(?:If|IfNot)\}\s+/i.test(text)) {
      ifStack.push(text)
      annotated.push({ ...entry, logic: [...ifStack] })
      continue
    }
    if (/^\$\{(?:ElseIf|Else)\b/i.test(text)) {
      assert.ok(ifStack.length > 0, `unexpected ${text} at line ${entry.lineNo}`)
      ifStack[ifStack.length - 1] = text
      annotated.push({ ...entry, logic: [...ifStack] })
      continue
    }
    if (/^\$\{EndIf\}$/i.test(text)) {
      assert.ok(ifStack.length > 0, `unexpected EndIf at line ${entry.lineNo}`)
      ifStack.pop()
      annotated.push({ ...entry, logic: [...ifStack] })
      continue
    }
    annotated.push({ ...entry, logic: [...ifStack] })
  }
  assert.equal(ifStack.length, 0, 'unclosed LogicLib If/EndIf')
  return annotated
}

const GOLDEN_CUSTOM_CHECK_APP_RUNNING = [
  { text: 'StrCpy $R5 2', pp: [] },
  {
    text: 'nsExec::ExecToStack \'"$SYSDIR\\tasklist.exe" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH\'',
    pp: []
  },
  { text: 'Pop $R0', pp: [] },
  { text: '${If} $R0 == 0', pp: [] },
  { text: 'Pop $R1', pp: [] },
  { text: '${If} $R1 != ""', pp: [] },
  { text: 'StrCpy $R5 0', pp: [] },
  { text: 'StrLen $R2 "${APP_EXECUTABLE_FILENAME}"', pp: [] },
  { text: 'StrLen $R3 $R1', pp: [] },
  { text: 'StrCpy $R4 0', pp: [] },
  { text: '${DoWhile} $R4 < $R3', pp: [] },
  { text: 'StrCpy $R0 $R1 $R2 $R4', pp: [] },
  { text: '${If} $R0 == "${APP_EXECUTABLE_FILENAME}"', pp: [] },
  { text: 'StrCpy $R5 1', pp: [] },
  { text: '${ExitDo}', pp: [] },
  { text: '${EndIf}', pp: [] },
  { text: 'IntOp $R4 $R4 + 1', pp: [] },
  { text: '${Loop}', pp: [] },
  { text: '${EndIf}', pp: [] },
  { text: '${EndIf}', pp: [] },
  { text: '${If} $R5 == 1', pp: [] },
  { text: '${IfNot} ${Silent}', pp: [] },
  {
    text: 'MessageBox MB_OK|MB_ICONEXCLAMATION "Vibechemy or its background session host is still running.$\\r$\\n$\\r$\\nUninstall never closes your panes for you. Open Vibechemy, choose File > Quit and Close All Panes, then run uninstall again."',
    pp: ['!ifdef BUILD_UNINSTALLER']
  },
  {
    text: 'MessageBox MB_OK|MB_ICONEXCLAMATION "Vibechemy or its background session host is still running.$\\r$\\n$\\r$\\nSetup never closes your panes for you. Open Vibechemy, choose File > Quit and Close All Panes, then run setup again."',
    pp: ['!ifdef BUILD_UNINSTALLER:else']
  },
  { text: '${EndIf}', pp: [] },
  { text: 'SetErrorLevel 2', pp: [] },
  { text: 'Quit', pp: [] },
  { text: '${ElseIf} $R5 != 0', pp: [] },
  { text: '${IfNot} ${Silent}', pp: [] },
  {
    text: 'MessageBox MB_OK|MB_ICONEXCLAMATION "Uninstall could not check whether Vibechemy is running, so it changed nothing.$\\r$\\n$\\r$\\nClose Vibechemy (File > Quit and Close All Panes), then run uninstall again."',
    pp: ['!ifdef BUILD_UNINSTALLER']
  },
  {
    text: 'MessageBox MB_OK|MB_ICONEXCLAMATION "Setup could not check whether Vibechemy is running, so it changed nothing.$\\r$\\n$\\r$\\nClose Vibechemy (File > Quit and Close All Panes), then run setup again."',
    pp: ['!ifdef BUILD_UNINSTALLER:else']
  },
  { text: '${EndIf}', pp: [] },
  { text: 'SetErrorLevel 3', pp: [] },
  { text: 'Quit', pp: [] },
  { text: '${EndIf}', pp: [] }
]

function assertInstallerIncludeContract(source) {
  const macros = parseNshStructure(source)

  // Exact allowed macro set (blocks customRemoveFiles, customUnInstallSection, customUnInstallCheck*, etc.).
  assert.deepEqual(
    [...macros.keys()].sort(),
    ['customCheckAppRunning', 'customInstallMode', 'customUnInstall', 'customWelcomePage'],
    'unexpected or missing macros in build/installer.nsh'
  )

  // Preprocessor scoping of macro definitions: check and installMode must apply to BOTH installer and uninstaller.
  assert.deepEqual(macros.get('customCheckAppRunning').ppAtDef, [])
  assert.deepEqual(macros.get('customInstallMode').ppAtDef, [])
  assert.deepEqual(macros.get('customWelcomePage').ppAtDef, ['!ifndef BUILD_UNINSTALLER'])
  assert.deepEqual(macros.get('customUnInstall').ppAtDef, ['!ifdef BUILD_UNINSTALLER'])

  // Welcome page and forced per-user install mode.
  assert.deepEqual(
    macros.get('customWelcomePage').lines.map((l) => l.text),
    ['!insertmacro MUI_PAGE_WELCOME']
  )
  assert.deepEqual(
    macros.get('customInstallMode').lines.map((l) => l.text),
    ['StrCpy $isForceCurrentInstall "1"']
  )

  // Global forbidden commands: no killing, no cmd/pipe/find, no USERNAME/USERDOMAIN filter, no PowerShell/WMI, no SetErrorLevel 0, no data deletion.
  assert.doesNotMatch(source, /taskkill|Stop-Process|KillProcess|KILL_PROCESS|TerminateProcess/i)
  assert.doesNotMatch(
    source,
    /ReadEnvStr|USERNAME|USERDOMAIN|PowerShellPath|Get-CimInstance|Win32_Process|\$CmdPath|\$FindPath|find\.exe/i
  )
  assert.doesNotMatch(source, /\bSetErrorLevel\s+0\b/i)
  assert.doesNotMatch(source, /\b(?:RMDir|Delete)\b[^\n]*(?:\$APPDATA\b|\.vibechemy)/i)
  assert.doesNotMatch(source, /CurrentVersion\\Run|StartupApproved/i)

  // Structural + exact line-for-line golden verification of customCheckAppRunning.
  // (electron-builder's StrContains.nsh defines only installer Function StrContains, not un.StrContains,
  // so keeping the inline LogicLib loop and pinning every line + preprocessor guard works in both builds.)
  const checkLines = annotateLogicLib(macros.get('customCheckAppRunning').lines)
  assert.deepEqual(
    checkLines.map((l) => ({ text: l.text, pp: l.pp })),
    GOLDEN_CUSTOM_CHECK_APP_RUNNING,
    'customCheckAppRunning must match the golden line-for-line contract'
  )
  const checkTexts = checkLines.map((l) => l.text)
  assert.equal(checkTexts[0], 'StrCpy $R5 2', 'must default to fail-closed state ($R5 = 2)')

  const execLine = checkLines.find(
    (l) =>
      l.text ===
      'nsExec::ExecToStack \'"$SYSDIR\\tasklist.exe" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH\''
  )
  assert.ok(execLine, 'expected direct tasklist.exe ExecToStack call with IMAGENAME filter only')
  assert.deepEqual(execLine.logic, [], 'tasklist must run unconditionally without a USERNAME guard')

  const markAbsent = checkLines.find((l) => l.text === 'StrCpy $R5 0')
  assert.ok(markAbsent, 'expected positive-absence mark $R5 = 0')
  assert.deepEqual(
    markAbsent.logic,
    ['${If} $R0 == 0', '${If} $R1 != ""'],
    'marking absent must require tasklist exit 0 and non-empty stdout'
  )

  const markRunning = checkLines.find((l) => l.text === 'StrCpy $R5 1')
  assert.ok(markRunning, 'expected running mark $R5 = 1')
  assert.equal(
    markRunning.logic[markRunning.logic.length - 1],
    '${If} $R0 == "${APP_EXECUTABLE_FILENAME}"',
    'marking running must match ${APP_EXECUTABLE_FILENAME}'
  )

  // Every MessageBox in the entire file must sit inside `${IfNot} ${Silent}`.
  const msgBoxes = checkLines.filter((l) => /^MessageBox\b/i.test(l.text))
  assert.equal(msgBoxes.length, 4, 'expected 4 MessageBoxes (installer/uninstaller x running/check-failed)')
  for (const box of msgBoxes) {
    assert.ok(
      box.logic.some((g) => /^\$\{IfNot\} \$\{Silent\}$/i.test(g)),
      `MessageBox at line ${box.lineNo} must be guarded by \${IfNot} \${Silent}`
    )
  }

  // Exact running-refusal copy and fail-closed copy in the right BUILD_UNINSTALLER branch (no swaps).
  const hasBox = (branch, ppBranch, expectedText) =>
    msgBoxes.some((b) => b.logic[0] === branch && b.pp.includes(ppBranch) && b.text.includes(expectedText))

  assert.ok(
    hasBox(
      '${If} $R5 == 1',
      '!ifdef BUILD_UNINSTALLER',
      'Vibechemy or its background session host is still running.$\\r$\\n$\\r$\\nUninstall never closes your panes for you. Open Vibechemy, choose File > Quit and Close All Panes, then run uninstall again.'
    ),
    'uninstaller running branch must carry exact uninstaller running-refusal text'
  )
  assert.ok(
    hasBox(
      '${If} $R5 == 1',
      '!ifdef BUILD_UNINSTALLER:else',
      'Vibechemy or its background session host is still running.$\\r$\\n$\\r$\\nSetup never closes your panes for you. Open Vibechemy, choose File > Quit and Close All Panes, then run setup again.'
    ),
    'installer running branch must carry exact installer running-refusal text'
  )
  assert.ok(
    hasBox(
      '${ElseIf} $R5 != 0',
      '!ifdef BUILD_UNINSTALLER',
      'Uninstall could not check whether Vibechemy is running, so it changed nothing.$\\r$\\n$\\r$\\nClose Vibechemy (File > Quit and Close All Panes), then run uninstall again.'
    ),
    'uninstaller fail-closed branch must carry uninstaller check-error text'
  )
  assert.ok(
    hasBox(
      '${ElseIf} $R5 != 0',
      '!ifdef BUILD_UNINSTALLER:else',
      'Setup could not check whether Vibechemy is running, so it changed nothing.$\\r$\\n$\\r$\\nClose Vibechemy (File > Quit and Close All Panes), then run setup again.'
    ),
    'installer fail-closed branch must carry installer check-error text'
  )

  // Distinct silent exit codes: `SetErrorLevel 2` for running and `SetErrorLevel 3` for could-not-check, each followed by `Quit`.
  const errorLevelIndices = checkLines
    .map((l, i) => (/^SetErrorLevel \d+$/.test(l.text) ? i : -1))
    .filter((i) => i !== -1)
  assert.equal(errorLevelIndices.length, 2, 'expected exactly two SetErrorLevel lines (2 running, 3 check failed)')
  const refusalOutcomes = errorLevelIndices.map((i) => {
    assert.equal(
      checkLines[i + 1]?.text,
      'Quit',
      `${checkLines[i].text} at line ${checkLines[i].lineNo} must be followed by Quit`
    )
    return [checkLines[i].logic[0], checkLines[i].text]
  })
  assert.deepEqual(refusalOutcomes, [
    ['${If} $R5 == 1', 'SetErrorLevel 2'],
    ['${ElseIf} $R5 != 0', 'SetErrorLevel 3']
  ])

  // Structural verification of customUnInstall: no MessageBoxes, and all destructive cleanup sits inside `${ifNot} ${isUpdated}`.
  const uninstallLines = annotateLogicLib(macros.get('customUnInstall').lines)
  assert.equal(
    uninstallLines.filter((l) => /^MessageBox\b/i.test(l.text)).length,
    0,
    'customUnInstall must not display a MessageBox'
  )
  const cleanupOps = uninstallLines.filter((l) => /^(?:DeleteRegValue|DeleteRegKey|RMDir|Delete)\b/i.test(l.text))
  assert.equal(cleanupOps.length, 1, 'expected only updater cache cleanup in customUnInstall')
  for (const op of cleanupOps) {
    assert.ok(
      op.logic.some((g) => /^\$\{ifNot\} \$\{isUpdated\}$/i.test(g)),
      `uninstall cleanup "${op.text}" must sit inside \${ifNot} \${isUpdated}`
    )
  }
  assert.ok(
    cleanupOps.some((op) => op.text === 'RMDir /r "$LOCALAPPDATA\\vibechemy-updater"'),
    'customUnInstall must remove $LOCALAPPDATA\\vibechemy-updater'
  )
}

test('build/installer.nsh satisfies full structural contract (refusal, positive absence, per-user, uninstall cleanup)', () => {
  assertInstallerIncludeContract(installerNsh)
})

test('installer.nsh structural assertions kill refusal and cleanup mutations', () => {
  const mutations = [
    ['M1: running check inverted', installerNsh.replace('${If} $R5 == 1', '${If} $R5 == 0')],
    [
      'M2: fail-closed branch removed',
      installerNsh.replace(/\s*\$\{ElseIf\} \$R5 != 0[\s\S]*?SetErrorLevel 3\r?\n\s+Quit/, '')
    ],
    ['M3: first Quit removed', installerNsh.replace(/SetErrorLevel 2\r?\n\s+Quit/, 'SetErrorLevel 2')],
    [
      'M4: customCheckAppRunning wrapped in !ifndef BUILD_UNINSTALLER',
      installerNsh.replace(
        /!macro customCheckAppRunning[\s\S]*?!macroend/,
        (m) => `!ifndef BUILD_UNINSTALLER\n${m}\n!endif`
      )
    ],
    [
      'M5: customInstallMode made installer-only',
      installerNsh.replace(
        /!macro customInstallMode[\s\S]*?!macroend/,
        (m) => `!ifndef BUILD_UNINSTALLER\n${m}\n!endif`
      )
    ],
    [
      'M6: installer and uninstaller texts swapped',
      installerNsh
        .replace('Uninstall never closes', '__TMP_UNINST__')
        .replace('Setup never closes', 'Uninstall never closes')
        .replace('__TMP_UNINST__', 'Setup never closes')
    ],
    ['M7: box shown in silent mode', installerNsh.replace('${IfNot} ${Silent}', '${If} 1 == 1')],
    [
      'M8: updater cleanup moved out of isUpdated guard',
      installerNsh.replace(
        /(\$\{ifNot\} \$\{isUpdated\}\r?\n)([\s\S]*?)(RMDir \/r "\$LOCALAPPDATA\\vibechemy-updater"\r?\n\s*ClearErrors\r?\n)/,
        '$3    $1$2'
      )
    ],
    [
      'M9: customRemoveFiles added deleting $APPDATA\\vibechemy',
      `${installerNsh}\n!macro customRemoveFiles\n  RMDir /r "$APPDATA\\vibechemy"\n!macroend\n`
    ],
    ['M10: refusal exit code 0', installerNsh.replace('SetErrorLevel 2', 'SetErrorLevel 0')],
    ['K3: check-failed exit code collapsed to 2', installerNsh.replace('SetErrorLevel 3', 'SetErrorLevel 2')],
    [
      'M11: Run-value cleanup added despite no login item',
      installerNsh.replace(
        'RMDir /r "$LOCALAPPDATA\\vibechemy-updater"',
        'DeleteRegValue HKCU "Software\\Microsoft\\Windows\\CurrentVersion\\Run" "${APP_ID}"\n      RMDir /r "$LOCALAPPDATA\\vibechemy-updater"'
      )
    ]
  ]

  for (const [label, mutated] of mutations) {
    assert.notEqual(mutated, installerNsh, `${label} failed to mutate source`)
    assert.throws(() => assertInstallerIncludeContract(mutated), `structural contract must kill ${label}`)
  }
})

test('installer.nsh golden + structural assertions kill search-loop mutations (N1 to N7)', () => {
  const mutations = [
    [
      'N1: searched length is wrong',
      installerNsh.replace('StrLen $R2 "${APP_EXECUTABLE_FILENAME}"', 'StrLen $R2 "wrong.exe"')
    ],
    [
      'N2: absent mark moved after the loop',
      installerNsh.replace(/(\s*)StrCpy \$R5 0\r?\n([\s\S]*?\$\{Loop\})/, '$2\n$1StrCpy $R5 0')
    ],
    ['N3: loop never runs', installerNsh.replace('${DoWhile} $R4 < $R3', '${DoWhile} $R4 > $R3')],
    ['N4: Pop of tasklist output dropped', installerNsh.replace(/\r?\n\s*Pop \$R1/, '')],
    ['N5: substring offset fixed at 0', installerNsh.replace('StrCpy $R0 $R1 $R2 $R4', 'StrCpy $R0 $R1 $R2 0')],
    ['N6: offset never advances', installerNsh.replace('IntOp $R4 $R4 + 1', 'IntOp $R4 $R4 + 0')],
    [
      'N7: case-sensitive compare',
      installerNsh.replace('${If} $R0 == "${APP_EXECUTABLE_FILENAME}"', '${If} $R0 S== "${APP_EXECUTABLE_FILENAME}"')
    ]
  ]

  for (const [label, mutated] of mutations) {
    assert.notEqual(mutated, installerNsh, `${label} failed to mutate source`)
    assert.throws(() => assertInstallerIncludeContract(mutated), `golden contract must kill ${label}`)
  }
})

test('check-running-harness.nsi runs only customCheckAppRunning silently with zero writes', () => {
  const harness = readFileSync(join(repoRoot, 'src/packaging/fixtures/check-running-harness.nsi'), 'utf8')
  assert.match(harness, /^SilentInstall silent$/m)
  assert.match(harness, /^RequestExecutionLevel user$/m)
  assert.match(harness, /!ifdef HARNESS_FAIL_CHECK/)
  assert.match(harness, /!include "\$\{INCLUDE_NSH\}"/)
  assert.match(harness, /!insertmacro customCheckAppRunning/)
  assert.match(harness, /SetErrorLevel 0/)
  assert.doesNotMatch(harness, /USERNAME/i)
  assert.doesNotMatch(harness, /WriteReg|DeleteReg|CreateShortCut|RMDir|SetOutPath|\bFile\b/i)
})

test('package.json wires build:unpack:win and build:installer:win through scripts/build-win.mjs with native guards', () => {
  assert.equal(
    pkg.scripts['build:unpack:win'],
    'node scripts/install-natives.mjs rebuild:electron:win && npm run build && node scripts/build-win.mjs dir'
  )
  assert.equal(
    pkg.scripts['build:installer:win'],
    'node scripts/install-natives.mjs rebuild:electron:win && npm run build && node scripts/build-win.mjs nsis'
  )
})

test('build-win defaults output to dist inside checkout, honours all override forms, and prints output before building', async (t) => {
  const winRepo = 'C:\\work\\vibechemy'

  // Both dir and nsis default to `dist` inside the checkout (never /tmp/vibechemy-dist).
  for (const mode of ['dir', 'nsis']) {
    const def = buildWindowsConfig(mode, [], { env: {}, projectDir: winRepo, pathApi: path.win32 })
    assert.equal(def.config.directories.output, DEFAULT_WINDOWS_OUTPUT_DIR)
    assert.equal(def.outputDir, 'C:\\work\\vibechemy\\dist')
    assert.equal(
      def.config.nsis,
      undefined,
      'NSIS options live in electron-builder.yml, not duplicated in build-win.mjs'
    )
    const merged = await getConfig(repoRoot, null, def.config)
    assert.equal(merged.directories.output, 'dist')

    // CLI -c.directories.output=..., leading --, --config.directories.output=..., --output=..., and npm_config fallback.
    for (const [args, env] of [
      [['-c.directories.output=C:\\work\\vibechemy-dist'], {}],
      [['--', '-c.directories.output=C:\\work\\vibechemy-dist'], {}],
      [['--config.directories.output=C:\\work\\vibechemy-dist'], {}],
      [['-c.directories.output', 'C:\\work\\vibechemy-dist'], {}],
      [['--output=C:\\work\\vibechemy-dist'], {}],
      [[], { 'npm_config_c.directories.output': 'C:\\work\\vibechemy-dist' }],
      [[], { 'npm_config_config.directories.output': 'C:\\work\\vibechemy-dist' }]
    ]) {
      const res = buildWindowsConfig(mode, args, { env, projectDir: winRepo, pathApi: path.win32 })
      assert.equal(res.config.directories.output, 'C:\\work\\vibechemy-dist')
      assert.equal(res.outputDir, 'C:\\work\\vibechemy-dist')
      const mergedOverride = await getConfig(repoRoot, null, res.config)
      assert.equal(mergedOverride.directories.output, 'C:\\work\\vibechemy-dist')
    }
  }

  // Host guard & node-pty guard + log-before-build ordering.
  for (const [platform, arch] of [
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'x64'],
    ['win32', 'arm64']
  ]) {
    assert.throws(
      () => assertWindowsBuildHost(platform, arch),
      new RegExp('Refusing to build a Windows x64 package on ' + platform + '-' + arch)
    )
  }
  assert.doesNotThrow(() => assertWindowsBuildHost('win32', 'x64'))

  if (process.platform !== 'win32' || process.arch !== 'x64') {
    const script = join(repoRoot, 'scripts', 'build-win.mjs')
    for (const mode of ['dir', 'nsis']) {
      const result = spawnSync(process.execPath, [script, mode], { encoding: 'utf8' })
      assert.equal(result.status, 1)
      assert.match(result.stderr, /Refusing to build a Windows x64 package/)
    }
  }

  const root = mkdtempSync(join(tmpdir(), 'mc-win-build-guard-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fromProject = createRequire(join(root, 'package.json'))
  const pty = join(root, 'node_modules/node-pty')
  const binaries = join(pty, 'prebuilds/win32-x64')
  const ebDir = join(root, 'node_modules/electron-builder')
  mkdirSync(binaries, { recursive: true })
  mkdirSync(ebDir, { recursive: true })
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'node-pty': '1.2.0-beta.15' } }))
  writeFileSync(join(pty, 'package.json'), JSON.stringify({ version: '1.1.0' }))
  writeFileSync(
    join(ebDir, 'index.js'),
    'exports.Platform = { WINDOWS: { createTarget: (t, a) => ({ t, a }) } }; exports.Arch = { x64: 1 }; exports.DIR_TARGET = "dir"; exports.build = async () => [];'
  )
  writeFileSync(join(ebDir, 'package.json'), JSON.stringify({ main: 'index.js' }))

  await assert.rejects(
    () => runWindowsBuild('nsis', [], { platform: 'win32', arch: 'x64', requireFn: fromProject }),
    /node_modules has node-pty 1\.1\.0, package\.json pins 1\.2\.0-beta\.15\. Run npm ci first\./
  )

  writeFileSync(join(pty, 'package.json'), JSON.stringify({ version: '1.2.0-beta.15' }))
  await assert.rejects(
    () => runWindowsBuild('dir', [], { platform: 'win32', arch: 'x64', requireFn: fromProject }),
    /Missing node-pty prebuild for electron \(win32-x64\): .*conpty\.node/
  )

  for (const file of ['conpty.node', 'conpty_console_list.node']) writeFileSync(join(binaries, file), '')
  const events = []
  await runWindowsBuild('nsis', ['-c.directories.output=C:\\work\\vibechemy-dist'], {
    platform: 'win32',
    arch: 'x64',
    env: {},
    projectDir: winRepo,
    pathApi: path.win32,
    requireFn: fromProject,
    log: (msg) => events.push(['log', msg]),
    buildFn: async (opts) => {
      events.push(['build', opts])
      return []
    }
  })
  assert.equal(events.length, 2)
  assert.equal(events[0][0], 'log')
  assert.match(events[0][1], /C:\\work\\vibechemy-dist/)
  assert.equal(events[1][0], 'build')
  assert.equal(events[1][1].publish, 'never')
  assert.equal(events[1][1].targets.t, 'nsis')
  assert.equal(events[1][1].config.win, undefined)
  assert.equal(events[1][1].config.directories.output, 'C:\\work\\vibechemy-dist')
  assert.equal(events[1][1].config.nsis, undefined)

  // Unpacked dir build defaults to checkout/dist and prints it before building.
  const dirEvents = []
  await runWindowsBuild('dir', [], {
    platform: 'win32',
    arch: 'x64',
    env: {},
    projectDir: winRepo,
    pathApi: path.win32,
    requireFn: fromProject,
    log: (msg) => dirEvents.push(['log', msg]),
    buildFn: async (opts) => {
      dirEvents.push(['build', opts])
      return []
    }
  })
  assert.equal(dirEvents[0][0], 'log')
  assert.match(dirEvents[0][1], /C:\\work\\vibechemy\\dist/)
  assert.equal(dirEvents[1][1].targets.t, 'dir')
  assert.equal(dirEvents[1][1].config.directories.output, 'dist')
  assert.equal(dirEvents[1][1].config.win, undefined)
})

test('electron-builder.yml nsis block and win.publish: null suppress Windows update files directly while macOS/Linux/publish stay untouched', async () => {
  // 1. Direct read of electron-builder.yml (no CLI/JS overrides): NSIS options and win.publish: null live in the file.
  const diskCfg = await getConfig(repoRoot, null, null)
  assert.deepEqual(diskCfg.nsis, {
    artifactName: '${name}-${version}-setup.${ext}',
    shortcutName: '${productName}',
    uninstallDisplayName: '${productName}',
    include: 'build/installer.nsh',
    oneClick: false,
    perMachine: false,
    allowElevation: false,
    allowToChangeInstallationDirectory: false,
    packElevateHelper: false,
    createDesktopShortcut: true,
    runAfterFinish: true
  })
  assert.equal(diskCfg.win.publish, null, 'win.publish: null must live in electron-builder.yml')
  assert.deepEqual(diskCfg.publish, {
    provider: 'github',
    owner: 'DiamondAlchemy',
    repo: 'vibechemy',
    releaseType: 'draft'
  })
  assert.equal(diskCfg.mac.publish, undefined)
  assert.equal(diskCfg.linux.publish, undefined)

  // 2. Direct electron-builder --win (without build-win.mjs) validates and suppresses app-update.yml and latest.yml.
  const directPackager = new Packager({ projectDir: repoRoot })
  await directPackager.validateConfig()
  directPackager._appInfo = new AppInfo(directPackager, null)
  directPackager._framework = { name: 'electron' }
  const directWinHelper = await directPackager.createHelper(Platform.WINDOWS)
  assert.equal(
    await getAppUpdatePublishConfiguration(directWinHelper, null, Arch.x64, false),
    null,
    'direct electron-builder --win must not emit resources/app-update.yml'
  )
  assert.equal(
    await getPublishConfigs(directWinHelper, directPackager.config.nsis, Arch.x64, false),
    null,
    'direct electron-builder --win must not emit latest.yml'
  )

  // 3. Full build-win.mjs config validates and preserves output override + update suppression.
  const { config: extra } = buildWindowsConfig('nsis', ['-c.directories.output=C:\\work\\vibechemy-dist'], {
    env: {},
    projectDir: 'C:\\work\\vibechemy',
    pathApi: path.win32
  })
  const packager = new Packager({ projectDir: repoRoot, config: extra })
  await packager.validateConfig()
  packager._appInfo = new AppInfo(packager, null)
  packager._framework = { name: 'electron' }

  assert.equal(packager.config.directories.output, 'C:\\work\\vibechemy-dist')
  assert.equal(packager.config.win.signAndEditExecutable, false)
  assert.equal(packager.config.win.publish, null)

  const winHelper = await packager.createHelper(Platform.WINDOWS)
  assert.equal(
    await getAppUpdatePublishConfiguration(winHelper, null, Arch.x64, false),
    null,
    'Windows NSIS build must not emit resources/app-update.yml'
  )
  assert.equal(
    await getPublishConfigs(winHelper, packager.config.nsis, Arch.x64, false),
    null,
    'Windows NSIS build must not emit latest.yml'
  )

  // 4. Top-level publish, macOS, and Linux remain completely unchanged.
  assert.deepEqual(packager.config.publish, {
    provider: 'github',
    owner: 'DiamondAlchemy',
    repo: 'vibechemy',
    releaseType: 'draft'
  })
  const macHelper = await packager.createHelper(Platform.MAC)
  const macUpdate = await getAppUpdatePublishConfiguration(macHelper, null, Arch.arm64, false)
  assert.equal(macUpdate?.provider, 'github')
  assert.equal(macUpdate?.owner, 'DiamondAlchemy')
  assert.equal(macUpdate?.repo, 'vibechemy')
  assert.equal(macUpdate?.releaseType, 'draft')
  const linuxHelper = await packager.createHelper(Platform.LINUX)
  const linuxUpdate = await getAppUpdatePublishConfiguration(linuxHelper, null, Arch.x64, false)
  assert.equal(linuxUpdate?.provider, 'github')
  assert.equal(linuxUpdate?.owner, 'DiamondAlchemy')
  assert.equal(linuxUpdate?.repo, 'vibechemy')
  assert.equal(linuxUpdate?.releaseType, 'draft')
})
