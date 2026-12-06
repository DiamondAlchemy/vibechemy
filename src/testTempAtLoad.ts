import { tmpdir } from 'node:os'

/**
 * This fork's temp folder as it was when this module loaded. src/testSetup.ts imports it first, so this is
 * read before any other module of the run, and before the setup file's body could change anything.
 */
export const tempAtLoad = {
  tmpdir: tmpdir(),
  TMPDIR: process.env.TMPDIR,
  TMP: process.env.TMP,
  TEMP: process.env.TEMP
}
