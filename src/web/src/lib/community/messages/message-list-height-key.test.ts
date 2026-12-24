import { describe, expect, it } from "vitest"
import type { RenderMsg } from "@/lib/community/models/message"
import type { FlatItem } from "./message-list-items"
import {
  computeWarmTailRowLimit,
  isFlatItemLayoutEquivalent,
  summarizeMessageAttachments,
} from "./message-list-height-key"

describe("summarizeMessageAttachments for workTurn", () => {
  it("counts inline [alook-html-preview] attachments referenced in workTurn prose blocks", () => {
    const message = {
      id: "m-wt-html",
      content: "",
      grouped: false,
      attachments: [
        {
          id: "att-html-1",
          kind: "file",
          name: "demo.html",
          contentType: "text/html",
          sizeBytes: 512,
          url: "/api/community/channels/wt-1/attachments/att-html-1",
        },
        {
          id: "att-txt-2",
          kind: "file",
          name: "report.txt",
          contentType: "text/plain",
          sizeBytes: 64,
          url: "/api/community/channels/wt-1/attachments/att-txt-2",
        },
      ],
      workTurn: {
        kind: "work_turn",
        turnId: "turn-1",
        runtime: "claude",
        status: "completed",
        blocks: [
          { kind: "tool_call", callId: "c1", name: "Bash", category: "command", target: "upload demo.html", status: "completed" },
          { kind: "text", text: "## Preview\n[alook-html-preview](att-html-1)" },
          { kind: "tool_call", callId: "c2", name: "Bash", category: "command", target: "verify", status: "completed" },
          { kind: "text", text: "Done." },
        ],
      },
    } as RenderMsg

    expect(summarizeMessageAttachments(message)).toEqual({
      imageCount: 0,
      firstImageWidth: undefined,
      firstImageHeight: undefined,
      fileCount: 1,
      htmlPreviewCount: 1,
      genUiPreviewCount: 0,
    })
  })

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

    const divider: FlatItem = { kind: "divider", key: "div:1", dateLabel: "Today", newDivider: false }
    expect(isFlatItemLayoutEquivalent(divider, { ...divider })).toBe(true)
    expect(isFlatItemLayoutEquivalent(divider, { ...divider, newDivider: true })).toBe(false)

    const priv: FlatItem = { kind: "private_event", key: "pe:1", m: msg, paddingTop: 2, paddingBottom: 2 }
    expect(isFlatItemLayoutEquivalent(priv, { ...priv })).toBe(true)
    expect(isFlatItemLayoutEquivalent(priv, { ...priv, paddingBottom: 8 })).toBe(false)

    const privFold: FlatItem = { kind: "private_event_fold", key: "pf:1", groupId: "g1", count: 3, expanded: false, paddingTop: 2, paddingBottom: 2 }
    expect(isFlatItemLayoutEquivalent(privFold, { ...privFold })).toBe(true)
    expect(isFlatItemLayoutEquivalent(privFold, { ...privFold, expanded: true })).toBe(false)

    const errFold: FlatItem = { kind: "bot_error_fold", key: "ef:1", groupId: "e1", count: 2, expanded: false, collapseAll: false, paddingTop: 2, paddingBottom: 2 }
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
