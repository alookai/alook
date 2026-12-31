import { describe, expect, it } from "vitest"
import type { RenderMsg } from "@/lib/community/models/message"
import type { FlatItem } from "./message-list-items"
import {
  computeWarmTailRowLimit,
  isFlatItemLayoutEquivalent,
  resolveItemHeightFingerprint,
  summarizeMessageAttachments,
} from "./message-list-height-key"

describe("summarizeMessageAttachments", () => {
  it("counts inline [alook-ui] attachments separately from htmlPreviewCount and raw files", () => {
    const message = {
      id: "m-genui-1",
      content: "Pick an option:\n\n[alook-ui](att-ui-1)",
      grouped: false,
      attachments: [
        {
          id: "att-ui-1",
          kind: "file",
          name: "picker.jsx",
          contentType: "text/jsx",
          sizeBytes: 320,
          url: "/api/community/channels/c1/attachments/att-ui-1",
        },
        {
          id: "att-doc-2",
          kind: "file",
          name: "notes.txt",
          contentType: "text/plain",
          sizeBytes: 120,
          url: "/api/community/channels/c1/attachments/att-doc-2",
        },
      ],
    } as RenderMsg

    expect(summarizeMessageAttachments(message)).toEqual({
      imageCount: 0,
      firstImageWidth: undefined,
      firstImageHeight: undefined,
      fileCount: 1,
      htmlPreviewCount: 0,
      genUiPreviewCount: 1,
    })
  })
})

