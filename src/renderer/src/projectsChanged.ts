import { api } from './api'

/**
 * Call back whenever the registered projects change: main sends { kind: 'projects' } after the New
 * project button, a delete or reorder, and register_project over the control plane. Built on the shared
 * mcEvent subscription, so any number of views cost one native listener (raw listeners trip the limit).
 */
export function onProjectsChanged(cb: () => void): () => void {
  return api.onMcEvent((e) => {
    if (e.kind === 'projects') cb()
  })
}
