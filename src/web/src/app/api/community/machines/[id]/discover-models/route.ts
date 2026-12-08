import { withAuth } from "@/lib/middleware/auth-policy"
import { communityActorPolicy } from "@/lib/middleware/community-actor"
import { discoverModels } from "@/lib/community/server/discover-models.server"

export const POST = withAuth(communityActorPolicy(), (req, ctx) => discoverModels(req, { ...ctx, kind: ctx.actor.kind, userId: ctx.actor.kind === "bot" ? ctx.actor.ownerUserId : ctx.actor.userId }))
