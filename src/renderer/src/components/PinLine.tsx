import React, { useEffect, useState } from 'react'
import { createPinSaveQueue, loadPin, pinToWrite, type PinSaveQueue } from '../pinSaveQueue'
import { api } from '../api'
import { normalizePin, PIN_MAX_LENGTH, pinSettingKey } from '@shared/pin'

// A workspace can be reopened while its previous pin is still broadcasting.
const pendingPins = new Map<string, PinSaveQueue>()

export function PinLine({ projectId }: { projectId: string }): React.JSX.Element {
  const [draft, setDraft] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const [state, setState] = useState<'idle' | 'saving' | 'error'>('idle')

  useEffect(() => {
    let current = true
    void loadPin(pendingPins.get(projectId)?.pending, () => api.getSetting(pinSettingKey(projectId)))
      .then((stored) => {
        if (!current) return
        setDraft(null)
        setSaved(normalizePin(stored))
      })
      .catch(() => {
        if (current) setState('error')
      })
    return () => {
      current = false
    }
  }, [projectId])

  const save = (): void => {
    const normalized = draft === null ? null : normalizePin(draft)
    setDraft(normalized === saved ? null : normalized)
    let queue = pendingPins.get(projectId)
    const next = pinToWrite(saved, normalized, Boolean(queue?.pending))
    if (next === null) return
    if (!queue) {
      queue = createPinSaveQueue(async (pin) => {
        await api.setSetting(pinSettingKey(projectId), pin)
      })
      pendingPins.set(projectId, queue)
    }
    setState('saving')
    void queue
      .save(next)
      .then(
        (pin) => {
          setSaved(pin)
          setDraft((current) => (current === pin ? null : current))
          setState('idle')
        },
        () => setState('error')
      )
      .finally(() => {
        if (!queue.pending && pendingPins.get(projectId) === queue) pendingPins.delete(projectId)
      })
  }

  return (
    <label className="pin-line" data-state={state} title="One line shared with every live agent in this workspace">
      <span>PIN</span>
      <input
        aria-label="Pinned fleet instruction"
        maxLength={PIN_MAX_LENGTH}
        placeholder="Set one line for the fleet…"
        value={draft ?? saved ?? ''}
        onChange={(event) => {
          setDraft(event.target.value)
          if (saved !== null && state === 'error') setState('idle')
        }}
        onBlur={save}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
          if (event.key === 'Escape') {
            setDraft(null)
            if (saved !== null && !pendingPins.get(projectId)?.pending) setState('idle')
          }
        }}
      />
    </label>
  )
}
