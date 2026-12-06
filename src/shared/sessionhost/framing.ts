export const MAX_LINE_BYTES = 64 * 1024 * 1024 // Large captures include up to 50,000 rows.
type Frame = { value: Record<string, unknown> } | { error: string }
export function encodeLine(message: object): string {
  return JSON.stringify(message) + '\n'
}

/** Count bytes before decoding, including across fragmented multibyte characters. */
export class LineReader {
  private buffer = new Uint8Array(0)
  private length = 0
  private skipping = false
  private decoder = new TextDecoder('utf-8', { fatal: true })
  constructor(public limit = MAX_LINE_BYTES) {}

  push(chunk: Uint8Array): Frame[] {
    return [...this.frames(chunk)]
  }

  *frames(chunk: Uint8Array): Generator<Frame> {
    let start = 0
    while (start < chunk.length) {
      const lf = chunk.indexOf(10, start)
      const part = chunk.subarray(start, lf < 0 ? chunk.length : lf)
      if (!this.skipping) {
        const total = this.length + part.length
        if (total > this.limit) {
          yield { error: 'Line too large' }
          this.skipping = true
        } else if (lf >= 0 && this.length === 0) {
          yield this.parse(part)
        } else {
          if (total > this.buffer.length) {
            const grown = new Uint8Array(Math.min(this.limit, Math.max(total, 256, this.buffer.length * 2)))
            grown.set(this.buffer.subarray(0, this.length))
            this.buffer = grown
          }
          this.buffer.set(part, this.length)
          this.length = total
          if (lf >= 0) yield this.parse(this.buffer.subarray(0, total))
        }
      }
      if (lf < 0) break
      this.length = 0
      this.skipping = false
      start = lf + 1
    }
  }

  private parse(bytes: Uint8Array): Frame {
    try {
      const value = JSON.parse(this.decoder.decode(bytes))
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { error: 'Expected a JSON object' }
      return { value }
    } catch {
      return { error: 'Invalid JSON line' }
    }
  }
}
