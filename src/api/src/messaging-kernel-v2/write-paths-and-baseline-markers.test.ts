import {
  buildCommunityNotificationCopy,
  EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE,
  WS_EVENTS,
} from "@alook/shared"
import { queries } from "@alook/shared/db"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { hashBotWebhookToken } from "../services/bot-webhook-crypto"
import { sendAutomationMessage } from "../services/automation-message"
import { storeBotInboundAttachment } from "../services/webhooks/bot-inbound-attachment"
import { createKernelHarness, type KernelHarness } from "../../test/messaging-kernel-v2/kernel-fixture.harness"

describe("Messaging Kernel V2 black-box: Write-Path Parity & RED Baseline Markers", () => {
  let h: KernelHarness

  beforeEach(async () => {
    h = await createKernelHarness()
  })

  afterEach(async () => {
    await h.close()
  })

  it("Forward write-path: forwards ordinary messages into target channel with embed & blocks system messages", async () => {
    const forwardRes = await h.callApi("/api/community/messages/forward", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        sourceChannelId: h.ids.pubChannelId,
        targetChannelId: h.ids.privChannelId,
        messageIds: [h.ids.pubRootMessageId],
        comment: "Forwarding welcome note",
      }),
    })
    expect(forwardRes.status).toBe(201)
    const fwdBody = (await forwardRes.json()) as { message: { id: string; content: string; seq: number } }
    expect(fwdBody.message.content).toBe("Forwarding welcome note")
    expect(fwdBody.message.seq).toBe(2)

    // System message cannot be forwarded
    const sysMsg = await queries.communityMessage.createMessage(h.db, {
      authorId: "alice",
      authorKind: "human",
      channelId: h.ids.pubChannelId,
      content: "System notice",
      type: "system",
    })
    const sysForward = await h.callApi("/api/community/messages/forward", {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({
        sourceChannelId: h.ids.pubChannelId,
        targetChannelId: h.ids.privChannelId,
        messageIds: [sysMsg.id],
      }),
    })
    expect(sysForward.status).toBe(400)
  })

  it("Automation write-path: sendAutomationMessage persists message, advances seq, and respects actor scope", async () => {
    const req = new Request("http://localhost:3000/api/community/automation/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        as: "me",
        target: "/Kernel#0001/general",
        content: "Automated status update",
        nonce: "auto-nonce-kernel-v2-1",
      }),
    })
    const res = await sendAutomationMessage(req, {
      env: h.env,
      executionCtx: h.execCtx,
      userId: "alice",
      beforeCreate: async () => null,
    })
    expect(res.status).toBe(201)
    const body = (await res.json()) as { state?: string; seq?: string }
    expect(body.state).toBe("sent")
    expect(body.seq).toBe("#2")

    const latest = h.sqlite
      .prepare("SELECT content, seq FROM community_message WHERE channel_id = ? ORDER BY seq DESC LIMIT 1")
      .get(h.ids.pubChannelId) as { content: string; seq: number }
    expect(latest.content).toBe("Automated status update")
    expect(latest.seq).toBe(2)
  })

  it("WorkThread turn write-path: POST /api/work/threads/:id/send + completeWorkTurn persist user & assistant turns with monotonic seq", async () => {
    const sendRes = await h.callApi(`/api/work/threads/${h.ids.workThreadId}/send`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Run kernel benchmark" }),
    })
    expect(sendRes.status).toBe(201)
    const sendBody = (await sendRes.json()) as { turnId: string; message: { seq: number } }
    expect(sendBody.turnId).toBeTruthy()
    expect(sendBody.message.seq).toBe(1)

    const completed = await queries.communityWorkThread.completeWorkTurn(h.db, {
      channelId: h.ids.workThreadId,
      machineId: "mach-alice",
      turnId: sendBody.turnId,
      status: "completed",
      finalText: "Benchmark complete: baseline captured.",
      blocks: [],
    })
    expect(completed).not.toBeNull()
    expect(completed?.isDuplicate).toBe(false)
    if (!completed || completed.isDuplicate) return
    expect(completed.message?.seq).toBe(2)

    const rows = h.sqlite
      .prepare("SELECT id, seq, content, client_nonce FROM community_message WHERE channel_id = ? ORDER BY seq ASC")
      .all(h.ids.workThreadId) as Array<{ id: string; seq: number; content: string; client_nonce: string | null }>
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => r.seq)).toEqual([1, 2])
    expect(rows[1]?.content).toContain("Benchmark complete")
  })

  it("External Webhook ingress write-path: ingests generic webhook delivery durably and dispatches to bot", async () => {
    const rawToken = "bwh_kernel_v2_generic_token_1234567890"
    const tokenHash = await hashBotWebhookToken(rawToken)
    const created = await queries.communityBotWebhook.createBotWebhook(h.db, {
      ownerUserId: "alice",
      botUserId: "bot-rw",
      name: "Kernel CI Hook",
      provider: "generic",
      tokenHash,
      signingSecretEnc: null,
      eventFilter: null,
      instruction: "",
    })

    expect(created.ok).toBe(true)
    if (!created.ok) return

    const ingestRes = await h.callApi(`/api/webhooks/bot/${rawToken}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "deploy.done", message: "Kernel deployed" }),
    })
    expect(ingestRes.status).toBe(202)
    await h.flushWaitUntil()

    const deliveries = await queries.communityBotWebhook.listBotWebhookDeliveries(
      h.db,
      "alice",
      "bot-rw",
      created.webhook.id,
      10,
    )
    expect(deliveries).toHaveLength(1)
  })

  // =========================================================================
  // RED BASELINE MARKERS (Known origin/main defects to flip GREEN in V2.1!)
  // Using Vitest `it.fails`: executes the real desired V2.1 assertion, passes
  // on unmodified origin/main ONLY while the defect still exists, and turns
  // LOUDLY RED the instant V2.1 fixes each bug so it can be promoted to `it`.
  // =========================================================================

  // Deferred to post-#457 v27 schema bump (frozen v26 community:message.updated has no emailSendApproval field).
  it.fails(
    "[RED-BASELINE-MARKER #1] email-approval decide broadcasts WS_EVENTS.MESSAGE_UPDATED after updating DM card",
    async () => {
      const digest = "a".repeat(64)
      const approvalId = "emap_kernel_1"
      const createdCard = await queries.communityBotWebhook.createEmailSendApprovalDmCard(
        h.db,
        "alice",
        "bot-rw",
        {
          kind: "email_send_approval",
          approvalId,
          botId: "bot-rw",
          triggerId: "trig-email-1",
          accountEmail: "alice@kernel.test",
          digest,
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          status: "pending",
          summary: {
            to: ["gus@alook.ai"],
            cc: [],
            bcc: [],
            subject: "Kernel V2 status",
            attachmentCount: 0,
            attachments: [],
            snippet: "Baseline ready",
            bodyTruncated: false,
            bodyCharLength: 14,
          },
        },
      )

      h.setWsDoHandler((path, _method, body) => {
        if (path.includes("/im") && (body as { type?: string } | null)?.type === "email:approve_send") {
          const reqId = (body as { requestId?: string } | null)?.requestId ?? "req-1"
          return Response.json(
            {
              ok: true,
              frame: {
                type: EMAIL_APPROVE_SEND_RESULT_FRAME_TYPE,
                requestId: reqId,
                botId: "bot-rw",
                approvalId,
                ok: true,
                status: "approved",
                messageId: "<sent-1@alook.ai>",
              },
            },
            { status: 200 },
          )
        }
        return Response.json({ delivered: true, attempted: 1, sent: 1 }, { status: 200 })
      })

      h.resetCounters()
      const decideRes = await h.callApi(
        `/api/community/bots/bot-rw/email-approvals/${approvalId}/decide`,
        {
          method: "POST",
          headers: h.humanHeaders(h.tokens.aliceCookie),
          body: JSON.stringify({
            decision: "approve",
            digest,
            messageId: createdCard.messageId,
          }),
        },
      )
      expect(decideRes.status).toBe(200)
      await h.flushWaitUntil()

      // Verify D1 card WAS updated to approved, proving the route succeeded cleanly
      const updatedRow = h.sqlite
        .prepare("SELECT embeds FROM community_message WHERE id = ?")
        .get(createdCard.messageId) as { embeds: string }
      expect((JSON.parse(updatedRow.embeds) as Array<{ status?: string }>)[0]?.status).toBe("approved")

      // Desired V2.1 invariant: updating the approval card MUST broadcast MESSAGE_UPDATED
      const updatedEvents = h.counters.wsDoRpcs.filter((rpc) =>
        JSON.stringify(rpc.body).includes(WS_EVENTS.MESSAGE_UPDATED),
      )
      expect(updatedEvents.length).toBeGreaterThanOrEqual(1)
    },
  )

  it(
    "[RED-BASELINE-MARKER #2] group_dm side-thread push notification uses group_dm_thread copy ('Squad · Subthread')",
    async () => {
      const target = await queries.communityNotificationTarget.getPushNotificationTarget(
        h.db,
        "msg-gdm-th-1",
      )
      expect(target).not.toBeNull()
      if (!target) return

      const copy = buildCommunityNotificationCopy({
        conversationKind: target.conversationKind,
        authorName: target.authorName,
        content: target.content,
        attachments: target.attachments,
        approval: target.approval,
        botCreation: target.botCreation,
        systemKind: target.systemKind,
        embeds: target.embeds,
        serverName: target.serverName,
        channelName: target.channelName,
        parentChannelName: target.parentChannelName,
      })

      // On origin/main, getPushNotificationTarget emits conversationKind="thread" (serverName=null),
      // producing broken title "Server · #Squad · Subthread" instead of "Squad · Subthread"!
      expect(target.conversationKind).toBe("group_dm_thread")
      expect(copy.title).toBe("Squad · Subthread")
    },
  )

  it(
    "[RED-BASELINE-MARKER #3] storeBotInboundAttachment persists uploadScope='bot' instead of 'human'",
    async () => {
      const stored = await storeBotInboundAttachment(h.db, h.env, {
        uploaderId: "bot-rw",
        bytes: new TextEncoder().encode("inbound webhook image bytes"),
        filename: "report.txt",
        contentType: "text/plain",
      })
      expect(stored.ok).toBe(true)
      if (!stored.ok) return

      const row = h.sqlite
        .prepare("SELECT upload_scope FROM community_attachment WHERE id = ?")
        .get(stored.id) as { upload_scope: string } | undefined

      // On origin/main, bot-inbound-attachment.ts hardcodes uploadScope: "human"!
      expect(row?.upload_scope).toBe("bot")
    },
  )

  it(
    "[RED-BASELINE-MARKER #4] archived forum posts are suppressed from bot POST /me/inbox/pull (origin/main omits unarchivedOnly)",
    async () => {
      const nowIso = new Date().toISOString()
      h.sqlite
        .prepare(
          `INSERT INTO community_channel_member (id, channel_id, user_id, relation, source, added_at, has_unread)
           VALUES ('cm-arch-bot-m4', ?, 'bot-rw', 'notify', 'spoke', ?, 1)`,
        )
        .run(h.ids.forumArchivedPostId, nowIso)
      h.sqlite
        .prepare(
          `INSERT INTO community_message (id, channel_id, author_id, content, type, created_at, seq)
           VALUES ('msg-arch-bot-2', ?, 'alice', 'Archived post reply', 'default', ?, 2)`,
        )
        .run(h.ids.forumArchivedPostId, nowIso)
      h.sqlite
        .prepare("UPDATE community_channel SET last_seq = 2, last_visible_seq = 2, message_count = 2, last_message_at = ? WHERE id = ?")
        .run(nowIso, h.ids.forumArchivedPostId)

      const botPull = await h.callApi("/api/community/users/me/inbox/pull", {
        method: "POST",
        headers: h.botHeaders(h.tokens.botRwBearer),
        body: JSON.stringify({ max: 20 }),
      })
      expect(botPull.status).toBe(200)
      const botBody = (await botPull.json()) as { messages: Array<{ content?: { text?: string } }> }
      expect(botBody.messages.some((m) => m.content?.text === "Archived post reply")).toBe(false)
    },
  )
})
