import { withAuth } from "@/lib/middleware/auth-policy"
import { NextResponse } from "next/server"
import { queries, withD1Retry } from "@alook/shared/db"
import { WS_EVENTS } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { machineAuthPolicy } from "@/lib/middleware/community-daemon-auth"
import { fanOutToChannel } from "@/lib/community/server/fanout.server"

export const GET = withAuth(machineAuthPolicy, async (req, ctx) => {
  const rawBotId = req.nextUrl.searchParams.get("botId")
  const botId = rawBotId?.trim() || undefined
  if (rawBotId !== null && !botId) {
    return NextResponse.json({ error: "invalid botId" }, { status: 400 })
  }
  const db = getPrimaryDb(ctx.env.DB)
  const follows = await withD1Retry(
    () => queries.communityBotFollow.listBotChannelFollowsForMachine(db, ctx.machineId, { botId }),
    { route: "community/daemon/follow" },
  )
  return NextResponse.json({ follows })
})

export const DELETE = withAuth(machineAuthPolicy, async (req, ctx) => {
  let body: { botId?: unknown; channelIds?: unknown }
  try {
    body = (await req.json()) as { botId?: unknown; channelIds?: unknown }
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 })
  }
  const botId = typeof body.botId === "string" ? body.botId.trim() : ""
  if (!botId) {
    return NextResponse.json({ error: "botId is required" }, { status: 400 })
  }
  if (!Array.isArray(body.channelIds) || body.channelIds.some((id) => typeof id !== "string" || !id.trim())) {
    return NextResponse.json({ error: "channelIds must be a non-empty array of channel ids" }, { status: 400 })
  }
  const channelIds = [...new Set(body.channelIds.map((id) => (id as string).trim()))]
  if (channelIds.length === 0 || channelIds.length > 100) {
    return NextResponse.json({ error: "channelIds must contain 1 to 100 ids" }, { status: 400 })
  }

  const db = getPrimaryDb(ctx.env.DB)
  const cleared = await withD1Retry(
    () => queries.communityBotFollow.clearBotChannelFollowsForMachine(db, {
      machineId: ctx.machineId,
      botId,
      channelIds,
    }),
    { route: "community/daemon/follow:delete" },
  )
  if (!cleared.authorized) {
    return NextResponse.json({ error: "bot not bound to this machine" }, { status: 403 })
  }
  const updatedAt = new Date().toISOString()
  for (const channelId of cleared.clearedChannelIds) {
    void fanOutToChannel(channelId, {
      type: WS_EVENTS.BOT_FOLLOW_UPDATE,
      channelId,
      serverId: cleared.serverIdByChannelId.get(channelId) ?? null,
      botId,
      state: "unfollowed",
      updatedAt,
    })
  }
  return NextResponse.json({ ok: true, cleared: cleared.clearedChannelIds })
})
