import { describe, expect, it } from "vitest"
import {
  ALOOK_FORWARD_EMBED_KIND,
  ForwardMessagesRequestSchema,
  ForwardedMessageEmbedSchema,
  extractForwardedMessageFromEmbeds,
  formatForwardedMessageAgentText,
  formatForwardedMessagePreview,
} from "./forward"

describe("forwarded message embed contract", () => {
  const sampleCard = {
    kind: ALOOK_FORWARD_EMBED_KIND,
    sourceKind: "channel" as const,
    sourceLabel: "#general",
    sourceRef: "/acme#1234/general#42",
    items: [
      {
        authorId: "user-alice",
        authorName: "Alice",
        content: "Ship it after CI turns green.",
        createdAt: "2026-12-09T12:00:00.000Z",
      },
    ],
  }

  it("validates single and multi-message forward embeds without a top-level title", () => {
    const parsed = ForwardedMessageEmbedSchema.parse(sampleCard)
    expect(parsed).toEqual(sampleCard)
    expect("title" in parsed).toBe(false)
  })

  it("extracts the forwarded card while preserving unrelated embeds", () => {
    const generic = { title: "Release Notes", description: "Summary" }
    const extracted = extractForwardedMessageFromEmbeds([generic, sampleCard])
    expect(extracted.card).toEqual(sampleCard)
    expect(extracted.otherEmbeds).toEqual([generic])
  })

  it("formats concise previews and agent inbox summaries", () => {
    expect(formatForwardedMessagePreview(sampleCard)).toBe("Forwarded: Ship it after CI turns green.")
    expect(formatForwardedMessageAgentText(sampleCard, "FYI")).toContain("FYI\n\n[Forwarded from #general]")
    expect(formatForwardedMessageAgentText(sampleCard, "")).toContain("> Alice: Ship it after CI turns green.")

    const bundle = {
      kind: ALOOK_FORWARD_EMBED_KIND,
      sourceKind: "dm" as const,
      items: [
        ...sampleCard.items,
        {
          authorName: "Bob",
          content: "Confirmed.",
          createdAt: "2026-12-09T12:01:00.000Z",
        },
      ],
    }
    expect(formatForwardedMessagePreview(bundle)).toBe("Forwarded 2 messages")
    expect(formatForwardedMessageAgentText(bundle, "")).toContain("[Forwarded from DM]")
  })

  it("validates ForwardMessagesRequestSchema bounds", () => {
    expect(ForwardMessagesRequestSchema.safeParse({
      sourceChannelId: "ch_1",
      targetChannelId: "ch_2",
      messageIds: ["m_1"],
      comment: "FYI",
    }).success).toBe(true)

    expect(ForwardMessagesRequestSchema.safeParse({
      sourceChannelId: "ch_1",
      targetChannelId: "ch_2",
      messageIds: [],
    }).success).toBe(false)
  })
})
