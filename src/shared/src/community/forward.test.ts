import { describe, expect, it } from "vitest"
import { ALOOK_PAGE_EMBED_KIND } from "./page"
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
    expect(
      formatForwardedMessagePreview({
        ...sampleCard,
        items: [
          {
            ...sampleCard.items[0]!,
            content: 'Agree with [[> #14560 "ship inline pills"]] today.',
          },
        ],
      }),
    ).toBe("Forwarded: Agree with “ship inline pills” today.")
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

  it("validates forwarded items carrying Alook Pages and formats previews and agent text", () => {
    const doc = {
      kind: ALOOK_PAGE_EMBED_KIND,
      id: "page_doc_1",
      type: "docs" as const,
      title: "Architecture Spec",
      excerpt: "Key decisions",
    }
    const slides = {
      kind: ALOOK_PAGE_EMBED_KIND,
      id: "page_slides_2",
      type: "slides" as const,
      title: "Q3 Deck",
    }

    const singlePageOnly = ForwardedMessageEmbedSchema.parse({
      kind: ALOOK_FORWARD_EMBED_KIND,
      sourceKind: "channel",
      sourceLabel: "#design",
      items: [
        {
          authorId: "user-claire",
          authorName: "Claire",
          content: "",
          createdAt: "2026-12-09T12:00:00.000Z",
          pages: [doc],
        },
      ],
    })
    expect(singlePageOnly.items[0]?.pages).toEqual([doc])
    expect(formatForwardedMessagePreview(singlePageOnly)).toBe("Forwarded: Architecture Spec")
    expect(formatForwardedMessageAgentText(singlePageOnly, "")).toContain("> Claire: [Doc: Architecture Spec]")

    const multiPageWithAttachment = ForwardedMessageEmbedSchema.parse({
      kind: ALOOK_FORWARD_EMBED_KIND,
      sourceKind: "dm",
      items: [
        {
          authorName: "Claire",
          content: "",
          createdAt: "2026-12-09T12:00:00.000Z",
          attachments: [
            { id: "att_1", filename: "notes.pdf", contentType: "application/pdf", size: 1024 },
          ],
          pages: [doc, slides],
        },
      ],
    })
    expect(formatForwardedMessagePreview(multiPageWithAttachment)).toBe("Forwarded: 1 attachment, 2 pages")
    const multiPageOnly = ForwardedMessageEmbedSchema.parse({
      kind: ALOOK_FORWARD_EMBED_KIND,
      sourceKind: "dm",
      items: [
        {
          authorName: "Claire",
          content: "",
          createdAt: "2026-12-09T12:00:00.000Z",
          pages: [doc, slides],
        },
      ],
    })
    expect(formatForwardedMessagePreview(multiPageOnly)).toBe("Forwarded: 2 pages")
    const attachmentOnly = ForwardedMessageEmbedSchema.parse({
      kind: ALOOK_FORWARD_EMBED_KIND,
      sourceKind: "dm",
      items: [
        {
          authorName: "Claire",
          content: "",
          createdAt: "2026-12-09T12:00:00.000Z",
          attachments: [
            { id: "att_1", filename: "notes.pdf", contentType: "application/pdf", size: 1024 },
            { id: "att_2", filename: "chart.png", contentType: "image/png", size: 2048 },
          ],
        },
      ],
    })
    expect(formatForwardedMessagePreview(attachmentOnly)).toBe("Forwarded: 2 attachments")
    const agentText = formatForwardedMessageAgentText(multiPageWithAttachment, "")
    expect(agentText).toContain("[1 attachment(s)]")
    expect(agentText).toContain("[Doc: Architecture Spec]")
    expect(agentText).toContain("[Slides: Q3 Deck]")

    const dashForward = ForwardedMessageEmbedSchema.parse({
      kind: ALOOK_FORWARD_EMBED_KIND,
      sourceKind: "dm",
      items: [
        {
          authorName: "Claire",
          content: "",
          createdAt: "2026-12-09T12:00:00.000Z",
          pages: [
            { kind: "alook_page", id: "pg_dash", type: "dashboard", title: "Q4 Pulse" },
            { kind: "alook_page", id: "pg_plain", type: "page", title: "Board" },
          ],
        },
      ],
    })
    const dashText = formatForwardedMessageAgentText(dashForward, "")
    expect(dashText).toContain("[Dashboard: Q4 Pulse]")
    expect(dashText).toContain("[Page: Board]")
  })
})
