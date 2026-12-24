import { DrizzleQueryError } from "drizzle-orm/errors"

export type ErrorSignature =
  | "internal_error"
  | "sqlite_busy"
  | "d1_overloaded"
  | "sqlite_constraint"
  | "unknown"

const SIGNATURE_MESSAGES: Record<ErrorSignature, string> = {
  internal_error: "internal error; reference = 0123abcd",
  sqlite_busy: 'D1_ERROR: near "SELECT": SQLITE_BUSY: database is locked',
  d1_overloaded: "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.",
  sqlite_constraint: "D1_ERROR: SQLITE_CONSTRAINT_UNIQUE: UNIQUE constraint failed",
  unknown: "something went wrong",
}

export function makeD1Error(
  signature: ErrorSignature = "internal_error",
  opts?: { query?: string; params?: unknown[]; causeMessage?: string },
): DrizzleQueryError {
  return new DrizzleQueryError(
    opts?.query ?? "SELECT 1",
    opts?.params ?? [],
    new Error(opts?.causeMessage ?? SIGNATURE_MESSAGES[signature]),
  )
}

/**
 * Test-fixture: returns an async fn that throws a DrizzleQueryError-shaped
 * error for the first `n` invocations, then resolves with `value`.
 *
 * Inject at the query-function level so the real retry wrapper runs.
 * A passthrough withD1Retry mock cannot verify retries.
 */
export function mockD1FailingUntil<T>(
  n: number,
  value: T,
  opts?: { errorSignature?: ErrorSignature },
): () => Promise<T> {
  const signature = opts?.errorSignature ?? "internal_error"
  let calls = 0
  return async () => {
    if (calls < n) {
      calls++
      throw makeD1Error(signature)
    }
    return value
  }
}
