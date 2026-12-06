import { readFileSync } from 'node:fs'
process.stdout.write(readFileSync(process.argv[2]))
setInterval(() => {}, 1e6)
