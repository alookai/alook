import { describe, expect, it } from "vitest"
import type { RenderMsg } from "@/lib/community/models/message"
import { formatSelectedMessagesForCopy } from "./format-selected-messages"

const msg = (over: Partial<RenderMsg> = {}): RenderMsg => ({
  id: "m1",
  content: "hello",
  grouped: false,
  ...over,
}) as RenderMsg

describe("formatSelectedMessagesForCopy", () => {
  it("returns empty string for empty selection", () => {
    expect(formatSelectedMessagesForCopy([])).toBe("")
  })

  it("copies single text message content cleanly without redundant author prefix", () => {
    expect(formatSelectedMessagesForCopy([
      msg({ authorId: "u1", authorName: "Gus", content: "  Ship it today  " }),
    ])).toBe("Ship it today")
  })

  it("includes attachment summaries for image-only or mixed messages", () => {
    expect(formatSelectedMessagesForCopy([
      msg({
        content: "",
        attachments: [{ kind: "image", name: "preview.png", url: "/preview.png", width: 800, height: 600 }],
      }),
    ])).toBe("[Image: preview.png]")

    expect(formatSelectedMessagesForCopy([
      msg({
        content: "Here is the screenshot",
        attachments: [{ kind: "file", name: "spec.md", url: "/spec.md", size: "4 KB" }],
      }),
    ])).toBe("Here is the screenshot\n[File: spec.md]")

    expect(formatSelectedMessagesForCopy([
      msg({
        content: "",
        pages: [{ kind: "alook_page", id: "pg_1", type: "docs", title: "Launch Spec" }],
      }),
    ])).toBe("[Doc: Launch Spec]")

    expect(formatSelectedMessagesForCopy([
      msg({
        content: "Deck ready",
        pages: [{ kind: "alook_page", id: "pg_2", type: "slides", title: "Q3 Slides" }],
      }),
    ])).toBe("Deck ready\n[Slides: Q3 Slides]")
  })

  it("formats multiple messages chronologically with resolved author names and timestamps", () => {
    const result = formatSelectedMessagesForCopy(
      [
        msg({ id: "m1", authorId: "u1", content: "Ready to review?", createdAt: "2026-12-09T09:00:00Z" }),
        msg({ id: "m2", authorId: "u2", authorName: "Fallback", content: "Looks good!", createdAt: "2026-12-09T09:02:00Z" }),
        msg({ id: "m3", authorName: "Tracy", content: "Merging now." }),
      ],
      {
        resolveAuthorName: (id) => (id === "u1" ? "Gus" : id === "u2" ? "Alli" : ""),
        formatTime: (iso) => (iso ? iso.slice(11, 16) : ""),
      },
    )

    expect(result).toBe([
      "Gus (09:00):\nReady to review?",
      "Alli (09:02):\nLooks good!",
      "Tracy:\nMerging now.",
    ].join("\n\n"))
  })

  it("prefers formatWorkTurnCopyText over raw content for workTurn messages", () => {
    const copied = formatSelectedMessagesForCopy([
      msg({
        content: "Checking files...\nFinal shipped summary.",
        workTurn: {
          kind: "work_turn",
          turnId: "turn-1",
          runtime: "claude",
          status: "completed",
          blocks: [
            { kind: "tool_call", callId: "c1", name: "Read", category: "read", target: "src/a.ts", status: "completed" },
            { kind: "text", text: "Checking files..." },
            { kind: "tool_call", callId: "c2", name: "Edit", category: "edit", target: "src/a.ts", status: "completed" },
            { kind: "text", text: "Final shipped summary." },
          ],
        },
      }),
    ])
    expect(copied).toBe("Final shipped summary.")
  })
})
