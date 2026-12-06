import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import pkg from '../../package.json' with { type: 'json' }

const require = createRequire(import.meta.url)
const afterPackMod = require('../../build/afterPack.js')
const { addWinAsarIntegrity } = require('app-builder-lib/out/electron/electronWin')
const resedit = createRequire(require.resolve('app-builder-lib'))('resedit')

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const samplePePath = join(repoRoot, 'node_modules/node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe')
const iconPath = join(repoRoot, 'build/icon.ico')

test('parseWindowsVersion converts semver and prerelease strings to 4 clamped 16-bit numbers', () => {
  assert.deepEqual(afterPackMod.parseWindowsVersion('0.1.0'), [0, 1, 0, 0])
  assert.deepEqual(afterPackMod.parseWindowsVersion('1.2.3.4'), [1, 2, 3, 4])
  assert.deepEqual(afterPackMod.parseWindowsVersion('2.5.1-beta.7'), [2, 5, 1, 0])
  assert.deepEqual(afterPackMod.parseWindowsVersion('70000.1.0'), [65535, 1, 0, 0])
})

test(
  'afterPack embeds build/icon.ico and Vibechemy version info while preserving INTEGRITY/ELECTRONASAR byte-for-byte',
  { skip: !existsSync(samplePePath) },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-win-resedit-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const exePath = join(dir, 'vibechemy.exe')
    // Produce an unsigned PE fixture matching upstream electron.exe (OpenConsole.exe ships Authenticode-signed).
    const unsignedFixture = Buffer.from(
      resedit.NtExecutable.from(readFileSync(samplePePath), { ignoreCert: true }).generate()
    )
    writeFileSync(exePath, unsignedFixture)

    // 1. Run electron-builder's real addWinAsarIntegrity first (same order as ElectronFramework.beforeCopyExtraFiles).
    const integrityInput = {
      'resources/app.asar': { algorithm: 'SHA256', hash: '0123456789abcdef'.repeat(4) }
    }
    await addWinAsarIntegrity(exePath, integrityInput)

    const beforeRes = resedit.NtExecutableResource.from(
      resedit.NtExecutable.from(readFileSync(exePath), { ignoreCert: true })
    )
    const beforeIntegrity = afterPackMod.findAsarIntegrityEntry(beforeRes.entries)
    assert.ok(beforeIntegrity, 'expected addWinAsarIntegrity to write INTEGRITY/ELECTRONASAR')
    const expectedIntegrityBin = Buffer.from(beforeIntegrity.bin)

    // 2. Run the real build/afterPack.js hook for win32 with signAndEditExecutable: false.
    await afterPackMod.default({
      electronPlatformName: 'win32',
      appOutDir: dir,
      packager: {
        buildResourcesDir: join(repoRoot, 'build'),
        platformSpecificBuildOptions: { signAndEditExecutable: false },
        appInfo: {
          productName: 'Vibechemy',
          productFilename: 'vibechemy',
          description: pkg.description,
          companyName: pkg.author,
          copyright: 'Copyright © 2026 The Vibechemy Authors',
          version: pkg.version,
          buildVersion: pkg.version
        }
      }
    })

    // 3. Re-parse vibechemy.exe and check icon, version info, AND byte-identical ASAR integrity.
    const afterExe = resedit.NtExecutable.from(readFileSync(exePath), { ignoreCert: true })
    const afterRes = resedit.NtExecutableResource.from(afterExe)

    const iconFile = resedit.Data.IconFile.from(readFileSync(iconPath))
    const groups = resedit.Resource.IconGroupEntry.fromEntries(afterRes.entries)
    assert.ok(groups.length >= 1, 'expected icon group in patched exe')
    assert.equal(groups[0].icons.length, iconFile.icons.length)
    assert.deepEqual(
      groups[0].icons.map((i) => `${i.width}x${i.height}`),
      iconFile.icons.map((i) => `${i.width}x${i.height}`)
    )

    const vis = resedit.Resource.VersionInfo.fromEntries(afterRes.entries)
    assert.equal(vis.length, 1)
    const lang = vis[0].getAllLanguagesForStringValues()[0]
    const strings = vis[0].getStringValues(lang)
    assert.equal(strings.ProductName, 'Vibechemy')
    assert.equal(strings.FileDescription, pkg.description)
    assert.equal(strings.CompanyName, pkg.author)
    assert.equal(strings.OriginalFilename, 'vibechemy.exe')
    assert.equal(strings.InternalName, 'vibechemy')
    assert.equal(strings.FileVersion, pkg.version)
    assert.equal(strings.ProductVersion, pkg.version)
    assert.equal(strings.LegalCopyright, 'Copyright © 2026 The Vibechemy Authors')

    const [maj, min, pat, rev] = afterPackMod.parseWindowsVersion(pkg.version)
    assert.equal(vis[0].fixedInfo.fileVersionMS, (maj << 16) | min)
    assert.equal(vis[0].fixedInfo.fileVersionLS, (pat << 16) | rev)
    assert.equal(vis[0].fixedInfo.productVersionMS, (maj << 16) | min)
    assert.equal(vis[0].fixedInfo.productVersionLS, (pat << 16) | rev)

    const afterIntegrity = afterPackMod.findAsarIntegrityEntry(afterRes.entries)
    assert.ok(afterIntegrity, 'expected INTEGRITY/ELECTRONASAR to survive icon/version patching')
    assert.equal(
      Buffer.from(afterIntegrity.bin).equals(expectedIntegrityBin),
      true,
      'INTEGRITY/ELECTRONASAR bytes must remain identical'
    )
    const parsedIntegrity = JSON.parse(Buffer.from(afterIntegrity.bin).toString('utf8'))
    assert.deepEqual(parsedIntegrity, [
      { file: 'resources\\app.asar', alg: 'SHA256', value: '0123456789abcdef'.repeat(4) }
    ])
  }
)

test('afterPack skips Windows exe patching when signAndEditExecutable is not false or platform is linux', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mc-win-resedit-noop-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  // Neither call should throw even though no vibechemy.exe exists in dir.
  await afterPackMod.default({
    electronPlatformName: 'win32',
    appOutDir: dir,
    packager: {
      buildResourcesDir: join(repoRoot, 'build'),
      platformSpecificBuildOptions: { signAndEditExecutable: true },
      appInfo: { productFilename: 'vibechemy' }
    }
  })
  await afterPackMod.default({
    electronPlatformName: 'linux',
    appOutDir: dir,
    packager: {}
  })
})
