/** Edit one JSON object path without serializing neighboring bytes. Missing parents may be
 * inserted, but existing non-object parents and duplicate keys on the path are refused. */
export function editConfigKey(raw: string, target: string[], replacement?: unknown): string {
  JSON.parse(raw)
  let i = 0
  const space = (): void => {
    while (/\s/.test(raw[i] ?? '') && i < raw.length) i++
  }
  const string = (): string => {
    const start = i++
    while (i < raw.length) {
      if (raw[i++] === '\\') i++
      else if (raw[i - 1] === '"') break
    }
    return JSON.parse(raw.slice(start, i))
  }
  let edit: [number, number, string] | undefined
  const value = (path: string[]): void => {
    space()
    const parent = path.length < target.length && path.every((p, n) => p === target[n])
    if (replacement !== undefined && parent && raw[i] !== '{') throw new Error('Config path must be an object')
    if (raw[i] === '"') {
      string()
      return
    }
    if (raw[i] === '{') {
      i++
      space()
      let comma = -1
      const seen = new Set<string>()
      while (raw[i] !== '}') {
        const start = i
        const key = string()
        space()
        i++
        space()
        if (seen.has(key) && parent) throw new Error('Ambiguous config keys')
        seen.add(key)
        const valueStart = i
        value([...path, key])
        const end = i
        space()
        if (parent && path.length === target.length - 1 && key === target[path.length]) {
          edit =
            replacement === undefined
              ? raw[i] === ','
                ? [start, i + 1, '']
                : [comma < 0 ? start : comma, end, '']
              : [valueStart, end, JSON.stringify(replacement)]
        }
        if (raw[i] !== ',') break
        comma = i++
        space()
      }
      if (replacement !== undefined && parent && !seen.has(target[path.length])) {
        let nested = replacement
        for (let n = target.length - 1; n > path.length; n--) nested = { [target[n]]: nested }
        edit = [i, i, `${seen.size ? ',' : ''}${JSON.stringify(target[path.length])}:${JSON.stringify(nested)}`]
      }
      i++
      return
    }
    if (raw[i] === '[') {
      i++
      space()
      while (raw[i] !== ']') {
        value([...path, '[]'])
        space()
        if (raw[i] !== ',') break
        i++
      }
      i++
      return
    }
    while (i < raw.length && !/[\s,}\]]/.test(raw[i])) i++
  }
  value([])
  return edit ? raw.slice(0, edit[0]) + edit[2] + raw.slice(edit[1]) : raw
}
