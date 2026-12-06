import type { SessionRecord } from '../types'
export function claudePaneLabel(account: string, args: string[]): string {
  const index = args.indexOf('--model')
  const raw = index >= 0 ? (args[index + 1] ?? '') : (args.find((a) => a.startsWith('--model='))?.slice(8) ?? '')
  const model = ['fable', 'opus', 'sonnet', 'haiku'].find((m) => raw.toLowerCase().includes(m))
  const name = model ? model[0].toUpperCase() + model.slice(1) : raw
  return name ? `${account} · ${name}` : account
}
/** All pane surfaces share the same account/model label, independent from a custom pane title. */
export function sessionPaneLabel(row: Pick<SessionRecord, 'paneLabel'>, fallback: string): string {
  return row.paneLabel || fallback
}

/** Automatic titles follow account changes; operator-written titles remain intact. */
export function switchedPaneTitle(
  row: Pick<SessionRecord, 'title' | 'paneLabel' | 'branch'>,
  presetName: string,
  nextLabel: string
): string {
  const automatic = [presetName, row.paneLabel].filter(Boolean)
  if (automatic.includes(row.title)) return nextLabel
  if (row.branch && automatic.some((label) => row.title === `${label} · ${row.branch}`))
    return `${nextLabel} · ${row.branch}`
  return row.title
}
