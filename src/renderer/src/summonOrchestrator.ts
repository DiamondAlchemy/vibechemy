import type { SessionRecord } from '@shared/types'

export async function summonOrchestrator(
  spawn: () => Promise<SessionRecord>,
  activate: (session: SessionRecord) => void,
  refresh: () => Promise<void>,
  showSpawnError: (message: string) => void
): Promise<void> {
  let session: SessionRecord
  try {
    session = await spawn()
  } catch (error) {
    showSpawnError((error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/, ''))
    return
  }
  activate(session)
  try {
    await refresh()
  } catch (error) {
    console.warn('Could not refresh the session list after starting an orchestrator.', error)
  }
}
