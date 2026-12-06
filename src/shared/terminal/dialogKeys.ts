/** ONE named key, never text or a tmux command sequence. Shared by MCP validation and the control plane. */
export const DIALOG_KEYS = [
  'Enter',
  'Escape',
  'Up',
  'Down',
  'Left',
  'Right',
  'Tab',
  'Space',
  'y',
  'n',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9'
] as const
export type DialogKey = (typeof DIALOG_KEYS)[number]

export function isDialogKey(key: string): key is DialogKey {
  return (DIALOG_KEYS as readonly string[]).includes(key)
}
