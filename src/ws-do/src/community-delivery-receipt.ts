type DeliveryOutcome =
  | "enqueued"
  | "alreadyEnqueued"
  | "preflightFailed"
  | "notAttempted"
  | "partial"
  | "failed"

type DeliverySocketResult = {
  socketIndex: number
  outcome: DeliveryOutcome
  frameCount: number
  persistedNextFrameIndex: number
  ambiguousClosed: boolean
}

export function createCommunityDeliveryReceipt(input: {
  status: "complete" | "incomplete"
  operationId: string
  operationDigest: string
  eventCount: number
  matched?: number
  enqueued?: number
  failed?: number
  results?: DeliverySocketResult[]
}) {
  if (input.results) {
    const count = (outcome: DeliveryOutcome) =>
      input.results!.filter((r) => r.outcome === outcome).length
    const enqueued = count("enqueued")
    const partial = count("partial")
    const failed = count("failed")
    return {
      status: input.status,
      validated: true as const,
      operationId: input.operationId,
      operationDigest: input.operationDigest,
      eventCount: input.eventCount,
      matched: input.results.length,
      attempted: enqueued + partial + failed,
      enqueued,
      alreadyEnqueued: count("alreadyEnqueued"),
      preflightFailed: count("preflightFailed"),
      notAttempted: count("notAttempted"),
      partial,
      failed,
      ambiguousClosed: input.results.filter((r) => r.ambiguousClosed).length,
      results: input.results,
    }
  }
  const enqueued = input.enqueued ?? 0
  const failed = input.failed ?? 0
  const matched = Math.max(input.matched ?? 0, enqueued + failed)
  const results: DeliverySocketResult[] = Array.from({ length: matched }, (_, socketIndex) => {
    const ok = socketIndex < enqueued
    return {
      socketIndex,
      outcome: ok ? "enqueued" : "failed",
      frameCount: 1,
      persistedNextFrameIndex: ok ? 1 : 0,
      ambiguousClosed: false,
    }
  })
  return {
    status: input.status,
    validated: true as const,
    operationId: input.operationId,
    operationDigest: input.operationDigest,
    eventCount: input.eventCount,
    matched,
    attempted: enqueued + failed,
    enqueued,
    alreadyEnqueued: 0,
    preflightFailed: 0,
    notAttempted: 0,
    partial: 0,
    failed,
    ambiguousClosed: 0,
    results,
  }
}
