import { withAuth } from "@/lib/middleware/auth-policy"
import { getDb, getPrimaryDb } from "@/lib/db"
import { queries } from "@alook/shared"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON } from "@/lib/middleware/helpers"
import { createBotForUser } from "@/lib/community/server/create-bot.server"
import { readCommunityBots } from "@/lib/community/server/bots.server"

export const GET = withAuth(communityActorPolicy({ allowWorkThreadMachine: true }), async (_req, ctx) => {
  if (ctx.actor.kind === "human") return writeJSON(await readCommunityBots(getPrimaryDb(ctx.env.DB), ctx.actor.userId))
  const bots = await queries.communityBot.listBotsForOwner(getDb(ctx.env.DB), ctx.actor.ownerUserId)
  return writeJSON({ bots: bots.map((bot) => ({ id: bot.id, handle: `${bot.name}#${bot.discriminator}`, name: bot.name,
    machineId: bot.machineId, backendId: bot.runtime, model: bot.modelName, reasoningEffort: bot.reasoningEffort, isActive: bot.isActive, presence: bot.presence,
    ...(bot.modelObservation ? { modelObservation: bot.modelObservation } : {}) })) })
})

export const POST = withAuth(humanAuthPolicy, createBotForUser)
