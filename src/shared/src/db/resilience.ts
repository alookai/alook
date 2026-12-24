import { DrizzleQueryError } from "drizzle-orm/errors"
import { createLogger, type Logger } from "../logger"

export type RetryOpts = {
  attempts?: number
  baseDelayMs?: number
  route?: string
}

type ReadOrStaleOpts = RetryOpts & { category?: string }

const DEFAULT_ATTEMPTS = 3
const DEFAULT_BASE_DELAY_MS = 100

const defaultLogger: Logger = createLogger({ service: "d1-resilience" })

const RETRYABLE_SIGNATURES = [
  // workerd / D1 transient runtime errors (matched lowercased).
  "internal error; reference",
  "sqlite_busy",
  "database is locked",
  "sqlite_interrupt",
  // CF RPC / fetch transient shapes. `fetch failed` covers Node's
  // fetch-rejection wrapper, `etimedout` / `econnreset` / `eai_again`
  // catch DNS + socket transients seen from daemon-plane routes.
  "network connection lost",
  "connection reset",
  "fetch failed",
  "etimedout",
  "econnreset",
  "econnrefused",
  "eai_again",
  // `timeout after` catches Node's / undici's phrase; leading space on the
  // others avoids matching column names like `timeout_at` inside a
  // SQLITE_CONSTRAINT message.
  "timeout after",
  " timed out",
  "network timeout",
  "socket hang up",
]

const OVERLOAD_SIGNATURES = [
  "d1 db is overloaded",
  "too many resources consumed",
] as const

const MAX_CAUSE_HOPS = 4

/**
 * Peel a DrizzleQueryError chain to its underlying cause. If Drizzle ever
 * wraps a transient RPC error WITHOUT preserving `.cause` (older versions
 * of the ORM did this, and some codepaths still do), the bare wrapper's
 * message is `Failed query: …` — no signature matches, so classification
 * would silently return "not retryable" and every retry across the fleet
 * stops working. Return `null` in that case so the caller can conservatively
 * treat a bare DrizzleQueryError as retryable.
 */
function peelDrizzle(err: unknown): { peeled: unknown; bareWrapper: boolean } {
  if (!(err instanceof DrizzleQueryError)) return { peeled: err, bareWrapper: false }
  let cur: unknown = err
  while (cur instanceof DrizzleQueryError) {
    if (!cur.cause) return { peeled: cur, bareWrapper: true }
    cur = cur.cause
  }
  return { peeled: cur, bareWrapper: false }
}

function collectPeeledErrorMessages(err: unknown): { messages: string[]; bareWrapper: boolean } {
  const { peeled, bareWrapper } = peelDrizzle(err)
  if (bareWrapper) return { messages: [], bareWrapper: true }
  const messages: string[] = []
  const seen = new Set<unknown>()
  let cur: unknown = peeled
  for (let hop = 0; hop <= MAX_CAUSE_HOPS && cur instanceof Error && !seen.has(cur); hop++) {
    seen.add(cur)
    if (!(cur instanceof DrizzleQueryError) && typeof cur.message === "string") {
      messages.push(cur.message.toLowerCase())
    }
    cur = cur.cause
  }
  return { messages, bareWrapper: false }
}

function hasOverloadSignature(messages: readonly string[]): boolean {
  return messages.some((msg) => OVERLOAD_SIGNATURES.some((sig) => msg.includes(sig)))
}

export function isRetryableD1Error(err: unknown): boolean {
  const { messages, bareWrapper } = collectPeeledErrorMessages(err)
  // A DrizzleQueryError with no `.cause` is a database error whose transient
  // shape we can't inspect — retry conservatively rather than fail-fast.
  if (bareWrapper) return true
  if (hasOverloadSignature(messages)) return false
  return messages.some((msg) => RETRYABLE_SIGNATURES.some((sig) => msg.includes(sig)))
}

export function isD1OverloadError(err: unknown): boolean {
  return hasOverloadSignature(collectPeeledErrorMessages(err).messages)
}

export function isTransientD1Error(err: unknown): boolean {
  return isRetryableD1Error(err) || isD1OverloadError(err)
}

export async function withD1Retry<T>(
  fn: () => Promise<T>,
  opts: RetryOpts = {},
): Promise<T> {
  const attempts = opts.attempts ?? DEFAULT_ATTEMPTS
  const baseDelayMs = opts.baseDelayMs ?? DEFAULT_BASE_DELAY_MS
  const route = opts.route
  let lastErr: unknown
  for (let i = 0; i <= attempts; i++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      if (!isRetryableD1Error(err)) throw err
      if (i === attempts) break
      const cap = baseDelayMs * 2 ** i
      const delay = Math.floor(Math.random() * cap)
      await new Promise((r) => setTimeout(r, delay))
    }
  }
  defaultLogger.warn("d1_retry_exhausted", {
    category: "d1_retry_exhausted",
    route,
    err: lastErr instanceof Error ? lastErr : new Error(String(lastErr)),
  })
  throw lastErr
}

export async function readOrStale<T extends Record<string, unknown>>(
  fn: () => Promise<T>,
  fallback: T,
  opts: ReadOrStaleOpts = {},
): Promise<{ value: T; stale: boolean }> {
  try {
    const value = await withD1Retry(fn, opts)
    return { value, stale: false }
  } catch (err) {
    // Only launder RETRYABLE-shaped failures into `stale`. Non-retryable
    // throws (SQLITE_CONSTRAINT, TypeError from a broken query, ZodError…)
    // are real bugs — surfacing them as `d1_fail_closed` hides them behind
    // an outage-shaped log category and lets the UI render a false-empty
    // state. Rethrow so the route returns 500 and the bug is visible.
    if (!isTransientD1Error(err)) throw err
    defaultLogger.warn("d1_fail_closed", {
      category: opts.category ?? "d1_fail_closed",
      route: opts.route,
      err: err instanceof Error ? err : new Error(String(err)),
    })
    return { value: fallback, stale: true }
  }
}
