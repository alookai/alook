import { Hono } from "hono"
import { billingClient, billingFailure, billingResponse } from "../services/billing/client"
import { handleBillingWebhook } from "../services/billing/webhook"
import { getPrimaryDb } from "../services/db"
import type { AppEnv } from "../types"

export const stripeWebhookRoutes = new Hono<AppEnv>()
  .post("/webhook", async (c) => {
    try {
      const rawBody = await c.req.text()
      await handleBillingWebhook(
        getPrimaryDb(c.env.DB),
        billingClient(c.env),
        c.env,
        rawBody,
        c.req.header("stripe-signature") ?? null,
      )
      return billingResponse({ received: true })
    } catch (error) {
      return billingFailure(error, "webhook")
    }
  })
