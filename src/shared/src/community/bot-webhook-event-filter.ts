import { z } from "zod"

export const BOT_WEBHOOK_MAX_EVENT_FILTERS = 32
export const BOT_WEBHOOK_EVENT_NAME_MAX_LENGTH = 64

const EventFilterEntrySchema = z
  .string()
  .trim()
  .min(1)
  .max(BOT_WEBHOOK_EVENT_NAME_MAX_LENGTH)
  .regex(
    /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i,
    "Event name must be dot-separated segments of letters, digits, _, and -",
  )

export const BotWebhookEventFilterSchema = z
  .array(EventFilterEntrySchema)
  .max(BOT_WEBHOOK_MAX_EVENT_FILTERS)
  .transform((items) => [...new Set(items.map((item) => item.toLowerCase()))])

/**
 * Returns true when `eventType` is allowed by `eventFilter`.
 *
 * - `null`, `undefined`, or an empty filter allows all events.
 * - Matching is case-insensitive and supports both exact fine-grained event names
 *   (e.g. `workflow_run.completed`, `invoice.payment_failed`) and dot-delimited
 *   parent prefixes (e.g. `workflow_run` matches `workflow_run.completed`,
 *   `invoice` matches `invoice.payment_failed`, while `workflow` does not match
 *   `workflow_run.completed`).
 */
export function matchesWebhookEventFilter(
  eventType: string | null | undefined,
  eventFilter: readonly string[] | null | undefined,
): boolean {
  if (!eventFilter || eventFilter.length === 0) return true
  const normalizedEvent = eventType?.trim().toLowerCase() ?? ""
  if (!normalizedEvent) return false
  return eventFilter.some((entry) => {
    const normalizedEntry = entry.trim().toLowerCase()
    if (!normalizedEntry) return false
    return (
      normalizedEvent === normalizedEntry ||
      normalizedEvent.startsWith(`${normalizedEntry}.`)
    )
  })
}
