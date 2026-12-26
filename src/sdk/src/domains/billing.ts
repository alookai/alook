import type { BillingRedirectResponse, BillingSummary } from "@alook/shared"
import type { AlookRequestOptions as Opts, AlookTransport } from "../transport"

const BASE = "/api/community/billing"

export type BillingSessionInput = {
  priceId: string
  founderAcknowledged?: boolean
}

export function createBillingDomain(t: AlookTransport) {
  return {
    getSummary: <T = BillingSummary>(opts?: Opts) => t.get<T>(BASE, opts),
    createSession: <T = BillingRedirectResponse>(
      kind: "checkout" | "portal",
      input?: BillingSessionInput,
      opts?: Opts,
    ) => t.post<T>(`${BASE}/${kind}`, input, opts),
    cancelChange: <T = BillingSummary>(opts?: Opts) => t.post<T>(`${BASE}/cancel-change`, undefined, opts),
  }
}

export type AlookBillingDomain = ReturnType<typeof createBillingDomain>
