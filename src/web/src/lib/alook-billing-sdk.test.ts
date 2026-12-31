import { describe, expect, it, vi } from "vitest"
import { webBillingSdk } from "./alook-billing-sdk"

vi.mock("@/lib/api/client", () => ({ apiFetch: vi.fn(async () => ({ ok: true })) }))

describe("webBillingSdk", () => {
  it("delegates billing requests through apiFetch and preserves omitDefaultGetMethod", async () => {
    const { apiFetch } = await import("@/lib/api/client")
    vi.mocked(apiFetch).mockClear()

    await webBillingSdk.getSummary()
    await webBillingSdk.getSummary({ method: "POST" })
    await webBillingSdk.createSession("checkout", { priceId: "price_studio", founderAcknowledged: true })
    await webBillingSdk.createSession("portal")
    await webBillingSdk.cancelChange()

    expect(apiFetch).toHaveBeenNthCalledWith(1, "/api/community/billing", undefined)
    expect(apiFetch).toHaveBeenNthCalledWith(2, "/api/community/billing", { method: "GET" })
    expect(apiFetch).toHaveBeenNthCalledWith(3, "/api/community/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ priceId: "price_studio", founderAcknowledged: true }),
    })
    expect(apiFetch).toHaveBeenNthCalledWith(4, "/api/community/billing/portal", { method: "POST" })
    expect(apiFetch).toHaveBeenNthCalledWith(5, "/api/community/billing/cancel-change", { method: "POST" })
  })
})
