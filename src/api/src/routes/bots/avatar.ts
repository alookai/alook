import { CACHE_REVALIDATE, communityBotAvatarUrl, communityUserAvatarUrl, createLogger } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { getActorEgress } from "../../services/actor-egress"
import { API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "../../services/attachment-media"
import {
  ensureAvatarAliasPresent,
  handleBotAvatarUpload,
  persistUploadedBotAvatar,
  resolveAvatarMediaKey,
  scheduleAvatarMediaReconciliation,
} from "../../services/avatar-media"
import { fanOutBotIdentityUpdate } from "../../services/bot-fanout"
import { getDb, getPrimaryDb } from "../../services/db"
import { getConditionalMediaResponse } from "../../services/r2-conditional-media"
import type { AppEnv } from "../../types"
import { makeFanoutDeps, tryGetExecutionCtx } from "../route-helpers"

const log = createLogger({ service: "api-community-bot-avatar-route" })
const PRIVATE_NO_STORE = "private, no-store"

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

    const resolved = resolveAvatarMediaKey({ kind: "bot", id: botId }, state)
    if (resolved.kind === "invalid") {
      log.warn("community_bot_avatar_state_inconsistent", { stateKind: "invalid_pair" })
      return c.json({ error: "not found" }, 404)
    }

    const requestedVersion = c.req.query("v")
    if (resolved.kind === "versioned") {
      if (requestedVersion !== String(resolved.version)) {
        return new Response(null, {
          status: 307,
          headers: {
            Location: communityUserAvatarUrl(botId, resolved.version),
            "Cache-Control": PRIVATE_NO_STORE,
          },
        })
      }
    } else if (requestedVersion !== undefined) {
      return new Response(null, {
        status: 307,
        headers: {
          Location: communityUserAvatarUrl(botId),
          "Cache-Control": PRIVATE_NO_STORE,
        },
      })
    }

    const response = await getConditionalMediaResponse(
      c.env.COMMUNITY_MEDIA,
      resolved.key,
      c.req.raw,
      {
        cacheControl:
          resolved.kind === "versioned" ? API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE : CACHE_REVALIDATE,
      },
    )
    return response ?? c.json({ error: "not found" }, 404)
  })
  .post("/:id/avatar", requireHumanAuth(), async (c) => {
    const authUser = c.get("humanAuth")!
    const botId = c.req.param("id")
    if (!botId) return c.json({ error: "missing bot id" }, 400)

    const db = getPrimaryDb(c.env.DB)
    if (!(await queries.communityBot.getBotOwnedBy(db, botId, authUser.userId))) {
      return c.json({ error: "bot not found" }, 404)
    }

    const upload = await handleBotAvatarUpload(c.req.raw, c.env.COMMUNITY_MEDIA, botId)
    if (!upload.ok) return c.json({ error: upload.error }, upload.status)

    const persisted = await persistUploadedBotAvatar(db, c.env.COMMUNITY_MEDIA, {
      botId,
      ownerId: authUser.userId,
      objectKey: upload.key,
    })
    if (persisted.kind === "not_found") return c.json({ error: "bot not found" }, 404)
    if (persisted.kind === "failed") return c.json({ error: "internal error" }, 500)

    if (!(await ensureAvatarAliasPresent(db, c.env.COMMUNITY_MEDIA, { kind: "bot", id: botId }))) {
      log.warn("community_bot_avatar_alias_unavailable", { phase: "before_response" })
      return c.json({ error: "internal error" }, 500)
    }
    void scheduleAvatarMediaReconciliation(
      db,
      c.env.COMMUNITY_MEDIA,
      tryGetExecutionCtx(c),
      {
        subject: { kind: "bot", id: botId },
        candidates: [persisted.previousObjectKey, persisted.avatarObjectKey],
      },
    )

    const url = communityUserAvatarUrl(botId, persisted.avatarVersion)
    void fanOutBotIdentityUpdate(
      makeFanoutDeps(c, db),
      botId,
      url,
      persisted.avatarVersion,
      authUser.userId,
    )
    return c.json({ url, avatarVersion: persisted.avatarVersion }, 200)
  })
