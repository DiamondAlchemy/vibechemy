/** Keep Windows' original spelling when forwarding or repairing the process search path. */
export function pathKey(names: string[], platform: NodeJS.Platform): string | undefined {
  return names.find((name) => (platform === 'win32' ? name.toUpperCase() : name) === 'PATH')
}
