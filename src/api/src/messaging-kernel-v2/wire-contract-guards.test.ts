import {
  admitCommunityBrowserEventBatch,
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  communityBrowserEventBatchType,
  deriveCommunityDeliveryOperationId,
  encodeCommunityBrowserEventBatch,
  LOCAL_MACHINE_ID_HEADER,
  prepareCommunityDeliveryEvents,
  WS_EVENTS,
  type CommunityWsEvent,
} from "@alook/shared"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createKernelHarness, type KernelHarness } from "../../test/messaging-kernel-v2/kernel-fixture.harness"

describe("Messaging Kernel V2 black-box: Frozen Web & Daemon Wire-Contract Guards", () => {
  let h: KernelHarness

  beforeEach(async () => {
    h = await createKernelHarness()
  })

  afterEach(async () => {
    await h.close()
  })

  it("Web WS contract: exact 5-key community:events.batch envelope with valid SHA-256 round-trip & strict tamper rejection", async () => {
    const events: CommunityWsEvent[] = [
      {
        type: WS_EVENTS.UNREAD_BUMP,
        userId: "alice",
        channelId: h.ids.pubChannelId,
      },
      {
        type: WS_EVENTS.MENTION_CREATE,
        userId: "alice",
        messageId: "msg-wire-1",
        authorName: "Bob",
      },
    ]

    const operationId = await deriveCommunityDeliveryOperationId("msg-wire-1")
    const prepared = await prepareCommunityDeliveryEvents(events)
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return

    const encoded = await encodeCommunityBrowserEventBatch({
      operationId,
      operationDigest: prepared.prepared.digest,
      events,
    })
    expect(encoded.ok).toBe(true)
    if (!encoded.ok) return

    // Frozen Web expects EXACT 5 outer keys with SHA-256 hex digests
    expect(Object.keys(encoded.batch).sort()).toEqual([
      "events",
      "operationDigest",
      "operationId",
      "type",
      "wireDigest",
    ])
    expect(encoded.batch.type).toBe(communityBrowserEventBatchType(BUSINESS_SCHEMA_VERSION))
    expect(encoded.batch.operationDigest).toMatch(/^[a-f0-9]{64}$/)
    expect(encoded.batch.wireDigest).toBe(encoded.batch.operationDigest)

    const admitted = await admitCommunityBrowserEventBatch(JSON.parse(encoded.body))
    expect(admitted.ok).toBe(true)

    // Strict guard: any extra outer key or corrupted digest MUST fail closed
    const withExtraKey = await admitCommunityBrowserEventBatch({ ...encoded.batch, extra: 1 })
    expect(withExtraKey.ok).toBe(false)
    const withBadDigest = await admitCommunityBrowserEventBatch({
      ...encoded.batch,
      wireDigest: "0".repeat(64),
    })
    expect(withBadDigest.ok).toBe(false)
  })

  it("Web HTTP contract: /read-state & ?sinceRevision= return lastReadMessageId/lastReadAt/lastReadSeq/revision/mode and fullSyncRevision fallback", async () => {
    // 1. Initial full snapshot
    const fullRes = await h.callApi("/api/community/users/me/read-state", {
      headers: h.humanHeaders(h.tokens.aliceCookie),
    })
    expect(fullRes.status).toBe(200)
    expect(fullRes.headers.get(COMMUNITY_CONTRACT_HEADER)).toBe(String(BUSINESS_SCHEMA_VERSION))
    expect(fullRes.headers.get("Cache-Control")).toBe("private, no-store, max-age=0")
    const fullBody = (await fullRes.json()) as {
      revision: number
      mode?: "delta" | "full"
      readStates: Array<{
        channelId: string
        lastReadMessageId: string | null
        lastReadAt: string | null
        lastReadSeq: number
      }>
    }
    expect(typeof fullBody.revision).toBe("number")
    const pubState = fullBody.readStates.find((r) => r.channelId === h.ids.pubChannelId)
    expect(pubState).toMatchObject({
      channelId: h.ids.pubChannelId,
      lastReadMessageId: h.ids.pubRootMessageId,
      lastReadSeq: 1,
    })
    expect(typeof pubState?.lastReadAt).toBe("string")

    // 2. Post a new message (advances alice's read state & revision) and fetch incremental delta
    const sendRes = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie),
      body: JSON.stringify({ content: "Advance read state revision" }),
    })
    expect(sendRes.status).toBe(201)
    const sentId = ((await sendRes.json()) as { message: { id: string } }).message.id

    const deltaRes = await h.callApi(
      `/api/community/users/me/read-state?sinceRevision=${fullBody.revision}`,
      { headers: h.humanHeaders(h.tokens.aliceCookie) },
    )
    expect(deltaRes.status).toBe(200)
    const deltaBody = (await deltaRes.json()) as {
      revision: number
      mode?: "delta" | "full"
      readStates: Array<{ channelId: string; lastReadMessageId: string | null; lastReadSeq: number }>
    }
    expect(deltaBody.mode).toBe("delta")
    expect(deltaBody.revision).toBeGreaterThan(fullBody.revision)
    const deltaPub = deltaBody.readStates.find((r) => r.channelId === h.ids.pubChannelId)
    expect(deltaPub).toMatchObject({
      channelId: h.ids.pubChannelId,
      lastReadMessageId: sentId,
      lastReadSeq: 2,
    })

    // 3. Bump full_sync_revision beyond sinceRevision -> server MUST fall back to mode: "full"
    const oldRev = fullBody.revision
    h.sqlite
      .prepare(
        `UPDATE community_read_state_revision
         SET revision = revision + 5, full_sync_revision = revision + 5
         WHERE user_id = 'alice'`,
      )
      .run()
    const fallbackRes = await h.callApi(
      `/api/community/users/me/read-state?sinceRevision=${oldRev}`,
      { headers: h.humanHeaders(h.tokens.aliceCookie) },
    )
    expect(fallbackRes.status).toBe(200)
    const fallbackBody = (await fallbackRes.json()) as {
      revision: number
      mode?: "delta" | "full"
      readStates: Array<{ channelId: string }>
    }
    expect(fallbackBody.mode).toBe("full")
    expect(fallbackBody.readStates.length).toBeGreaterThanOrEqual(5)

    // 4. Attention endpoint with includeReadState=1&sinceReadRevision= mirrors the same readState contract
    const attWithRs = await h.callApi(
      `/api/community/users/me/attention?includeReadState=1&sinceReadRevision=${fallbackBody.revision}`,
      { headers: h.humanHeaders(h.tokens.aliceCookie) },
    )
    expect(attWithRs.status).toBe(200)
    const attRsBody = (await attWithRs.json()) as {
      readState?: { revision: number; mode?: string; readStates: unknown[] }
    }
    expect(attRsBody.readState).toBeDefined()
    expect(attRsBody.readState?.revision).toBe(fallbackBody.revision)
    expect(attRsBody.readState?.mode).toBe("delta")
  })

  it("Daemon wire contract: body.follow on mark property, body.localWakes on same-machine send, ackPulled & 200 blocked", async () => {
    // 1. Mark with follow: true -> response carries body.follow sync delta for Daemon backoff scheduler
    const markRes = await h.callApi("/api/community/messages/resolve/properties", {
      method: "PUT",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({
        channel: "/Kernel#0001/general",
        seq: 1,
        property: { type: "mark", value: true, follow: true, note: "tracking task" },
      }),
    })
    expect(markRes.status).toBe(200)
    const markBody = (await markRes.json()) as {
      type: string
      value: boolean
      following: boolean
      follow?: { channelId?: string; following?: boolean }
    }
    expect(markBody.type).toBe("mark")
    expect(markBody.value).toBe(true)
    expect(markBody.following).toBe(true)
    expect(markBody.follow).toBeDefined()

    // 2. Human send with X-Alook-Local-Machine-Id -> returns body.localWakes for eligible bots on mach-alice
    const humanLocalSend = await h.callApi(`/api/community/channels/${h.ids.pubChannelId}/messages`, {
      method: "POST",
      headers: h.humanHeaders(h.tokens.aliceCookie, { [LOCAL_MACHINE_ID_HEADER]: "mach-alice" }),
      body: JSON.stringify({ content: "Fast-forward wake @BotRW#1001" }),
    })
    expect(humanLocalSend.status).toBe(201)
    const localSendBody = (await humanLocalSend.json()) as {
      localWakes?: Array<{ type: string; agentId: string }>
    }
    expect(Array.isArray(localSendBody.localWakes)).toBe(true)
    expect(localSendBody.localWakes?.some((w) => w.type === "agent:wake" && w.agentId === "bot-rw")).toBe(true)

    // 3. Unaligned bot send -> HTTP 200 { state: "blocked", reason: "unaligned" }
    const blocked = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ channel: "/Kernel#0001/general", content: { text: "unaligned" } }),
    })
    expect(blocked.status).toBe(200)
    await expect(blocked.json()).resolves.toMatchObject({ state: "blocked", reason: "unaligned" })

    // 4. Pull with ackPulled: true -> returns messages + ackCursors + ackApplied + markedCount
    const pullRes = await h.callApi("/api/community/users/me/inbox/pull", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer),
      body: JSON.stringify({ max: 20, ackPulled: true }),
    })
    expect(pullRes.status).toBe(200)
    const pullBody = (await pullRes.json()) as {
      messages: unknown[]
      hasMore: boolean
      markedCount: number
      ackCursors?: Array<{ channel: string; channelId: string; seq: number }>
      ackApplied?: Array<{ channel: string; channelId: string; seq: number }>
    }
    expect(pullBody.messages.length).toBeGreaterThanOrEqual(1)
    expect(pullBody.markedCount).toBe(1)
    expect(pullBody.ackCursors?.length).toBeGreaterThanOrEqual(1)
    expect(pullBody.ackApplied?.length).toBeGreaterThanOrEqual(1)

    // 5. Bot send with X-Alook-Local-Machine-Id -> returns body.localWakes for co-located bot-co on mach-alice
    const botLocalSend = await h.callApi("/api/community/channels/resolve/messages", {
      method: "POST",
      headers: h.botHeaders(h.tokens.botRwBearer, { [LOCAL_MACHINE_ID_HEADER]: "mach-alice" }),
      body: JSON.stringify({ channel: "/Kernel#0001/general", content: { text: "Ping @BotCo#1003" } }),
    })
    expect(botLocalSend.status).toBe(200)
    const botLocalBody = (await botLocalSend.json()) as {
      state: string
      localWakes?: Array<{ agentId: string }>
    }
    expect(botLocalBody.state).toBe("sent")
    expect(botLocalBody.localWakes?.some((w) => w.agentId === "bot-co")).toBe(true)
  })
})
