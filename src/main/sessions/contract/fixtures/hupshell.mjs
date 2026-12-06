// Behaves like a job-control shell: a background job in its own process group, which the shell
// hangs up when its own terminal hangs up (zsh and bash -i both do this). argv[2] receives
// "<shell pid> <job pid>" once both are running.
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const job = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { detached: true, stdio: 'ignore' })
process.on('SIGHUP', () => {
  try {
    process.kill(job.pid, 'SIGHUP')
  } catch {
    // already gone
  }
  process.exit(129)
})
writeFileSync(process.argv[2], `${process.pid} ${job.pid}`)
process.stdout.write(`JOB ${job.pid}\r\n`)
setInterval(() => {}, 1 << 30)
