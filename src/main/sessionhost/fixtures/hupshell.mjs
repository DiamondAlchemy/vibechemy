import { spawn } from 'node:child_process'
// A job-control shell forwards terminal hangup to its separate background process group.
const job = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { detached: true, stdio: 'ignore' })
process.on('SIGHUP', () => {
  try {
    process.kill(job.pid, 'SIGHUP')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
  process.exit(129)
})
process.stdout.write('JOB ' + job.pid + '\r\n')
setInterval(() => {}, 1e6)
