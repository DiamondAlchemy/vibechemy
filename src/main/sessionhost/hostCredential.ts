import { readPrivateRecord, withReadBackoff } from './hostRecord'

export const HOST_TOKEN_BYTES = 32
const MAX_TOKEN_BYTES = 1024

type TokenReadResult =
  | { status: 'ok'; token: string }
  | { status: 'untrusted' }
  | { status: 'missing' }
  | { status: 'transient'; error: string }

export async function readValidatedToken(
  tokenFile: string,
  sleep: (ms: number) => Promise<void>
): Promise<TokenReadResult> {
  try {
    const token = (await withReadBackoff(() => readPrivateRecord(tokenFile, MAX_TOKEN_BYTES), sleep))?.trim()
    return token ? { status: 'ok', token } : { status: 'untrusted' }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { status: 'missing' }
    return { status: 'transient', error: error instanceof Error ? error.message : String(error) }
  }
}
