/* eslint-disable @typescript-eslint/explicit-function-return-type -- plain JavaScript cannot carry TypeScript annotations */
// A terminal program the contract drives. One JSON argument configures it:
//   print     text written to the terminal (after the terminal reached waitSize, if given)
//   printBase64  raw bytes written after print
//   waitSize  { cols, rows } to wait for before printing
//   exitCode  exit right after printing, with this code
//   log       file that receives every input byte, appended raw (outside the terminal)
//   sizes     file that receives "COLSxROWS\n" at start and on every resize
//   pid       file that receives this process ID and its parent's ID at startup
//   ready     file written once the terminal has parsed everything printed so far
//   echoInput print "IN <json>" for every input chunk after ready
//   onInput   text printed once, on the first input chunk after ready, then exitCode (if given)
// "Parsed" is proved with a cursor position query: the terminal answers it only after it has
// processed every byte written before it, so no test needs a guessed sleep.
import { appendFileSync, writeFileSync } from 'node:fs'

const config = JSON.parse(process.argv[2] ?? '{}')
const out = process.stdout
const input = process.stdin
if (input.isTTY) input.setRawMode(true)

if (config.pid) writeFileSync(config.pid, `${process.pid} ${process.ppid}`)
const size = () => `${out.columns}x${out.rows}`
if (config.sizes) {
  appendFileSync(config.sizes, size() + '\n')
  out.on('resize', () => appendFileSync(config.sizes, size() + '\n'))
}

function sizeReached() {
  if (!config.waitSize) return Promise.resolve()
  const reached = () => out.columns === config.waitSize.cols && out.rows === config.waitSize.rows
  if (reached()) return Promise.resolve()
  return new Promise((resolve) => {
    const check = () => {
      if (!reached()) return
      out.off('resize', check)
      resolve()
    }
    out.on('resize', check)
  })
}

let phase = 'starting'
let reply = ''
let answered = false

input.on('data', (chunk) => {
  if (phase === 'syncing') {
    reply += chunk.toString('latin1')
    // eslint-disable-next-line no-control-regex -- the cursor position report starts with ESC
    const match = reply.match(/\x1b\[\d+;\d+R/)
    if (!match) return
    phase = 'ready'
    const rest = Buffer.from(reply.slice(match.index + match[0].length), 'latin1')
    if (config.ready) writeFileSync(config.ready, 'ready')
    if (rest.length > 0) received(rest)
    return
  }
  if (phase === 'ready') received(chunk)
})

function received(chunk) {
  if (config.log) appendFileSync(config.log, chunk)
  if (config.echoInput) out.write(`IN ${JSON.stringify(chunk.toString('utf8'))}\r\n`)
  if (config.onInput !== undefined && !answered) {
    answered = true
    out.write(config.onInput, () => {
      if (config.exitCode !== undefined) process.exit(config.exitCode)
    })
  }
}

await sizeReached()
if (config.print) out.write(config.print)
if (config.printBase64) out.write(Buffer.from(config.printBase64, 'base64'))
if (config.exitCode !== undefined && config.onInput === undefined) {
  out.write('', () => process.exit(config.exitCode))
} else {
  phase = 'syncing'
  out.write('\x1b[6n')
  setInterval(() => {}, 1 << 30)
}
