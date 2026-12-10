import { withAuth } from "@/lib/middleware/auth-policy"
import { flattenError } from "zod"
import { NextResponse, type NextRequest } from "next/server"
import { CommunityAgentAckRequestSchema } from "@alook/shared"
import { getPrimaryDb } from "@/lib/db"
import { communityActorPolicy, requireBot } from "@/lib/middleware/community-actor"
import { applyBotAckCursors } from "@/lib/community/server/bot-inbox-ack.server"

export const POST = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const gate = requireBot(ctx.actor)
  if (!gate.ok) return gate.response
  const { userId: botUserId } = gate.bot

  const db = getPrimaryDb(ctx.env.DB)

  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return NextResponse.json({ error: "invalid JSON body" }, { status: 400 })
  }
  const parsed = CommunityAgentAckRequestSchema.safeParse(raw)
  if (!parsed.success) {
    return NextResponse.json({ error: "invalid payload", details: flattenError(parsed.error) }, { status: 400 })
  }

  const response = await applyBotAckCursors(db, botUserId, parsed.data.cursors)
  return NextResponse.json(response)
})
