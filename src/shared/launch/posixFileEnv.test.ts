import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileEnvError } from './envFromFile'
import { renderPosixCommand, posixShellQuote } from './posix'
import type { LaunchSpec } from './types'

describe.skipIf(process.platform === 'win32')('file-backed POSIX pane launches', () => {
  const fake = 'obvious-fake-bearer-$HOME;!é'
  let dir: string
  let file: string
  let spec: LaunchSpec
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'mc-file-env-'))
    file = join(dir, 'it\'s a "quoted" $file\\with\nlines')
    writeFileSync(file, fake + '\n', { mode: 0o600 })
    spec = {
      file: 'pane-probe',
      args: ['two words', "a'\\b"],
      cwd: dir,
      env: { PLAIN: 'ordinary value' },
      envFromFile: { MC_FAKE: file },
      unsetEnv: ['REMOVE_ME']
    }
  })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  function executable(name: string, script: string): void {
    writeFileSync(join(dir, name), '#!/bin/sh\n' + script, { mode: 0o700 })
  }

  describe.each(['/bin/sh', '/bin/zsh', '/bin/bash'])('with %s as the outer shell', (outer) => {
    function run(command: string): SpawnSyncReturns<string> {
      return spawnSync(outer, ['-c', command], {
        encoding: 'utf8',
        env: { PATH: dir, TRACE: join(dir, 'argv'), OBSERVED: join(dir, 'child'), REMOVE_ME: 'inherited', ZDOTDIR: dir }
      })
    }

    const shellMissing = !existsSync(outer)
    const shellTest = it.skipIf(shellMissing)
    shellTest('exports by name and execs the program without putting file contents in any recorded argv', () => {
      // Record all executable arguments, including the fixed system paths on the instrumented pass.
      const record = 'printf "%s\\0" "$0" "$@" >> "$TRACE"\n'
      executable('record-sh', record + 'exec /bin/sh "$@"')
      executable('tr', record + 'exec /usr/bin/tr "$@"')
      executable('cat', record + 'exec /bin/cat "$@"')
      executable('env', record + 'exec /usr/bin/env "$@"')
      executable('pane-probe', record + 'printf "%s\\0" "$$" "$MC_FAKE" "$PLAIN" "$REMOVE_ME" "$@" > "$OBSERVED"')
      const command = renderPosixCommand(spec)
      expect(command).toContain('export MC_FAKE')
      expect(command).toContain('exec "$@"')
      expect(command).not.toContain(fake)
      const instrumented = command.replace('/bin/sh -c', 'record-sh -c').replace('/usr/bin/tr', 'tr')
      for (const line of [command, instrumented]) {
        writeFileSync(join(dir, 'argv'), '')
        const child = run(line)
        expect([child.status, child.stdout, child.stderr]).toEqual([0, '', ''])
        expect(readFileSync(join(dir, 'child'), 'utf8').split('\0')).toEqual([
          String(child.pid),
          fake,
          'ordinary value',
          '',
          ...spec.args,
          ''
        ])
        const argv = readFileSync(join(dir, 'argv'), 'utf8')
        expect([line, argv].join('\n')).not.toContain(fake)
        expect(argv).toContain('pane-probe')
        if (line === instrumented) {
          expect(argv).toContain(join(dir, 'record-sh'))
          expect(argv).toContain(join(dir, 'tr'))
          expect(argv.split('\0')).toContain(file)
        }
      }

      // Regression control: the same final environment hides a real disclosure in env's argv.
      writeFileSync(join(dir, 'argv'), '')
      const old = 'env MC_FAKE="$(cat ' + posixShellQuote(file) + ')" pane-probe'
      expect(run(old).status).toBe(0)
      expect(readFileSync(join(dir, 'argv'), 'utf8').split('\0')).toContain('MC_FAKE=' + fake)
    })

    shellTest.each([
      ['missing', undefined],
      ['directory', undefined],
      ['empty', ''],
      ['newlines', '\n\n'],
      ['CRLF', fake + '\r\n'],
      ['whitespace', ' \t'],
      ['two lines', fake + '\nsecond\n'],
      ['NUL', fake + '\0byte'],
      ['DEL', fake + '\x7fbyte'],
      ['C1 control', fake + '\u0085'],
      ['nonbreaking space', fake + '\u00a0'],
      ['Unicode whitespace', fake + '\u2003'],
      ['BOM', '\ufeff' + fake]
    ] as const)('refuses a %s file before exec', (kind, contents) => {
      const target = kind === 'directory' ? dir : join(dir, 'token')
      if (contents !== undefined) writeFileSync(target, contents)
      executable('pane-probe', 'exit 43')
      const command = renderPosixCommand({ ...spec, envFromFile: { MC_FAKE: target } })
      expect(command).toContain(target)
      const result = run(command)
      expect([result.status, result.stderr, result.stdout]).toEqual([
        1,
        'Cannot read a nonempty file for MC_FAKE: ' + target + '\n',
        ''
      ])
    })

    it.skipIf(shellMissing || process.getuid?.() === 0)('names the unreadable file and variable before exec', () => {
      chmodSync(file, 0)
      const result = run(renderPosixCommand(spec))
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('MC_FAKE: ' + file)
      expect(result.stderr).not.toContain(fake)
    })
  })

  const fish = ['/opt/homebrew/bin/fish', '/usr/local/bin/fish', '/usr/bin/fish'].find((path) => existsSync(path))
  it.runIf(fish !== undefined)('runs the read under sh when fish is the outer shell', () => {
    executable('pane-probe', 'printf "%s\\0" "$MC_FAKE" "$@"')
    const result = spawnSync(fish!, ['--no-config', '-c', renderPosixCommand(spec)], {
      encoding: 'utf8',
      env: { PATH: dir }
    })
    expect(result.status).toBe(0)
    expect(result.stdout.split('\0')).toEqual([fake, ...spec.args, ''])
  })

  it.each([
    [{ envFromFile: { MC_FAKE: 'relative' } }, 'Provide an absolute file path for MC_FAKE.'],
    [{ envFromFile: { 'bad name': '/file' } }, 'A file-backed environment variable has an invalid name.'],
    [{ env: { MC_FAKE: fake } }, 'The launch specifies MC_FAKE more than once.']
  ] as const)('reports invalid file references before the pane is replaced', (invalid, message) => {
    const launch = (): string => renderPosixCommand({ ...spec, ...invalid })
    expect(launch).toThrow(FileEnvError)
    expect(launch).toThrow(message)
  })
})
