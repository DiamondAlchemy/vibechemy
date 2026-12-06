import { expect, it } from 'vitest'
import { PROTOCOL_VERSION, helloSchema, requestSchema } from './protocol'
import { namedKey, pasteBytes } from './input'

it('requires a versioned hello, request id, safe name and structured launch', () => {
  expect(helloSchema.parse({ op: 'hello', nonce: 'a'.repeat(64), version: PROTOCOL_VERSION }).nonce).toBe(
    'a'.repeat(64)
  )
  const req = {
    id: 1,
    op: 'create',
    name: 'A_09',
    cols: 80,
    rows: 24,
    launch: { file: 'node', args: [], cwd: '.', env: {}, unsetEnv: [] }
  }
  expect(requestSchema.parse(req)).toEqual(req)
  for (const patch of [
    { id: undefined },
    { name: '' },
    { name: 'x-2' },
    { name: 'a\n' },
    { rows: 0 },
    { cols: 0.1 },
    { launch: 'cmd string' }
  ]) {
    expect(requestSchema.safeParse({ ...req, ...patch }).success).toBe(false)
  }
})

it('accepts a complete optional viewer size and rejects partial or out-of-range dimensions', () => {
  const attach = { id: 1, op: 'attach', name: 'pane' }
  expect(requestSchema.parse(attach)).toEqual(attach)
  const sized = { ...attach, cols: 30, rows: 8 }
  expect(requestSchema.parse(sized)).toEqual(sized)
  for (const fields of [{ cols: 30 }, { rows: 8 }, { cols: 1, rows: 8 }, { cols: 30, rows: 0 }]) {
    expect(requestSchema.safeParse({ ...attach, ...fields }).success).toBe(false)
  }
})

it('encodes only the named keys and single alphanumerics', () => {
  const keys = ['Enter', 'Escape', 'Tab', 'Space', 'Up', 'Down', 'Left', 'Right', 'a', 'Z', '0', '9']
  expect(keys.map((k) => namedKey(k, false))).toEqual([
    '\r',
    '\x1b',
    '\t',
    ' ',
    '\x1b[A',
    '\x1b[B',
    '\x1b[D',
    '\x1b[C',
    'a',
    'Z',
    '0',
    '9'
  ])
  expect(keys.slice(4, 8).map((k) => namedKey(k, true))).toEqual(['\x1bOA', '\x1bOB', '\x1bOD', '\x1bOC'])
  for (const k of ['F1', '__proto__', 'toString', 'aa', '-', ''])
    expect(() => namedKey(k, false)).toThrow(/unknown key/i)
})

it('replaces every LF and appends no submit key', () => {
  expect(pasteBytes('a\r\nb\n', false)).toBe('a\r\rb\r')
  expect(pasteBytes('λ\nb', true)).toBe('\x1b[200~λ\rb\x1b[201~')
})

it('rejects NUL in launch strings before the native boundary', () => {
  const launch = { file: 'node', cwd: '.', args: [], env: {}, unsetEnv: [] }
  for (const fields of [
    { file: 'a\0b' },
    { cwd: 'a\0b' },
    { args: ['a\0b'] },
    { env: { 'a\0b': 'c' } },
    { env: { a: 'b\0c' } },
    { unsetEnv: ['a\0b'] }
  ]) {
    expect(
      requestSchema.safeParse({ id: 1, op: 'respawn', name: 'one', launch: { ...launch, ...fields } }).success
    ).toBe(false)
  }
})
