const keys = new Map(Object.entries({ Enter: '\r', Escape: '\x1b', Tab: '\t', Space: ' ' }))
const arrows = new Map(Object.entries({ Up: 'A', Down: 'B', Right: 'C', Left: 'D' }))

export function namedKey(name: string, applicationCursor: boolean): string {
  if (/^[A-Za-z0-9]$/.test(name)) return name
  const arrow = arrows.get(name)
  if (arrow) return (applicationCursor ? '\x1bO' : '\x1b[') + arrow
  const key = keys.get(name)
  if (key === undefined) throw new Error('Unknown key: ' + name)
  return key
}

export function pasteBytes(text: string, bracketed: boolean): string {
  if (!text) return ''
  const body = text.replace(/\n/g, '\r')
  return bracketed ? '\x1b[200~' + body + '\x1b[201~' : body
}
