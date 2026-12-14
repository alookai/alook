export type BillingReturn = "checkout" | "cancel" | "portal" | null

export function readBillingReturn(value: string | null): BillingReturn {
  return value === "checkout" || value === "cancel" || value === "portal" ? value : null
}
