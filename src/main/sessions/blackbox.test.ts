import { describe, expect, it } from 'vitest'
import { appendRenderedTail, boundLastOutput, LAST_OUTPUT_MAX_CHARS, LAST_OUTPUT_MAX_LINES } from './blackbox'

describe('black-box output bounds', () => {
  it('keeps only the final 200 plain-text lines', () => {
    const output = Array.from({ length: LAST_OUTPUT_MAX_LINES + 5 }, (_, i) => `line-${i}`).join('\n')
    const bounded = boundLastOutput(`\u001b[31m${output}\u001b[0m`)

    expect(bounded.split('\n')).toHaveLength(LAST_OUTPUT_MAX_LINES)
    expect(bounded).not.toContain('\u001b[')
    expect(bounded.startsWith('line-5')).toBe(true)
    expect(bounded.endsWith(`line-${LAST_OUTPUT_MAX_LINES + 4}`)).toBe(true)
  })

  it('caps a single giant line and the live rendered fallback', () => {
    expect(boundLastOutput('x'.repeat(LAST_OUTPUT_MAX_CHARS + 50))).toHaveLength(LAST_OUTPUT_MAX_CHARS)
    expect(appendRenderedTail('', 'x'.repeat(LAST_OUTPUT_MAX_CHARS * 3)).length).toBeLessThanOrEqual(
      LAST_OUTPUT_MAX_CHARS * 2
    )
  })
})
