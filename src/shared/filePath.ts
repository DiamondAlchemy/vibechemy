export function folderBasename(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? ''
}

/** Abbreviate home-folder prefixes for display, preserving the rest of the path verbatim. */
export function shortHome(path: string): string {
  if (path.startsWith('/')) return path.replace(/^\/(?:Users|home)\/[^/]+/, '~')
  return path.replace(/^[a-z]:[\\/]Users[\\/][^\\/]+/i, '~')
}

export function localFileUrl(path: string): string {
  const drive = /^([a-z]):[\\/](.*)$/is.exec(path)
  if (drive) return `file:///${drive[1]}:/${drive[2].split(/[\\/]/).map(encodeURIComponent).join('/')}`
  if (path.startsWith('\\\\')) {
    return 'file://' + path.slice(2).split(/[\\/]/).map(encodeURIComponent).join('/')
  }
  return 'file://' + path.split('/').map(encodeURIComponent).join('/')
}
