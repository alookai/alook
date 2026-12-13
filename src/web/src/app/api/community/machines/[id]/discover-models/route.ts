import { withAuth } from "@/lib/middleware/auth-policy"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { discoverModels } from "@/lib/community/server/discover-models.server"

export const POST = withAuth(communityActorPolicy({ allowWorkThreadMachine: true }), (req, ctx) => discoverModels(req, { ...ctx, kind: ctx.actor.kind === "human" ? "human" : "bot", userId: ctx.actor.kind === "human" ? ctx.actor.userId : ctx.actor.ownerUserId }))
