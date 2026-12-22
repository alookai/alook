import { describe, expect, it, vi } from "vitest"
import {
  BUSINESS_SCHEMA_VERSION,
  COMMUNITY_CONTRACT_HEADER,
  WS_EVENTS,
  type CommunityWsEvent,
} from "@alook/shared"
import { createInternalCommunityUserBatchRequest } from "../internal-user-broadcast"
import { handleCommunityDeliveriesBroadcast } from "../routes/broadcast"
import { handleUserBroadcastBatch, notifyUserDOBatch } from "./user-broadcast-batch"
import type { WsDurableContext } from "./internal"

function makeLog() {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => log,
  }
  return log as unknown as WsDurableContext["log"]
}

describe("user-broadcast-batch", () => {
  it("collapses 50 work:stream frames into 1 /community-broadcast-batch RPC and delivers in strict streamSeq order", async () => {
    const deliveredFrames: string[] = []
    const ws = {
      send: (body: string) => {
        deliveredFrames.push(body)
      },
      deserializeAttachment: () => ({
        type: "user",
        authenticated: true,
        userId: "u_owner",
        communityContract: BUSINESS_SCHEMA_VERSION,
      }),
    } as unknown as WebSocket

    const authorizeCommunityDelivery = vi.fn().mockResolvedValue("deliver" as const)
    const broadcastCommunity = vi.fn((_ctx, _event, _uid, _contract, preEncodedBody?: string) => {
      ws.send(preEncodedBody ?? "")
      return 1
    })

    const stubFetch = vi.fn(async (req: Request) => {
      return handleUserBroadcastBatch(
        context,
        req,
        new Set(),
        { authorizeCommunityDelivery, broadcastCommunity },
      )
    })

    const context = {
      ctx: { getWebSockets: () => [ws] },
      env: {
        WS_DO: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: stubFetch }),
        },
      },
      log: makeLog(),
    } as unknown as WsDurableContext

    const payloads = Array.from({ length: 50 }, (_, i) => ({
      type: WS_EVENTS.WORK_STREAM,
      channelId: "wt_1",
      turnId: "turn_1",
      streamSeq: i + 1,
      patch: { op: "text_delta", blockIndex: 0, text: `chunk-${i + 1}` },
    }))

    const ok = await notifyUserDOBatch(context, "u_owner", payloads)
    expect(ok).toBe(true)
    expect(stubFetch).toHaveBeenCalledTimes(1)
    expect(authorizeCommunityDelivery).toHaveBeenCalledTimes(1)
    expect(deliveredFrames).toHaveLength(50)
    const seqs = deliveredFrames.map((raw) => (JSON.parse(raw) as { streamSeq: number }).streamSeq)
    expect(seqs).toEqual(Array.from({ length: 50 }, (_, i) => i + 1))
  })

  it("honors shouldContinue cancellation and denies all frames when authorization denies the batch", async () => {
    const stubFetch = vi.fn(async () => Response.json({ sent: 0 }))
    const context = {
      ctx: { getWebSockets: () => [] },
      env: {
        WS_DO: {
          idFromName: (name: string) => name,
          get: () => ({ fetch: stubFetch }),
        },
      },
      log: makeLog(),
    } as unknown as WsDurableContext

    await notifyUserDOBatch(
      context,
      "u_owner",
      [
        { type: WS_EVENTS.UNREAD_BUMP, userId: "u_owner", channelId: "wt_1" },
        { type: WS_EVENTS.UNREAD_BUMP, userId: "u_owner", channelId: "wt_2" },
      ],
      { shouldContinue: () => false },
    )
    expect(stubFetch).not.toHaveBeenCalled()

    const broadcastCommunity = vi.fn(() => 1)
    const req = createInternalCommunityUserBatchRequest("u_owner", [
      JSON.stringify({
        type: WS_EVENTS.UNREAD_BUMP,
        userId: "u_owner",
        channelId: "wt_1",
        schemaVersion: BUSINESS_SCHEMA_VERSION,
      }),
    ])
    const res = await handleUserBroadcastBatch(context, req, new Set(), {
      authorizeCommunityDelivery: vi.fn().mockResolvedValue("denied" as const),
      broadcastCommunity,
    })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ sent: 0 })
    expect(broadcastCommunity).not.toHaveBeenCalled()

    const extraKeyReq = new Request("http://internal/community-broadcast-batch", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-alook-internal-user-target": "u_owner",
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
      body: JSON.stringify({ events: [], extra: true }),
    })
    const badRes = await handleUserBroadcastBatch(context, extraKeyReq, new Set(), {
      authorizeCommunityDelivery: vi.fn().mockResolvedValue("deliver" as const),
      broadcastCommunity,
    })
    expect(badRes.status).toBe(400)
  })

  it("groups multi-event same-user deliveries in handleCommunityDeliveriesBroadcast into 1 /community-broadcast-batch DO RPC", async () => {
    const stubCalls: Array<{ target: string; pathname: string; count: number }> = []
    const env = {
      WS_DO: {
        idFromName: (name: string) => name,
        get: (id: string) => ({
          fetch: async (req: Request) => {
            const url = new URL(req.url)
            const body = (await req.json()) as { events?: CommunityWsEvent[] }
            const count = Array.isArray(body.events) ? body.events.length : 1
            stubCalls.push({ target: String(id), pathname: url.pathname, count })
            return Response.json({ sent: count })
          },
        }),
      },
    } as unknown as Env

    const deliveries = [
      ...Array.from({ length: 12 }, (_, i) => ({
        userId: "u_owner",
        event: {
          type: WS_EVENTS.BOT_FOLLOW_UPDATE,
          channelId: `ch_${i}`,
          serverId: "srv_1",
          botId: "bot_1",
          state: "unfollowed",
          updatedAt: "2026-12-22T00:00:00.000Z",
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        },
      })),
      {
        userId: "u_single",
        event: {
          type: WS_EVENTS.READ_STATE_ADVANCED,
          revision: 7,
          inboxChanged: true,
          schemaVersion: BUSINESS_SCHEMA_VERSION,
        },
      },
    ]

    const request = new Request("http://internal/broadcast/community/deliveries", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [COMMUNITY_CONTRACT_HEADER]: String(BUSINESS_SCHEMA_VERSION),
      },
      body: JSON.stringify({ deliveries }),
    })

    const res = await handleCommunityDeliveriesBroadcast({
      request,
      env,
      url: new URL(request.url),
      traceId: "trace-batch",
      log: makeLog(),
    })

    expect(res?.status).toBe(200)
    await expect(res?.json()).resolves.toEqual({ sent: 13 })
    expect(stubCalls).toEqual([
      { target: "user:u_owner", pathname: "/community-broadcast-batch", count: 12 },
      { target: "user:u_single", pathname: "/community-broadcast", count: 1 },
    ])
  })
})
