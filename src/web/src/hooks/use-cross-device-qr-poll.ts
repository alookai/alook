const CROSS_DEVICE_QR_POLL_MS = 1500
export const CROSS_DEVICE_QR_TICK_MS = 1000

export const remainingSeconds = (expiresAt: number): number =>
  Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000))

export function startSerializedQrPoll(
  signal: AbortSignal,
  step: () => Promise<boolean>,
  intervalMs = CROSS_DEVICE_QR_POLL_MS,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlight = false
  let stopped = false

  const schedule = () => {
    if (stopped || signal.aborted) return
    timer = setTimeout(() => {
      if (stopped || signal.aborted || inFlight) return
      inFlight = true
      void step()
        .then((keepGoing) => {
          if (!keepGoing) stopped = true
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false
          if (!stopped && !signal.aborted) schedule()
        })
    }, intervalMs)
  }

  schedule()
  return () => {
    stopped = true
    if (timer !== null) clearTimeout(timer)
  }
}
