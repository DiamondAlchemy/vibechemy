import { expect, it } from 'vitest'
import { LineReader, encodeLine } from './framing'
const bytes = new TextEncoder()
it('reads fragmented UTF-8 and multiple objects in order', () => {
  const reader = new LineReader()
  const wire = bytes.encode(encodeLine({ text: '🌳\n' }) + encodeLine({ n: 2 }))
  expect(Array.from(wire).flatMap((b) => reader.push(Uint8Array.of(b)))).toEqual([
    { value: { text: '🌳\n' } },
    { value: { n: 2 } }
  ])
})
it('reports malformed and oversized lines once, then resumes at the delimiter', () => {
  const reader = new LineReader(12)
  expect(reader.push(bytes.encode('1234567890123'))).toEqual([{ error: 'Line too large' }])
  expect(reader.push(bytes.encode('more\nnull\n[]\n!\n{}\n'))).toEqual([
    { error: 'Expected a JSON object' },
    { error: 'Expected a JSON object' },
    { error: 'Invalid JSON line' },
    { value: {} }
  ])
  expect(reader.push(bytes.encode('{"é":"ééé"}\n'))).toEqual([{ error: 'Line too large' }])
})
