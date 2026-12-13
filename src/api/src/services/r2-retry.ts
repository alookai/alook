import { createLogger } from "@alook/shared/logger"

const log = createLogger({ service: "api-r2-retry" })

export const API_R2_TRANSIENT_MAX_RETRIES = 2
export const API_R2_TRANSIENT_BASE_DELAY_MS = 50

const R2_INTERNAL_ERROR_PATTERN = /(?:\(\s*10001\s*\)|\bcode\s*[:=]\s*10001\b)/i
const R2_NETWORK_LOSS_PATTERN = /\bnetwork connection lost\b/i

export interface ApiR2RetryOptions {
  op?: string
  maxRetries?: number
  baseDelayMs?: number
  retryNetworkLoss?: boolean
  signal?: AbortSignal
  sleep?: (ms: number) => Promise<void>
}

export function isRetryableR2Error(
  error: unknown,
  options: { retryNetworkLoss?: boolean } = {},
): boolean {
  const seen = new Set<unknown>()
  let cur: unknown = error
  for (let depth = 0; depth < 4 && cur !== undefined && cur !== null; depth += 1) {
    if (typeof cur === "object") {
      if (seen.has(cur)) break
      seen.add(cur)
      if ("code" in cur && (cur as { code?: unknown }).code === 10001) return true
    }
    const message = cur instanceof Error ? cur.message : typeof cur === "string" ? cur : null
    if (message && R2_INTERNAL_ERROR_PATTERN.test(message)) return true
    if (options.retryNetworkLoss && message && R2_NETWORK_LOSS_PATTERN.test(message)) return true
    cur = typeof cur === "object" && "cause" in cur ? (cur as { cause?: unknown }).cause : undefined
  }
  return false
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })
}

export async function withR2Retry<T>(
  fn: () => Promise<T>,
  opts: ApiR2RetryOptions = {},
): Promise<T> {
  const maxRetries = opts.maxRetries ?? API_R2_TRANSIENT_MAX_RETRIES
  const baseDelayMs = opts.baseDelayMs ?? API_R2_TRANSIENT_BASE_DELAY_MS
  const retryNetworkLoss = opts.retryNetworkLoss === true
  const signal = opts.signal
  const sleep = opts.sleep ?? ((ms: number) => defaultSleep(ms, signal))
  const op = opts.op ?? "r2"

  let lastError: unknown
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError")
    }
    try {
      return await fn()
    } catch (error) {
      lastError = error
      if (signal?.aborted || !isRetryableR2Error(error, { retryNetworkLoss })) throw error
      if (attempt === maxRetries) break
      const delayMs = baseDelayMs * 2 ** attempt
      log.warn("r2_transient_retry", {
        op,
        attempt: attempt + 1,
        maxRetries,
        delayMs,
        error: error instanceof Error ? error.message : String(error),
      })
      await sleep(delayMs)
      if (signal?.aborted) throw lastError
    }
  }

  log.warn("r2_transient_retry_exhausted", {
    op,
    attempts: maxRetries + 1,
    error: lastError instanceof Error ? lastError.message : String(lastError),
  })
  throw lastError
}
