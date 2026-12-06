import { boundLastOutput } from './blackbox'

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
  let output = ''
  for (;;) {
    const captured = await probe.capture(name, 200).catch(() => '')
    if (captured.trim()) output = boundLastOutput(captured)
    if (!(await probe.live(name))) throw new StartupExitError(output)
    if (now() >= deadline) return
    await delay(Math.min(probe.pollMs ?? 100, deadline - now()))
  }
}
