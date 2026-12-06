import { sharedSubscription } from './sharedSubscription'

export const api = {
  ...window.api,
  onData: sharedSubscription(window.api.onData),
  onExit: sharedSubscription(window.api.onExit),
  onViewerFailed: sharedSubscription(window.api.onViewerFailed),
  onMcEvent: sharedSubscription(window.api.onMcEvent)
}
