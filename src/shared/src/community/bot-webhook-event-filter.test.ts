import { describe, expect, it } from "vitest"
import {
  BotWebhookEventFilterSchema,
  matchesWebhookEventFilter,
} from "./bot-webhook-event-filter"

describe("bot-webhook-event-filter", () => {
  it("matches webhook event filters by exact event.action or dot-delimited parent prefix", () => {
    // Null / undefined / empty filter allows every event
    expect(matchesWebhookEventFilter("workflow_run.completed", null)).toBe(true)
    expect(matchesWebhookEventFilter("workflow_run.completed", undefined)).toBe(true)
    expect(matchesWebhookEventFilter("workflow_run.completed", [])).toBe(true)

    // Exact fine-grained event.action match (case-insensitive)
    expect(matchesWebhookEventFilter("workflow_run.completed", ["workflow_run.completed"])).toBe(true)
    expect(matchesWebhookEventFilter("Workflow_Run.Completed", ["workflow_run.completed"])).toBe(true)
    expect(matchesWebhookEventFilter("invoice.payment_failed", ["invoice.payment_failed"])).toBe(true)
    expect(
      matchesWebhookEventFilter("customer.subscription.deleted", ["customer.subscription.deleted"]),
    ).toBe(true)

    // Reject sibling actions and bare parent when filtered to a specific sub-event
    expect(matchesWebhookEventFilter("workflow_run.in_progress", ["workflow_run.completed"])).toBe(false)
    expect(matchesWebhookEventFilter("workflow_run.requested", ["workflow_run.completed"])).toBe(false)
    expect(matchesWebhookEventFilter("workflow_run", ["workflow_run.completed"])).toBe(false)
    expect(matchesWebhookEventFilter("invoice.paid", ["invoice.payment_failed"])).toBe(false)

    // Parent prefix compatibility on dot boundaries across providers
    expect(matchesWebhookEventFilter("workflow_run.completed", ["workflow_run"])).toBe(true)
    expect(matchesWebhookEventFilter("workflow_run.in_progress", ["workflow_run"])).toBe(true)
    expect(matchesWebhookEventFilter("workflow_run", ["workflow_run"])).toBe(true)
    expect(matchesWebhookEventFilter("invoice.payment_failed", ["invoice"])).toBe(true)
    expect(matchesWebhookEventFilter("customer.subscription.deleted", ["customer"])).toBe(true)
    expect(matchesWebhookEventFilter("customer.subscription.deleted", ["customer.subscription"])).toBe(true)

    // Never match partial non-segment prefixes
    expect(matchesWebhookEventFilter("workflow_run.completed", ["workflow"])).toBe(false)
    expect(matchesWebhookEventFilter("invoice.payment_failed", ["invoic"])).toBe(false)

    // Missing/blank eventType does not match a non-empty filter
    expect(matchesWebhookEventFilter("", ["workflow_run"])).toBe(false)
    expect(matchesWebhookEventFilter(null, ["workflow_run"])).toBe(false)
  })

  it("normalizes dotted eventFilter entries and rejects malformed dot segments", () => {
    expect(
      BotWebhookEventFilterSchema.parse([
        "Workflow_Run.Completed",
        "invoice.payment_failed",
        "workflow_run.completed",
      ]),
    ).toEqual(["workflow_run.completed", "invoice.payment_failed"])

    for (const invalid of [".", "..", ".completed", "workflow_run.", "workflow_run..completed", "bad event"]) {
      expect(BotWebhookEventFilterSchema.safeParse([invalid]).success).toBe(false)
    }
  })
})
