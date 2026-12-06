import { describe, expect, it, vi } from 'vitest'
import { createPinSaveQueue, loadPin, pinToWrite } from './pinSaveQueue'

class Writes {
  readonly values: string[] = []
  complete!: () => void
  fail!: (error: Error) => void

  write = (value: string): Promise<void> => {
    this.values.push(value)
    return new Promise((resolve, reject) => {
      this.complete = resolve
      this.fail = reject
    })
  }
}

describe('loading a workspace pin', () => {
  it('uses a successful pending save, including a clear', async () => {
    const readStored = vi.fn().mockResolvedValue('older pin')
    await expect(loadPin(Promise.resolve(''), readStored)).resolves.toBe('')
    expect(readStored).not.toHaveBeenCalled()
  })

  it('recovers the stored pin when the pending save rejects', async () => {
    const readStored = vi.fn().mockResolvedValue('stored pin')
    await expect(loadPin(Promise.reject(new Error('save failed')), readStored)).resolves.toBe('stored pin')
    expect(readStored).toHaveBeenCalledOnce()
  })

  it.each([false, true])('propagates a failed storage read (pending save failed: %s)', async (failedSave) => {
    const error = new Error('read failed')
    const readStored = vi.fn().mockRejectedValue(error)
    const pending = failedSave ? Promise.reject(new Error('save failed')) : undefined
    await expect(loadPin(pending, readStored)).rejects.toBe(error)
    expect(readStored).toHaveBeenCalledOnce()
  })
})

describe('workspace pin saves', () => {
  it('waits for the stored pin before a blur can write, even after typing or clearing', () => {
    expect(pinToWrite(null, 'draft', false)).toBeNull()
    expect(pinToWrite(null, '', false)).toBeNull()
  })

  it('leaves the pin alone after Escape and Enter, even during a broadcast', () => {
    expect(pinToWrite(null, null, false)).toBeNull()
    expect(pinToWrite('stored', null, true)).toBeNull()
  })

  it('writes a real edit after load once and still accepts an intentional clear', () => {
    expect(pinToWrite('stored', 'updated', false)).toBe('updated')
    expect(pinToWrite('updated', 'updated', false)).toBeNull()
    expect(pinToWrite('updated', '', false)).toBe('')
    expect(pinToWrite('stored', 'stored', true)).toBe('stored')
  })

  it('sends the latest edit after the in-flight save, including a clear', async () => {
    const writes = new Writes()
    const queue = createPinSaveQueue(writes.write)
    const done = queue.save('first')
    await Promise.resolve()
    expect(queue.save('second')).toBe(done)
    expect(queue.save('')).toBe(done)
    expect(writes.values).toEqual(['first'])
    writes.complete()
    await Promise.resolve()
    expect(writes.values).toEqual(['first', ''])
    writes.complete()
    await expect(done).resolves.toBe('')
    expect(queue.pending).toBeUndefined()
  })

  it('keeps a reversion to the in-flight value without broadcasting it twice', async () => {
    const writes = new Writes()
    const queue = createPinSaveQueue(writes.write)
    const done = queue.save('original')
    await Promise.resolve()
    queue.save('intermediate')
    queue.save('original')
    writes.complete()
    await expect(done).resolves.toBe('original')
    expect(writes.values).toEqual(['original'])
  })

  it('delivers a queued edit after failure and allows a failed latest edit to be retried', async () => {
    const writes = new Writes()
    const queue = createPinSaveQueue(writes.write)
    const done = queue.save('first')
    await Promise.resolve()
    queue.save('latest')
    writes.fail(new Error('first failed'))
    await Promise.resolve()
    expect(writes.values).toEqual(['first', 'latest'])
    writes.fail(new Error('latest failed'))
    await expect(done).rejects.toThrow('latest failed')
    const retry = queue.save('latest')
    await Promise.resolve()
    writes.complete()
    await expect(retry).resolves.toBe('latest')
  })
})
