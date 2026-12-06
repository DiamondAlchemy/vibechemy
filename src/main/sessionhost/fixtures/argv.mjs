import { writeFileSync } from 'node:fs'
writeFileSync(process.env.MC_ARGV_FILE, JSON.stringify(process.argv.slice(2)))
