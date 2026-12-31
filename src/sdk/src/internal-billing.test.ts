import { describe, expect, it } from "vitest"
import { createBillingDomain } from "./internal-billing"
import { createRecordedClient, expectRoutes } from "./domain-test-helpers"

describe("@alook/sdk internal billing entrypoint", () => {
  it("routes billing summary, checkout/portal sessions, and scheduled cancellation through transport", async () => {
    const { client, calls } = createRecordedClient()
    const billing = createBillingDomain(client.transport)
    await expectRoutes([
      [billing.getSummary(), "GET /billing"],
      [
        billing.createSession("checkout", {
          priceId: "price_studio",
          founderAcknowledged: true,
        }),
        "POST /billing/checkout",
      ],
      [billing.createSession("portal", { priceId: "price_house" }), "POST /billing/portal"],
      [billing.createSession("portal"), "POST /billing/portal"],
      [billing.cancelChange(), "POST /billing/cancel-change"],
    ], calls)
    const checkoutCall = calls.find((c) => c.sig === "POST /billing/checkout")
    expect(JSON.parse(String(checkoutCall?.init?.body))).toEqual({
      priceId: "price_studio",
      founderAcknowledged: true,
    })
  })
})
