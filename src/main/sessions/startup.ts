import { boundLastOutput, LAST_OUTPUT_MAX_LINES } from './blackbox'

export interface StartupProbe {
  live: (name: string) => Promise<boolean>
  capture: (name: string, lines: number) => Promise<string>
  durationMs?: number
  pollMs?: number
  now?: () => number
  delay?: (ms: number) => Promise<void>
}

export class StartupExitError extends Error {
  constructor(readonly output: string) {
    super(
      'Process exited during startup' + (output.trim() ? `: ${output.trim().slice(-2000)}` : ' (no output captured)')
    )
  }
}

/** Observe a short launch window before advertising a durable worker to any caller. */
export async function verifyStartup(name: string, probe: StartupProbe): Promise<void> {
  const now = probe.now ?? Date.now
  const delay =
    probe.delay ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms)
        timer.unref?.()
      }))
  const deadline = now() + (probe.durationMs ?? 2500)
  const capture = (): Promise<string> => probe.capture(name, LAST_OUTPUT_MAX_LINES).catch(() => '')
  let output = ''
  for (;;) {
    const captured = await capture()
    if (captured.trim()) output = boundLastOutput(captured)
    if (!(await probe.live(name))) {
      // The pane may have printed its last line between the capture and the liveness check.
      const finalOutput = boundLastOutput(await capture())
      throw new StartupExitError(finalOutput.trim() ? finalOutput : output)
    }
    if (now() >= deadline) return
    await delay(Math.min(probe.pollMs ?? 100, deadline - now()))
  }
}
