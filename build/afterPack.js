/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain JavaScript cannot carry TypeScript annotations */
// electron-builder afterPack hook (fires after packing, BEFORE code signing —
// platformPackager.doPack: beforeCopyExtraFiles (addWinAsarIntegrity), then emitAfterPack, then doSignAfterPack).
//
// - macOS: strips xattrs (com.apple.FinderInfo etc.) from the packed bundle; codesign
//   hard-fails on them ("resource fork, Finder information, or similar detritus not allowed").
// - Windows (when signAndEditExecutable is false): embeds build/icon.ico and version strings
//   into vibechemy.exe via pure-JS resedit (bundled with app-builder-lib — no winCodeSign
//   download, no symlink privileges), preserving the INTEGRITY/ELECTRONASAR resource byte-for-byte.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- electron-builder loads this hook via require(), so it must stay CJS
const { execSync } = require('child_process')
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CJS hook
const fs = require('fs')
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CJS hook
const { createRequire } = require('module')
// eslint-disable-next-line @typescript-eslint/no-require-imports -- CJS hook
const path = require('path')

function loadResedit() {
  try {
    return createRequire(require.resolve('app-builder-lib'))('resedit')
  } catch {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- fallback if hoisted directly
    return require('resedit')
  }
}

function parseWindowsVersion(version) {
  const core = String(version || '0.0.0').split(/[-+]/)[0]
  const parts = core.split('.').map((p) => {
    const n = Number.parseInt(p, 10)
    if (!Number.isFinite(n) || n < 0) return 0
    return Math.min(n, 65535)
  })
  while (parts.length < 4) parts.push(0)
  return parts.slice(0, 4)
}

function findAsarIntegrityEntry(entries) {
  return entries.find((e) => e.type === 'INTEGRITY' && e.id === 'ELECTRONASAR')
}

function patchWindowsExeResources({ exePath, iconPath, metadata }) {
  const resedit = loadResedit()
  const exeBuf = fs.readFileSync(exePath)
  const executable = resedit.NtExecutable.from(exeBuf, { ignoreCert: true })
  const resource = resedit.NtExecutableResource.from(executable)

  const integrityBefore = findAsarIntegrityEntry(resource.entries)
  const integrityBytesBefore = integrityBefore ? Buffer.from(integrityBefore.bin) : null

  const iconBuf = fs.readFileSync(iconPath)
  const iconFile = resedit.Data.IconFile.from(iconBuf)
  const iconGroups = resedit.Resource.IconGroupEntry.fromEntries(resource.entries)
  const targetIconId = iconGroups.length > 0 ? iconGroups[0].id : 1
  const targetIconLang = iconGroups.length > 0 ? iconGroups[0].lang : 1033
  resedit.Resource.IconGroupEntry.replaceIconsForResource(
    resource.entries,
    targetIconId,
    targetIconLang,
    iconFile.icons.map((item) => item.data)
  )

  const versionInfos = resedit.Resource.VersionInfo.fromEntries(resource.entries)
  const vi = versionInfos.length > 0 ? versionInfos[0] : resedit.Resource.VersionInfo.createEmpty()
  const languages = vi.getAllLanguagesForStringValues()
  const lang = languages.length > 0 ? languages[0] : { lang: 1033, codepage: 1200 }
  const [major, minor, patch, rev] = parseWindowsVersion(metadata.version)
  vi.setFileVersion(major, minor, patch, rev, lang.lang)
  vi.setProductVersion(major, minor, patch, rev, lang.lang)

  const stringValues = {
    ProductName: metadata.productName,
    FileDescription: metadata.fileDescription || metadata.productName,
    OriginalFilename: metadata.originalFilename,
    InternalName: metadata.internalName,
    FileVersion: metadata.fileVersion || metadata.version,
    ProductVersion: metadata.version
  }
  if (metadata.companyName) stringValues.CompanyName = metadata.companyName
  if (metadata.legalCopyright) stringValues.LegalCopyright = metadata.legalCopyright

  vi.setStringValues(lang, stringValues)
  vi.outputToResourceEntries(resource.entries)

  resource.outputResource(executable)
  const outputBuf = Buffer.from(executable.generate())

  // Self-verify round-trip before writing so a corrupt or stripped integrity entry fails loudly.
  const verifyExe = resedit.NtExecutable.from(outputBuf, { ignoreCert: true })
  const verifyRes = resedit.NtExecutableResource.from(verifyExe)
  if (integrityBytesBefore) {
    const integrityAfter = findAsarIntegrityEntry(verifyRes.entries)
    if (!integrityAfter || !Buffer.from(integrityAfter.bin).equals(integrityBytesBefore)) {
      throw new Error('afterPack: INTEGRITY/ELECTRONASAR resource was not preserved in ' + exePath)
    }
  }
  const verifyIcons = resedit.Resource.IconGroupEntry.fromEntries(verifyRes.entries)
  if (verifyIcons.length === 0 || verifyIcons[0].icons.length !== iconFile.icons.length) {
    throw new Error('afterPack: icon group verification failed for ' + exePath)
  }

  fs.writeFileSync(exePath, outputBuf)
  return {
    exePath,
    iconCount: verifyIcons[0].icons.length,
    integrityPreserved: Boolean(integrityBytesBefore)
  }
}

async function patchWindowsExeFromContext(context) {
  const packager = context.packager
  if (packager?.platformSpecificBuildOptions?.signAndEditExecutable !== false) return
  const appInfo = packager.appInfo
  const exePath = path.join(context.appOutDir, `${appInfo.productFilename}.exe`)
  const iconPath = path.join(packager.buildResourcesDir, 'icon.ico')
  if (!fs.existsSync(exePath)) {
    throw new Error('afterPack: expected Windows executable at ' + exePath)
  }
  if (!fs.existsSync(iconPath)) {
    throw new Error('afterPack: expected Windows icon at ' + iconPath)
  }
  const result = patchWindowsExeResources({
    exePath,
    iconPath,
    metadata: {
      productName: appInfo.productName,
      fileDescription: appInfo.description || appInfo.productName,
      companyName: appInfo.companyName || undefined,
      legalCopyright: appInfo.copyright || undefined,
      originalFilename: `${appInfo.productFilename}.exe`,
      internalName: appInfo.productFilename,
      version: appInfo.version,
      fileVersion: appInfo.buildVersion || appInfo.version
    }
  })
  console.log(
    `  • afterPack hook: patched Windows icon (${result.iconCount} sizes) and version info in ${exePath} (asarIntegrity=${result.integrityPreserved})`
  )
}

async function afterPack(context) {
  if (context.electronPlatformName === 'win32') {
    await patchWindowsExeFromContext(context)
    return
  }
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') return
  console.log(`  • afterPack hook: stripping xattrs under ${context.appOutDir}`)
  execSync(`xattr -cr "${context.appOutDir}"`, { stdio: 'inherit' })
  const left = execSync(`find "${context.appOutDir}" -xattrname com.apple.FinderInfo | wc -l`)
    .toString()
    .trim()
  console.log(`  • afterPack hook: FinderInfo xattrs remaining: ${left}`)
}

exports.default = afterPack
exports.parseWindowsVersion = parseWindowsVersion
exports.findAsarIntegrityEntry = findAsarIntegrityEntry
exports.patchWindowsExeResources = patchWindowsExeResources
