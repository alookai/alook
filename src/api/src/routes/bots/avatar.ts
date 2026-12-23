import { communityBotAvatarUrl, communityUserAvatarUrl, createLogger } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getActorEgress } from "../../services/actor-egress"
import { resolveAvatarMediaDelivery, uploadAndPublishBotAvatar } from "../../services/avatar-media"
import { fanOutBotIdentityUpdate } from "../../services/bot-fanout"
import { getDb, getPrimaryDb } from "../../services/db"
import { getConditionalMediaResponse } from "../../services/r2-conditional-media"
import { checkRateLimit } from "../../services/rate-limit"
import type { AppEnv } from "../../types"
import { makeFanoutDeps, rateLimitExceededResponse, tryGetExecutionCtx } from "../route-helpers"

const log = createLogger({ service: "api-community-bot-avatar-route" })

export const botsAvatarRoutes = new Hono<AppEnv>()
  .get("/:id/avatar", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const botId = c.req.param("id")
    if (!botId) return c.json({ error: "missing bot id" }, 400)

    const db = getDb(c.env.DB)
    const state = await withD1Retry(() => queries.communityBot.getLiveBotAvatar(db, botId), {
      route: "community/bots/avatar:get",
    })
    if (
      !state
      || (state.image !== communityBotAvatarUrl(botId)
        && state.image !== communityUserAvatarUrl(botId))
    ) {
      return c.json({ error: "not found" }, 404)
    }
    const isHidden = await withD1Retry(
      () =>
        getActorEgress(c, db, authUser.userId).isBotHidden(
          { kind: "viewer", viewerId: authUser.userId },
          { id: botId, isBot: true, ownerUserId: state.ownerUserId },
        ),
      { route: "community/bots/avatar:visibility" },
    )
    if (isHidden) {
      return c.json({ error: "not found" }, 404)
    }

    const delivery = resolveAvatarMediaDelivery(
      c.req.raw,
      { kind: "bot", id: botId },
      state,
      () => {
        log.warn("community_bot_avatar_state_inconsistent", { stateKind: "invalid_pair" })
      },
    )
    if (delivery.kind === "response") return delivery.response
    const response = await getConditionalMediaResponse(
      c.env.COMMUNITY_MEDIA,
      delivery.key,
      c.req.raw,
      { cacheControl: delivery.cacheControl },
    )
    return response ?? c.json({ error: "not found" }, 404)
  })
  .post("/:id/avatar", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const botId = c.req.param("id")
    if (!botId) return c.json({ error: "missing bot id" }, 400)
    const rate = await checkRateLimit(c.env, "community:upload", authUser.userId)
    if (!rate.allowed) {
      return rateLimitExceededResponse(rate.retryAfterSec, "Upload limit reached. Try again shortly.")
    }

    const db = getPrimaryDb(c.env.DB)
    return uploadAndPublishBotAvatar(
      c.req.raw,
      db,
      c.env.COMMUNITY_MEDIA,
      tryGetExecutionCtx(c),
      {
        botId,
        ownerId: authUser.userId,
        onAliasUnavailable: () => {
          log.warn("community_bot_avatar_alias_unavailable", { phase: "before_response" })
        },
        onPublished: (url, avatarVersion) => {
          void fanOutBotIdentityUpdate(makeFanoutDeps(c, db), botId, url, avatarVersion, authUser.userId)
        },
      },
    )
  })
