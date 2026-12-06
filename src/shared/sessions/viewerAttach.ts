/**
 * Prepare the tmux window and attach the viewer in one client process. resize-window sets a
 * window-local manual size that overrides the global smallest-client policy. Clearing the local
 * option returns control to the attached clients so a narrow viewer can see the right edge.
 * Clearing an unset option succeeds. A missing session still fails the attach.
 *
 * A packaged app may lack a UTF-8 locale. Callers pass VIEWER_UTF8_FLAG so tmux renders non-ASCII
 * glyphs instead of underscores. VIEWER_CMD_SEPARATOR runs the unset and attach in sequence without
 * a second process.
 */
export const VIEWER_UTF8_FLAG = '-u'
export const VIEWER_CMD_SEPARATOR = ';'

/** The tmux arguments after the global flags (`-u`, `-L <socket>`) for a viewer attach. */
export function viewerAttachArgs(target: string): string[] {
  return ['set-option', '-w', '-u', '-t', target, 'window-size', VIEWER_CMD_SEPARATOR, 'attach-session', '-t', target]
}
