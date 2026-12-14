import { CACHE_REVALIDATE, communityBotAvatarUrl, createLogger } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireHumanAuth } from "../../middleware/auth"
import { API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "../../services/attachment-media"
import {
  ensureAvatarAliasPresent,
  handleBotAvatarUpload,
  persistUploadedBotAvatar,
  scheduleAvatarMediaReconciliation,
} from "../../services/avatar-media"
import { fanOutBotIdentityUpdate } from "../../services/bot-fanout"
import { getDb, getPrimaryDb } from "../../services/db"
import { buildBotAvatarKey, isOwnedBotAvatarObjectKey } from "../../services/media-cleanup"
import { getConditionalMediaResponse } from "../../services/r2-conditional-media"
import type { AppEnv } from "../../types"
import { makeFanoutDeps, tryGetExecutionCtx } from "../route-helpers"

const log = createLogger({ service: "api-community-bot-avatar-route" })
const PRIVATE_NO_STORE = "private, no-store"

export const botsAvatarRoutes = new Hono<AppEnv>()
  .get("/:id/avatar", requireHumanAuth(), async (c) => {
    const botId = c.req.param("id")
    if (!botId) return c.json({ error: "missing bot id" }, 400)

    const db = getDb(c.env.DB)
    const state = await withD1Retry(() => queries.communityBot.getLiveBotAvatar(db, botId), {
      route: "community/bots/avatar:get",
    })
    if (!state || state.image !== communityBotAvatarUrl(botId)) {
      return c.json({ error: "not found" }, 404)
    }

    const legacy = state.avatarVersion === 0 && state.avatarObjectKey === null
    const versioned =
      state.avatarVersion > 0
      && state.avatarObjectKey !== null
      && isOwnedBotAvatarObjectKey(state.avatarObjectKey, botId)
    if (!legacy && !versioned) {
      log.warn("community_bot_avatar_state_inconsistent", { stateKind: "invalid_pair" })
      return c.json({ error: "not found" }, 404)
    }

    let key = buildBotAvatarKey(botId)
    let cacheControl = CACHE_REVALIDATE
    const requestedVersion = c.req.query("v")
    if (versioned) {
      if (requestedVersion !== String(state.avatarVersion)) {
        return new Response(null, {
          status: 307,
          headers: {
            Location: communityBotAvatarUrl(botId, state.avatarVersion),
            "Cache-Control": PRIVATE_NO_STORE,
          },
        })
      }
      key = state.avatarObjectKey!
      cacheControl = API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE
    } else if (requestedVersion !== undefined) {
      return new Response(null, {
        status: 307,
        headers: {
          Location: communityBotAvatarUrl(botId),
          "Cache-Control": PRIVATE_NO_STORE,
        },
      })
    }

    const response = await getConditionalMediaResponse(
      c.env.COMMUNITY_MEDIA,
      key,
      c.req.raw,
      { cacheControl },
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

    const url = communityBotAvatarUrl(botId, persisted.avatarVersion)
    void fanOutBotIdentityUpdate(
      makeFanoutDeps(c, db),
      botId,
      url,
      persisted.avatarVersion,
      authUser.userId,
    )
    return c.json({ url, avatarVersion: persisted.avatarVersion }, 200)
  })
