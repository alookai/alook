export type ShareImageSessionStage = "source" | "assets" | "fonts" | "freeze" | "rasterize"

export class ShareImageSessionError extends Error {
  constructor(
    readonly stage: ShareImageSessionStage,
    readonly timedOut = false,
    cause?: unknown,
  ) {
    super(`Share image ${timedOut ? "timed out" : "failed"} during ${stage}`)
    this.name = "ShareImageSessionError"
    this.cause = cause
  }
}

export class ShareImageSessionBudgetError extends Error {
  constructor(readonly limit: string) {
    super(`Share image assets exceed the ${limit} limit`)
    this.name = "ShareImageSessionBudgetError"
  }
}
