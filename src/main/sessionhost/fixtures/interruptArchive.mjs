// Loaded only into the test launcher, so an interrupted rename cannot run its rollback handler.
import fs from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
const phase = process.env.MC_DRIVER_INTERRUPT
let held = false
const rename = fs.renameSync
fs.renameSync = function (from, to) {
  const archived = dirname(to) === process.env.MC_DRIVER_ARCHIVE
  if (archived && phase === 'before-record' && extname(to) === '.json') process.exit(73)
  if (phase === 'before-decision' && basename(to) === 'restore-pending.json') process.exit(73)
  rename(from, to)
  if (phase === 'hold-list-flush' && basename(to) === 'set-aside.json') held = true
  if (phase === 'after-decision' && basename(to) === 'restore-pending.json') process.exit(73)
  if (phase === 'after-target-key' && basename(to) === 'token-' + process.env.MC_DRIVER_RESTORE_ID) process.exit(73)
  if (phase === 'after-list' && basename(to) === 'set-aside.json') process.exit(73)
  if (phase === 'after-publish' && basename(to) === 'session-host.json') process.exit(73)
  if (
    archived &&
    ((phase === 'after-record' && extname(to) === '.json') || (phase === 'after-key' && extname(to) === '.key'))
  )
    process.exit(73)
}

// Trace directory barriers in a fresh process or hold just the last host-folder
// flush after the in-place list rename or the removal of a restore marker.
if (['trace-barrier', 'hold-list-flush', 'hold-marker-flush'].includes(phase)) {
  const data = fs.realpathSync.native(process.argv[2])
  const directories = [join(data, 'session-host'), data]
  const paths = new Map()
  const { openSync, closeSync, fsyncSync, unlinkSync } = fs
  fs.openSync = function (path, ...args) {
    const fd = openSync(path, ...args)
    if (directories.includes(path)) paths.set(fd, path)
    return fd
  }
  fs.closeSync = function (fd) {
    paths.delete(fd)
    closeSync(fd)
  }
  fs.unlinkSync = function (path) {
    unlinkSync(path)
    if (
      phase === 'hold-marker-flush' &&
      ['restore-pending.json', 'restore-operator-abandoning.json'].includes(basename(path))
    )
      held = true
  }
  fs.fsyncSync = function (fd) {
    const directory = paths.get(fd)
    if (held && directory === directories[0])
      throw Object.assign(new Error('held final directory flush'), { code: 'EBUSY' })
    fsyncSync(fd)
    if (phase === 'trace-barrier' && directory) console.log('flushed ' + directory)
  }
}
