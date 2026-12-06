import { expect, it } from 'vitest'
import { claudePaneLabel } from './paneLabel'
it('labels exact legacy model overrides in either CLI spelling', () => {
  expect(claudePaneLabel('Work', ['--model=custom-model14'])).toBe('Work · custom-model14')
  expect(claudePaneLabel('Work', ['--model', 'custom-model14'])).toBe('Work · custom-model14')
})
