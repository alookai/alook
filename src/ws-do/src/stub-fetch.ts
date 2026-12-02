export const FANOUT_STUB_FETCH_TIMEOUT_MS = 5_000

export class StubFetchTimeoutError extends Error {
  readonly timeoutMs: number

  constructor(timeoutMs: number) {
    super(`Durable Object fetch timed out after ${timeoutMs}ms`)
    this.name = "StubFetchTimeoutError"
    this.timeoutMs = timeoutMs
  }
}

export async function fetchStubWithTimeout(
  stub: DurableObjectStub,
  createRequest: (signal: AbortSignal) => Request,
  timeoutMs = FANOUT_STUB_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  let timedOut = false

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      const err = new StubFetchTimeoutError(timeoutMs)
      reject(err)
      controller.abort(err)
    }, timeoutMs)
  })

  let fetchPromise: Promise<Response>
  try {
    fetchPromise = stub.fetch(createRequest(controller.signal))
  } catch (err) {
    if (timer !== undefined) clearTimeout(timer)
    throw err
  }

  void fetchPromise.then(
    (response) => {
      if (timedOut) {
        void response?.body?.cancel()?.catch(() => {})
      }
    },
    () => {},
  )

  try {
    return await Promise.race([fetchPromise, timeoutPromise])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
