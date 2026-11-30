import { z } from "zod"
import { truncateMessagePreview } from "./constants/community"

export const PRIVATE_EVENT_MESSAGE_TYPE = "private_event" as const
export const PRIVATE_EVENT_EMBED_KIND = "alook_private_event" as const
export const PRIVATE_EVENT_KINDS = [
  "calendar",
  "schedule",
  "webhook",
  "im",
  "system",
] as const

export type PrivateEventKind = (typeof PRIVATE_EVENT_KINDS)[number]

export const PrivateEventEmbedSchema = z.strictObject({
  kind: z.literal(PRIVATE_EVENT_EMBED_KIND),
  eventKind: z.enum(PRIVATE_EVENT_KINDS),
  source: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(240),
  provider: z.string().trim().min(1).max(64).optional(),
})

export type PrivateEventEmbed = z.infer<typeof PrivateEventEmbedSchema>

export function buildPrivateEventMessageContent(
  event: Pick<PrivateEventEmbed, "source" | "summary">,
): string {
  const source = event.source.trim()
  const summary = event.summary.trim()
  if (!source) return truncateMessagePreview(summary)
  if (!summary || source.toLowerCase() === summary.toLowerCase()) {
    return truncateMessagePreview(source)
  }
  return truncateMessagePreview(`${source} · ${summary}`)
}

export function extractPrivateEventFromEmbeds(
  embeds: unknown,
): { event: PrivateEventEmbed | null; otherEmbeds: unknown[] } {
  if (!Array.isArray(embeds) || embeds.length === 0) {
    return { event: null, otherEmbeds: [] }
  }
  let event: PrivateEventEmbed | null = null
  const otherEmbeds: unknown[] = []
  for (const entry of embeds) {
    if (
      event === null &&
      entry !== null &&
      typeof entry === "object" &&
      "kind" in entry &&
      (entry as { kind?: unknown }).kind === PRIVATE_EVENT_EMBED_KIND
    ) {
      const parsed = PrivateEventEmbedSchema.safeParse(entry)
      if (parsed.success) {
        event = parsed.data
        continue
      }
    }
    otherEmbeds.push(entry)
  }
  return { event, otherEmbeds }
}
