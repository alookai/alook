import { describe, expect, it } from "vitest"
import type { CommunityMessageResource, WorkTurnEmbed } from "@alook/shared"
import { estimateFlatItemSize } from "@/components/community/messages/list/message-list-height-cache"
import { messageCanShare } from "@/components/community/messages/message-interaction-helpers"
import { formatSelectedMessagesForCopy } from "@/lib/community/messages/format-selected-messages"
import { flattenMessageItems } from "@/lib/community/messages/message-list-items"
import { presentCanonicalMessage } from "@/lib/community/messages/message-wire"
import type { Msg, RenderMsg } from "@/lib/community/models/message"

const WORK_TURN: WorkTurnEmbed = {
  kind: "work_turn",
  turnId: "turn_1",
  runtime: "codex",
  model: "gpt-5.4",
  effort: "high",
  status: "completed",
  error: null,
  blocks: [
    { kind: "reasoning", text: "Checking scroll bounds" },
    { kind: "tool_call", callId: "c1", name: "Edit", category: "edit", target: "a.ts", diff: { added: 2, removed: 1, preview: "+a\n-b" }, status: "completed", durationMs: 40 },
    { kind: "tool_call", callId: "c2", name: "Bash", category: "command", target: "pnpm test", outputPreview: "ok", status: "completed", durationMs: 200 },
    { kind: "text", text: "Fixed the issue and verified tests pass." },
  ],
}

describe("workTurn presentation & estimation (Route B)", () => {
  it("estimates workTurn block heights above a bare chat message for the folded trace row", () => {
    const msg: RenderMsg = {
      id: "m_wt",
      type: "chat",
      authorId: "u_owner",
      authorName: "Gus",
      createdAt: "2026-12-12T08:00:00Z",
      content: "Fixed the issue and verified tests pass.",
      workTurn: WORK_TURN,
    }
    const plainMsg: RenderMsg = { ...msg, workTurn: undefined }
    const height = estimateFlatItemSize({ kind: "message", key: "m_wt", m: msg }, 800, 1)
    const plainHeight = estimateFlatItemSize({ kind: "message", key: "m_plain", m: plainMsg }, 800, 1)
    expect(height).toBeGreaterThan(plainHeight)
    expect(height).toBeGreaterThanOrEqual(90)
  })

  it("never groups workTurn on paged window first row and labels replies/copy with runtimeLabel", () => {
    const workMsg: Msg = {
      id: "m_wt",
      seq: 1,
      type: "chat",
      authorId: "u_owner",
      authorName: "Gus",
      createdAt: "2026-12-12T08:00:00Z",
      content: "Fixed the issue.",
      workTurn: WORK_TURN,
    }
    const items = flattenMessageItems([workMsg], undefined, true)
    const row = items.find((i) => i.kind === "message")
    expect(row?.kind === "message" && row.m.grouped).toBe(false)

    const copied = formatSelectedMessagesForCopy([
      { ...workMsg, id: "m_user", workTurn: undefined, content: "Fix it" },
      workMsg,
    ], {
      resolveAuthorName: () => "Gus",
      formatTime: () => "08:00",
    })
    expect(copied).toContain("Gus (08:00):\nFix it")
    expect(copied).toContain("Codex (automatic) (08:00):\nFixed the issue and verified tests pass.")

    const replyTarget: CommunityMessageResource = {
      id: "m_wt",
      channelId: "ch_wt_1",
      seq: 1,
      authorId: "u_owner",
      createdAt: "2026-12-12T08:00:00Z",
      type: "chat",
      content: "Fixed the issue.",
      replyToId: null,
      clientNonce: "srv:work-turn:turn_1",
      attachments: [],
      embeds: [WORK_TURN],
    }
    const followUp: CommunityMessageResource = {
      id: "m_user_2",
      channelId: "ch_wt_1",
      seq: 2,
      authorId: "u_owner",
      createdAt: "2026-12-12T08:01:00Z",
      type: "chat",
      content: "Thanks",
      replyToId: "m_wt",
      clientNonce: null,
      attachments: [],
    }
    const presented = presentCanonicalMessage(followUp, replyTarget)
    expect(presented.replyTo?.authorName).toBe("Codex (automatic)")
    expect(presented.replyTo?.authorId).toBeUndefined()

    // workTurn messages with visible prose/content/error participate in Share & Select messages; empty turns stay excluded
    expect(messageCanShare({ ...workMsg, content: "Fixed" })).toBe(true)
    expect(messageCanShare({
      ...workMsg,
      content: "",
      workTurn: { ...WORK_TURN, blocks: [], error: null },
    })).toBe(false)
    const failedTurn: WorkTurnEmbed = {
      ...WORK_TURN,
      status: "failed",
      error: "Process exited with code 1",
      blocks: [],
    }
    expect(messageCanShare({ ...workMsg, content: "", workTurn: failedTurn })).toBe(true)
    expect(formatSelectedMessagesForCopy([{ ...workMsg, content: "", workTurn: failedTurn }])).toBe(
      "Process exited with code 1",
    )
    const presentedFailedReply = presentCanonicalMessage(followUp, {
      ...replyTarget,
      content: "",
      embeds: [failedTurn],
    })
    expect(presentedFailedReply.replyTo?.text).toBe("Process exited with code 1")
  })
})