describe("isFlatItemLayoutEquivalent & computeWarmTailRowLimit", () => {
  it("compares layout-relevant fields across all FlatItem kinds", () => {
    const msg = { id: "m1", type: "chat", content: "hello", grouped: false } as RenderMsg
    const msgItem: FlatItem = { kind: "message", key: "msg:m1", m: msg, paddingTop: 4, paddingBottom: 4 }
    expect(isFlatItemLayoutEquivalent(msgItem, msgItem)).toBe(true)
    expect(isFlatItemLayoutEquivalent(msgItem, { ...msgItem })).toBe(true)
    expect(isFlatItemLayoutEquivalent(msgItem, { ...msgItem, hasBotTask: true })).toBe(false)
    expect(isFlatItemLayoutEquivalent(msgItem, { kind: "trailing", key: "trailing" })).toBe(false)

    const leading: FlatItem = { kind: "leading", key: "leading", hidden: false }
    expect(isFlatItemLayoutEquivalent(leading, { kind: "leading", key: "leading", leadingState: "hero" })).toBe(true)
    expect(isFlatItemLayoutEquivalent(leading, { kind: "leading", key: "leading", hidden: true })).toBe(false)

    const trailing: FlatItem = { kind: "trailing", key: "trailing" }
    expect(isFlatItemLayoutEquivalent(trailing, { kind: "trailing", key: "trailing" })).toBe(true)

    const divider: Extract<FlatItem, { kind: "divider" }> = {
      kind: "divider",
      key: "div:1",
      messageId: "m1",
      dateLabel: "Today",
      newDivider: false,
    }
    expect(isFlatItemLayoutEquivalent(divider, { ...divider })).toBe(true)
    expect(isFlatItemLayoutEquivalent(divider, { ...divider, newDivider: true })).toBe(false)

    const priv: Extract<FlatItem, { kind: "private_event" }> = {
      kind: "private_event",
      key: "pe:1",
      event: {
        id: "pe-1",
        eventKind: "system",
        source: "bot",
        summary: "ok",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      paddingTop: 2,
      paddingBottom: 2,
    }
    expect(isFlatItemLayoutEquivalent(priv, { ...priv })).toBe(true)
    expect(isFlatItemLayoutEquivalent(priv, { ...priv, paddingBottom: 8 })).toBe(false)

    const privFold: FlatItem = { kind: "private_event_fold", key: "pf:1", groupId: "g1", count: 3, expanded: false, paddingTop: 2, paddingBottom: 2 }
    expect(isFlatItemLayoutEquivalent(privFold, { ...privFold })).toBe(true)
    expect(isFlatItemLayoutEquivalent(privFold, { ...privFold, expanded: true })).toBe(false)

    const errFold: Extract<FlatItem, { kind: "bot_error_fold" }> = {
      kind: "bot_error_fold",
      key: "ef:1",
      groupId: "e1",
      count: 2,
      expanded: false,
      collapseAll: false,
      memberIds: ["m1", "m2"],
      hiddenMessageIds: ["m1"],
      paddingTop: 2,
      paddingBottom: 2,
    }
    expect(isFlatItemLayoutEquivalent(errFold, { ...errFold })).toBe(true)
    expect(isFlatItemLayoutEquivalent(errFold, { ...errFold, collapseAll: true })).toBe(false)

    const chainFold: FlatItem = {
      kind: "message_chain_fold",
      key: "cf:1",
      groupId: "c1",
      count: 4,
      expanded: false,
      memberIds: ["a", "b"],
      hiddenMessageIds: ["a", "b"],
      participants: [{ id: "u1", name: "Mira" }],
      replyTo: { id: "r1", authorName: "Sam", text: "Root" },
      paddingTop: 4,
      paddingBottom: 4,
    }
    expect(isFlatItemLayoutEquivalent(chainFold, { ...chainFold })).toBe(true)
    expect(isFlatItemLayoutEquivalent(chainFold, { ...chainFold, expanded: true })).toBe(false)

    // Fixed-height fold/event rows stay layout-equivalent across count/summary/repeatCount ticks.
    expect(isFlatItemLayoutEquivalent(privFold, { ...privFold, count: 120 })).toBe(true)
    expect(resolveItemHeightFingerprint(privFold)).toBe(resolveItemHeightFingerprint({ ...privFold, count: 120 }))
    expect(isFlatItemLayoutEquivalent(errFold, { ...errFold, count: 50 })).toBe(true)
    expect(resolveItemHeightFingerprint(errFold)).toBe(resolveItemHeightFingerprint({ ...errFold, count: 50 }))
    expect(isFlatItemLayoutEquivalent(chainFold, { ...chainFold, count: 30 })).toBe(true)
    expect(resolveItemHeightFingerprint(chainFold)).toBe(resolveItemHeightFingerprint({ ...chainFold, count: 30 }))
    const privRepeated = { ...priv, event: { ...priv.event, summary: "longer summary text", repeatCount: 15 } }
    expect(resolveItemHeightFingerprint(priv)).toBe(resolveItemHeightFingerprint(privRepeated))
  })

  it("budgets warm tail rows strictly for fold-containing tails and caps at [5, 14]", () => {
    const msg = (i: number): FlatItem => ({ kind: "message", key: `msg:m${i}`, m: { id: `m${i}`, type: "chat", content: "hi", grouped: false } as RenderMsg })
    const fold = (i: number): FlatItem => ({
      kind: "message_chain_fold",
      key: `cf:${i}`,
      groupId: `g${i}`,
      count: 5,
      expanded: false,
      memberIds: [],
      hiddenMessageIds: [],
      participants: [],
    })
    const plain = Array.from({ length: 12 }, (_, i) => msg(i))
    expect(computeWarmTailRowLimit(plain, 0, () => 66)).toBe(5)
    expect(computeWarmTailRowLimit(plain.slice(0, 4), 800, () => 66)).toBe(5)
    expect(computeWarmTailRowLimit(plain, 800, () => 66)).toBe(5)

    const foldTail = [...Array.from({ length: 12 }, (_, i) => msg(i)), fold(1), msg(13), fold(2)]
    expect(computeWarmTailRowLimit(foldTail, 600, () => 66)).toBe(10)
    expect(computeWarmTailRowLimit(foldTail, 2000, () => 66)).toBe(14)
  })
})
