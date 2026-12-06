// Parent tests inspect input outside the terminal so terminal echo cannot pass a byte check.
import { appendFileSync, writeFileSync } from 'node:fs'
const [mode, inputLog] = process.argv.slice(2)
process.stdin.setRawMode(true)
process.stdin.on('data', (bytes) => {
  appendFileSync(inputLog, bytes)
  for (const byte of bytes) {
    if (byte === 63) process.stdout.write('SIZE ' + process.stdout.columns + 'x' + process.stdout.rows + '\r\n')
    if (byte === 33) process.stdout.write('LIVE OUTPUT\r\n')
    if (byte === 35) process.stdout.write('FINAL SCREEN\r\n', () => process.exit(7))
    if (byte === 94) process.stdout.write('\x1b[?1049h\x1b[?1;1003;2004hALT READY')
  }
})
if (mode === 'ignore-hup') process.on('SIGHUP', () => writeFileSync(inputLog, 'hangup'))
if (mode === 'save-on-hup') {
  process.on('SIGHUP', () => {
    setTimeout(() => {
      writeFileSync(inputLog + '.saved', 'saved')
      process.exit(0)
    }, 3000)
  })
}
if (mode === 'history') {
  for (let i = 0; i < 300; i++) process.stdout.write('history-' + i + '\r\n')
}
if (mode === 'bracketed') process.stdout.write('\x1b[?1;2004h')
if (mode !== 'quiet') process.stdout.write('READY\r\n')
if (mode === 'cursor-query') process.stdout.write('\x1b[2;3H\x1b[6n')

writeFileSync(inputLog + '.ready', String(process.pid))
