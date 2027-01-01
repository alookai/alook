import { BANNER_COLOR_REGEX, canonicalCommunityUserImage, communityBotAvatarUrl, CommunitySelfProfileReadSchema, communityUserAvatarUrl, CommunityUserSearchReadSchema, createLogger, DEFAULT_USER_SEARCH_LIMIT, MAX_EMOJI_BYTES, MAX_PROFILE_ABOUT_LENGTH, MAX_SEARCH_LENGTH, MAX_SERVER_RAIL_REQUEST_BYTES, MAX_STATUS_TEXT_LENGTH, MIN_SEARCH_LENGTH, parseCommunitySelfProfileRead, parseNameAndTag, projectServerRailCommit, readBoundedJsonRequest, sanitizeCommunityName, serverRailCommitRequestSchema, validateCommunityName, WS_EVENTS } from "@alook/shared"
import { isTransientD1Error, queries, withD1Retry } from "@alook/shared/db"
import { verifyPushAvatarSignature } from "@alook/shared/media-edge"
import { Hono, type MiddlewareHandler } from "hono"
import { apiError } from "../../middleware/api-error"
import { appendCookiesToResponse, requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { getActorEgress } from "../../services/actor-egress"
import { readCommunityResourceBundle } from "../../services/attention-resources"
import {
  cleanupAvatarCandidate,
  ensureAvatarAliasPresent,
  handleUserAvatarUpload,
  resolveAvatarMediaDelivery,
  resolveAvatarMediaKey,
  scheduleAvatarMediaReconciliation,
  uploadAndPublishBotAvatar,
} from "../../services/avatar-media"
import { fanOutMaskedBotProfileToViewerIfHidden } from "../../services/bot-fanout"
import { pushBotEventToMachine } from "../../services/bot-push"
import type { ApiCommunityUserDelivery } from "../../services/broadcast"
import { getDb, getPrimaryDb } from "../../services/db"
import {
  broadcastDeliveriesSafe,
  broadcastToUserSafe,
  fanOutIdentityUpdate,
  fanOutProfileUpdate,
  fanOutStatusUpdate,
} from "../../services/fanout"
import { generateApiId } from "../../services/member-dto"
import { getConditionalMediaResponse } from "../../services/r2-conditional-media"
import { checkRateLimit } from "../../services/rate-limit"
import {
  buildClearSessionDataCookies,
  maybeBuildAnalyticsUidSetCookie,
} from "../../services/session-auth"
import type { AppEnv } from "../../types"
import { makeFanoutDeps, parseJsonBody, tryGetExecutionCtx } from "../route-helpers"

const avatarReadLog = createLogger({ service: "api-community-user-avatar" })
const selfAvatarLog = createLogger({ service: "api-community-self-avatar" })
const humanAuthMiddleware = requireHumanAuth()

function requireHumanOrSignedPushAvatarAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const exp = c.req.query("exp") ?? null
    const sig = c.req.query("sig") ?? null
    if (exp !== null || sig !== null) {
      const userId = c.req.param("userId") ?? ""
      const verified = verifyPushAvatarSignature(
        { userId, version: c.req.query("v") ?? null, exp, sig },
        c.env.MEDIA_SIGNING_SECRET,
      )
      if (!verified.ok) {
        return apiError(c, 401, "unauthorized", "unauthorized", undefined, {
          "Cache-Control": "private, no-store",
        })
      }
      await next()
      return
    }
    return humanAuthMiddleware(c, next)
  }
}

export const usersProfileAndPeersRoutes = new Hono<AppEnv>()
  .get("/search", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const q = c.req.query("q")?.trim()
    if (!q) return apiError(c, 400, "search_query_required", "query parameter q is required")
    if (q.length < MIN_SEARCH_LENGTH) {
      return apiError(
        c,
        400,
        "search_query_too_short",
        `query must be at least ${MIN_SEARCH_LENGTH} characters`,
        { min: MIN_SEARCH_LENGTH },
      )
    }
    if (q.length > MAX_SEARCH_LENGTH) {
      return apiError(
        c,
        400,
        "search_query_too_long",
        `query must be ≤ ${MAX_SEARCH_LENGTH} characters`,
        { max: MAX_SEARCH_LENGTH },
      )
    }

    const db = getDb(c.env.DB)
    const tagged = parseNameAndTag(q)
    const users = tagged
      ? await queries.user.searchUsersByName(db, tagged.name, {
          excludeUserId: auth.userId,
          discriminator: tagged.discriminator,
          limit: DEFAULT_USER_SEARCH_LIMIT,
        })
      : await queries.user.searchUsersByName(db, q, {
          excludeUserId: auth.userId,
          limit: DEFAULT_USER_SEARCH_LIMIT,
        })

    return c.json(
      CommunityUserSearchReadSchema.parse({
        users: users.map((u) => ({
          id: u.id,
          name: u.name,
          image: canonicalCommunityUserImage(u.id, u.image, u.avatarVersion),
          avatarVersion: u.avatarVersion,
          discriminator: u.discriminator,
        })),
      }),
      200,
    )
  })
  .get("/me/profile", requireCommunityActor(), async (c) => {
    const db = getDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId
    const isHuman = actor.kind === "human"
    const canBatch =
      typeof db.batch === "function"
      && typeof queries.communityBatchReads?.batchReadSelfProfile === "function"
    let profile: Awaited<ReturnType<typeof queries.communityUserProfile.getProfile>>
    let viewer: Awaited<ReturnType<typeof queries.user.getUserSelf>>
    let batchedPending: Awaited<ReturnType<typeof queries.productAnalytics.getPendingFirstHumanMessage>> = null
    if (canBatch) {
      let batched: Awaited<ReturnType<typeof queries.communityBatchReads.batchReadSelfProfile>>
      try {
        batched = await withD1Retry(
          () => queries.communityBatchReads.batchReadSelfProfile(db, userId, { includePendingFirstHumanMessage: isHuman }),
          { route: "community/profile:self-batch" },
        )
      } catch (err) {
        if (!isHuman || isTransientD1Error(err)) throw err
        batched = await withD1Retry(
          () => queries.communityBatchReads.batchReadSelfProfile(db, userId, { includePendingFirstHumanMessage: false }),
          { route: "community/profile:self-batch-fallback" },
        )
      }
      profile = batched.profile
      viewer = batched.viewer
      batchedPending = batched.pendingFirstHumanMessage
    } else {
      ;[profile, viewer] = await Promise.all([
        withD1Retry(() => queries.communityUserProfile.getProfile(db, userId), {
          route: "community/profile:self-profile",
        }),
        withD1Retry(() => queries.user.getUserSelf(db, userId), {
          route: "community/profile:self-user",
        }),
      ])
    }
    if (!viewer) return apiError(c, 404, "profile_not_found", "profile not found")
    const createdMs = Date.parse(viewer.createdAt)
    let pendingFirstHumanMessage: Awaited<ReturnType<typeof queries.productAnalytics.getPendingFirstHumanMessage>> = null
    if (isHuman && Number.isFinite(createdMs) && Date.now() - createdMs <= 30 * 24 * 60 * 60 * 1000) {
      if (canBatch) {
        pendingFirstHumanMessage = batchedPending
      } else {
        try {
          pendingFirstHumanMessage = await queries.productAnalytics.getPendingFirstHumanMessage(db, userId)
        } catch {}
      }
    }
    if (actor.kind === "human") {
      try {
        const analyticsCookie = await maybeBuildAnalyticsUidSetCookie(c.req.raw, {
          userId,
          secret: c.env.BETTER_AUTH_SECRET,
        })
        if (analyticsCookie) {
          c.header("Set-Cookie", analyticsCookie, { append: true })
        }
      } catch {}
    }
    return c.json(
      CommunitySelfProfileReadSchema.parse({
        id: viewer.id,
        name: viewer.name,
        aboutMe: profile?.aboutMe ?? "",
        avatar: canonicalCommunityUserImage(viewer.id, viewer.image, viewer.avatarVersion),
        avatarVersion: viewer.avatarVersion,
        bannerColor: profile?.bannerColor ?? null,
        discriminator: viewer.discriminator,
        statusEmoji: profile?.statusEmoji ?? null,
        statusText: profile?.statusText ?? null,
        ...(isHuman ? { notifyBotMemoryUpdates: profile?.notifyBotMemoryUpdates !== 0 } : {}),
        ...(pendingFirstHumanMessage ? { pendingFirstHumanMessage: pendingFirstHumanMessage.entrySource } : {}),
      }),
      200,
    )
  })
  .patch("/me/profile", requireCommunityActor(), async (c) => {
    const db = getPrimaryDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId

    const [body, bodyErr] = await parseJsonBody<{
      name?: unknown
      aboutMe?: unknown
      bannerColor?: unknown
      statusEmoji?: unknown
      statusText?: unknown
    }>(c.req.raw)
    if (bodyErr) return bodyErr

    if (actor.kind === "bot") {
      const forbidden = ["name", "bannerColor", "statusEmoji", "statusText"] as const
      if (forbidden.some((field) => body[field] !== undefined)) {
        return apiError(
          c,
          403,
          "bot_profile_fields_forbidden",
          "forbidden: bots may only update aboutMe",
        )
      }
    }

    if (
      body.aboutMe === undefined
      && body.bannerColor === undefined
      && body.name === undefined
      && body.statusEmoji === undefined
      && body.statusText === undefined
    ) {
      return apiError(c, 400, "profile_no_changes", "no changes provided")
    }

    let renamed = false
    if (body.name !== undefined && actor.kind === "human") {
      if (typeof body.name !== "string") {
        return apiError(c, 400, "profile_name_invalid", "name must be a string")
      }
      const trimmed = body.name.trim()
      const nameCheck = validateCommunityName(trimmed)
      if (!nameCheck.ok) return apiError(c, 400, "profile_name_invalid", nameCheck.reason)
      await queries.user.updateUser(db, userId, { name: sanitizeCommunityName(trimmed) })
      renamed = true
    }

    const data: {
      aboutMe?: string
      bannerColor?: string | null
      statusEmoji?: string | null
      statusText?: string | null
    } = {}
    if (body.aboutMe !== undefined) {
      if (typeof body.aboutMe !== "string") {
        return apiError(c, 400, "profile_about_invalid", "aboutMe must be a string")
      }
      if (body.aboutMe.length > MAX_PROFILE_ABOUT_LENGTH) {
        return apiError(
          c,
          400,
          "profile_about_too_long",
          `aboutMe must be ≤ ${MAX_PROFILE_ABOUT_LENGTH} characters`,
          { max: MAX_PROFILE_ABOUT_LENGTH },
        )
      }
      data.aboutMe = body.aboutMe
    }
    if (body.bannerColor !== undefined) {
      if (body.bannerColor !== null) {
        if (
          typeof body.bannerColor !== "string"
          || !BANNER_COLOR_REGEX.test(body.bannerColor.trim())
        ) {
          return apiError(
            c,
            400,
            "profile_banner_color_invalid",
            "bannerColor must be a hex color like #aabbcc",
          )
        }
        data.bannerColor = body.bannerColor.trim()
      } else {
        data.bannerColor = null
      }
    }
    if (body.statusEmoji !== undefined) {
      if (body.statusEmoji !== null) {
        if (typeof body.statusEmoji !== "string") {
          return apiError(c, 400, "profile_status_emoji_invalid", "statusEmoji must be a string")
        }
        if (new TextEncoder().encode(body.statusEmoji).byteLength > MAX_EMOJI_BYTES) {
          return apiError(
            c,
            400,
            "profile_status_emoji_too_long",
            `statusEmoji must be ≤ ${MAX_EMOJI_BYTES} bytes`,
          )
        }
        data.statusEmoji = body.statusEmoji
      } else {
        data.statusEmoji = null
      }
    }
    if (body.statusText !== undefined) {
      if (body.statusText !== null) {
        if (typeof body.statusText !== "string") {
          return apiError(c, 400, "profile_status_text_invalid", "statusText must be a string")
        }
        if (body.statusText.length > MAX_STATUS_TEXT_LENGTH) {
          return apiError(
            c,
            400,
            "profile_status_text_too_long",
            `statusText must be ≤ ${MAX_STATUS_TEXT_LENGTH} characters`,
            { max: MAX_STATUS_TEXT_LENGTH },
          )
        }
        data.statusText = body.statusText
      } else {
        data.statusText = null
      }
    }

    let botPushTarget: {
      machineId: string
      ownerName: string
      ownerDiscriminator: string
    } | null = null

    if (actor.kind === "bot" && data.aboutMe !== undefined) {
      const botBinding = await queries.communityBot.getBotBindingWithOwner(db, userId)
      if (botBinding?.isActive && botBinding.machineId) {
        const botOwner = await queries.user.getUserPublic(db, botBinding.ownerUserId)
        if (!botOwner) {
          return c.json(
            {
              error:
                "bot owner not resolvable — refusing to push a bot update with unresolved ownership",
            },
            500,
          )
        }
        botPushTarget = {
          machineId: botBinding.machineId,
          ownerName: botOwner.name,
          ownerDiscriminator: botOwner.discriminator,
        }
      }
    }

    let updatedProfile: Awaited<ReturnType<typeof queries.communityUserProfile.updateProfile>> | undefined
    let didUpdateHumanProfile = false
    if (actor.kind === "bot" && data.aboutMe !== undefined) {
      await queries.communityUserProfile.updateBotProfileAboutMe(db, userId, data.aboutMe)
    } else if (
      data.aboutMe !== undefined
      || data.bannerColor !== undefined
      || data.statusEmoji !== undefined
      || data.statusText !== undefined
    ) {
      updatedProfile = await queries.communityUserProfile.updateProfile(db, userId, data)
      didUpdateHumanProfile = true
    }

    const canonical = await queries.communityUserProfile.getPublicProfileForViewer(
      db,
      userId,
      userId,
    )
    if (!canonical) return apiError(c, 404, "user_not_found", "user not found")

    const fanoutDeps = makeFanoutDeps(c, db)
    if (data.statusEmoji !== undefined || data.statusText !== undefined) {
      await fanOutStatusUpdate(
        fanoutDeps,
        userId,
        canonical.statusEmoji,
        canonical.statusText,
        actor.kind === "bot" ? actor.ownerUserId : null,
      )
    }
    if (body.name !== undefined || data.aboutMe !== undefined || data.bannerColor !== undefined) {
      await fanOutProfileUpdate(fanoutDeps, canonical)
    }
    if (botPushTarget) {
      await pushBotEventToMachine(c.env, botPushTarget.machineId, {
        type: "bot:updated",
        botId: userId,
        name: canonical.name,
        discriminator: canonical.discriminator,
        description: canonical.aboutMe || undefined,
        ownerName: botPushTarget.ownerName,
        ownerDiscriminator: botPushTarget.ownerDiscriminator,
      })
    }

    const notifyBotMemoryUpdates = actor.kind === "human"
      ? didUpdateHumanProfile
        ? updatedProfile?.notifyBotMemoryUpdates !== 0
        : await queries.communityUserProfile.getNotifyBotMemoryUpdates(db, userId)
      : undefined

    const payload = parseCommunitySelfProfileRead(
      {
        id: canonical.id,
        name: canonical.name,
        discriminator: canonical.discriminator,
        avatar: canonicalCommunityUserImage(
          canonical.id,
          canonical.image,
          canonical.avatarVersion,
        ),
        avatarVersion: canonical.avatarVersion,
        aboutMe: canonical.aboutMe,
        bannerColor: canonical.bannerColor,
        statusEmoji: canonical.statusEmoji,
        statusText: canonical.statusText,
        ...(notifyBotMemoryUpdates !== undefined ? { notifyBotMemoryUpdates } : {}),
      },
      userId,
    )
    const response = Response.json(payload, { status: 200 })
    if (renamed) {
      return appendCookiesToResponse(response, buildClearSessionDataCookies(c.req.raw))
    }
    return response
  })
  .post("/me/avatar", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const ownerRateKey = actor.kind === "human" ? actor.userId : actor.ownerUserId
    const rate = await checkRateLimit(c.env, "community:upload", ownerRateKey)
    if (!rate.allowed) {
      return apiError(
        c,
        429,
        "rate_limited",
        "Upload limit reached. Try again shortly.",
        undefined,
        { "Retry-After": String(rate.retryAfterSec) },
      )
    }
    const userId = actor.userId
    const db = getPrimaryDb(c.env.DB)
    const executionCtx = tryGetExecutionCtx(c)
    const fanoutDeps = makeFanoutDeps(c, db)

    if (actor.kind === "bot") {
      return uploadAndPublishBotAvatar(c.req.raw, db, c.env.COMMUNITY_MEDIA, executionCtx, {
        botId: userId,
        ownerId: actor.ownerUserId,
        onAliasUnavailable: () => {
          selfAvatarLog.warn("community_bot_avatar_alias_unavailable", { phase: "before_response" })
        },
        onPublished: (url, avatarVersion) => {
          void fanOutIdentityUpdate(fanoutDeps, userId, url, avatarVersion, actor.ownerUserId)
        },
      })
    }

    const upload = await handleUserAvatarUpload(c.req.raw, c.env.COMMUNITY_MEDIA, userId)
    if (!upload.ok) {
      return apiError(c, upload.status, "avatar_upload_invalid", upload.error)
    }

    let published: Awaited<ReturnType<typeof queries.user.publishHumanAvatar>>
    try {
      published = await queries.user.publishHumanAvatar(db, userId, {
        objectKey: upload.key,
        stableUrl: communityUserAvatarUrl(userId),
      })
    } catch (error) {
      try {
        const current = await queries.user.getLiveHumanAvatarState(db, userId)
        if (current?.avatarObjectKey === upload.key && current.avatarVersion > 0) {
          published = { previous: current, current }
        } else {
          await cleanupAvatarCandidate(
            db,
            c.env.COMMUNITY_MEDIA,
            { kind: "human", id: userId },
            upload.key,
          )
          selfAvatarLog.warn("community_user_avatar_publish_failed", {
            phase: "unknown_noncurrent",
            errorCategory: error instanceof Error ? error.name : "NonError",
          })
          return c.json({ error: "internal error" }, 500)
        }
      } catch (verificationError) {
        selfAvatarLog.warn("community_user_avatar_publish_verification_failed", {
          phase: "unknown_commit",
          persistErrorCategory: error instanceof Error ? error.name : "NonError",
          verificationErrorCategory:
            verificationError instanceof Error ? verificationError.name : "NonError",
        })
        return c.json({ error: "internal error" }, 500)
      }
    }

    if (!published) {
      await cleanupAvatarCandidate(
        db,
        c.env.COMMUNITY_MEDIA,
        { kind: "human", id: userId },
        upload.key,
      )
      return apiError(c, 404, "user_not_found", "user not found")
    }

    const subject = { kind: "human" as const, id: userId }
    if (!(await ensureAvatarAliasPresent(db, c.env.COMMUNITY_MEDIA, subject))) {
      selfAvatarLog.warn("community_user_avatar_alias_unavailable", { phase: "before_response" })
      return c.json({ error: "internal error" }, 500)
    }

    const avatarVersion = published.current.avatarVersion
    const url = communityUserAvatarUrl(userId, avatarVersion)
    void scheduleAvatarMediaReconciliation(db, c.env.COMMUNITY_MEDIA, executionCtx, {
      subject,
      candidates: [published.previous.avatarObjectKey, upload.key],
    })
    void fanOutIdentityUpdate(fanoutDeps, userId, url, avatarVersion)

    return appendCookiesToResponse(
      Response.json({ url, avatarVersion }, { status: 200 }),
      buildClearSessionDataCookies(c.req.raw),
    )
  })
  .get("/me/channel-directory", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getDb(c.env.DB)
    const directory = await queries.communityChannel.listChannelRefDirectoryForUser(
      db,
      auth.userId,
    )
    const resources = await readCommunityResourceBundle(db, auth.userId, {
      serverIds: directory.map((row) => row.id),
      channelIds: directory.flatMap((row) => row.channels.map((channel) => channel.id)),
    })
    return c.json({ directory, resources }, 200)
  })
  .get("/me/server-folders", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const db = getDb(c.env.DB)
    return c.json(await queries.communityServerFolder.listFolders(db, auth.userId), 200)
  })
  .patch("/me/server-rail", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const raw = await readBoundedJsonRequest(c.req.raw, MAX_SERVER_RAIL_REQUEST_BYTES)
    if (!raw.ok) {
      return raw.reason === "oversized"
        ? apiError(c, 413, "request_body_too_large", "request body too large")
        : apiError(c, 400, "invalid_request_body", "invalid request body")
    }

    const request = serverRailCommitRequestSchema.safeParse(raw.value)
    if (!request.success) {
      return apiError(c, 400, "invalid_server_rail_commands", "invalid server rail commands")
    }

    const db = getPrimaryDb(c.env.DB)
    const snapshot = await queries.communityServerRail.readServerRailSnapshot(db, auth.userId)
    const projection = projectServerRailCommit(snapshot, request.data, () => generateApiId())
    if (!projection.ok) {
      const code = projection.status === 404 ? "server_rail_not_found" : "server_rail_invalid"
      return apiError(c, projection.status, code, projection.error)
    }

    await queries.communityServerRail.applyServerRailProjection(db, auth.userId, projection.value)
    await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
      type: WS_EVENTS.SERVER_RAIL_CHANGED,
    })

    return c.json({ createdFolderIds: projection.value.createdFolderIds }, 200)
  })
  .get("/:userId/avatar", requireHumanOrSignedPushAvatarAuth(), async (c) => {
    const userId = c.req.param("userId")
    if (!userId) return apiError(c, 400, "missing_user_id", "missing user id")

    const isSignedPush = c.req.query("exp") !== undefined || c.req.query("sig") !== undefined
    const state = await queries.user.getLiveUserAvatarState(getDb(c.env.DB), userId)
    if (!state) return apiError(c, 404, "avatar_not_found", "not found")
    const normalizedImage = state.image?.split("?", 1)[0] ?? null
    const validImage =
      normalizedImage === communityUserAvatarUrl(userId)
      || (state.isBot && normalizedImage === communityBotAvatarUrl(userId))
    if (!validImage) return apiError(c, 404, "avatar_not_found", "not found")

    if (isSignedPush) {
      const resolved = resolveAvatarMediaKey(
        { kind: state.isBot ? "bot" : "human", id: userId },
        state,
      )
      if (resolved.kind === "invalid") {
        avatarReadLog.warn("community_user_avatar_state_inconsistent", { stateKind: "invalid_pair" })
        return apiError(c, 404, "avatar_not_found", "not found", undefined, {
          "Cache-Control": "private, no-store",
        })
      }
      const response = await getConditionalMediaResponse(
        c.env.COMMUNITY_MEDIA,
        resolved.key,
        c.req.raw,
        { cacheControl: "private, no-store" },
      )
      return (
        response
        ?? apiError(c, 404, "avatar_not_found", "not found", undefined, {
          "Cache-Control": "private, no-store",
        })
      )
    }

    const delivery = resolveAvatarMediaDelivery(
      c.req.raw,
      { kind: state.isBot ? "bot" : "human", id: userId },
      state,
      () => {
        avatarReadLog.warn("community_user_avatar_state_inconsistent", { stateKind: "invalid_pair" })
      },
    )
    if (delivery.kind === "response") return delivery.response
    const response = await getConditionalMediaResponse(
      c.env.COMMUNITY_MEDIA,
      delivery.key,
      c.req.raw,
      { cacheControl: delivery.cacheControl },
    )
    return response ?? apiError(c, 404, "avatar_not_found", "not found")
  })
  .get("/:userId/profile", requireHumanAuth(), async (c) => {
    const id = c.req.param("userId")
    if (!id) return apiError(c, 400, "missing_user_id", "missing user id")
    const auth = c.get("humanAuth")!

    const db = getDb(c.env.DB)
    const canBatch =
      typeof db.batch === "function"
      && typeof queries.communityUserProfile?.getPublicProfileCardInputs === "function"
    let profile: Awaited<ReturnType<typeof queries.communityUserProfile.getPublicProfileForViewer>>
    let preloadedServerIds: { viewerServerIds: string[]; targetServerIds: string[] } | undefined
    if (canBatch) {
      const batched = await queries.communityUserProfile.getPublicProfileCardInputs(
        db,
        id,
        auth.userId,
      )
      profile = batched.profile
      preloadedServerIds = {
        viewerServerIds: batched.viewerServerIds,
        targetServerIds: batched.targetServerIds,
      }
    } else {
      profile = await queries.communityUserProfile.getPublicProfileForViewer(db, id, auth.userId)
    }
    if (!profile) return apiError(c, 404, "user_not_found", "user not found")

    const serverId = c.req.query("serverId")?.trim() || null
    const includeRuntime = c.req.raw.headers.get("x-alook-profile-runtime") === "1"
    const card = await getActorEgress(c, db, auth.userId).projectUserCard(profile, {
      serverId,
      includeRuntime,
      preloadedServerIds,
    })
    return c.json(card, 200)
  })
  .post("/:userId/block", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const targetId = c.req.param("userId")
    if (auth.user.isBot) return apiError(c, 403, "forbidden", "forbidden")
    if (!targetId) return apiError(c, 400, "missing_user_id", "userId is required")
    if (targetId === auth.userId) {
      return apiError(c, 400, "cannot_block_self", "cannot block yourself")
    }

    const db = getPrimaryDb(c.env.DB)
    const target = await queries.user.getUserInternal(db, targetId)
    if (!target || target.deletedAt !== null) {
      return apiError(c, 404, "user_not_found", "user not found")
    }

    const result = await queries.communityFriendship.block(db, {
      blockerId: auth.userId,
      targetId,
    })

    const fanoutDeps = makeFanoutDeps(c, db)
    const deliveries: ApiCommunityUserDelivery[] = [
      { userId: targetId, event: { type: WS_EVENTS.FRIEND_BLOCK, userId: auth.userId } },
      {
        userId: auth.userId,
        event: { type: WS_EVENTS.FRIEND_BLOCK, userId: targetId, blockedByViewer: true },
      },
      ...(result.removedFriendshipId
        ? [
            {
              userId: targetId,
              event: {
                type: WS_EVENTS.FRIEND_REMOVE,
                friendshipId: result.removedFriendshipId,
              },
            },
          ]
        : []),
      ...result.broadcasts.map((b) => ({ userId: b.userId, event: b.event })),
    ]
    void broadcastDeliveriesSafe(fanoutDeps, deliveries)
    if (
      result.removedFriendshipId !== null
      && target.isBot === true
      && target.ownerUserId !== auth.userId
    ) {
      void fanOutMaskedBotProfileToViewerIfHidden(fanoutDeps, auth.userId, target)
    }

    return c.json(result.row, 200)
  })
  .post("/:userId/unblock", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const targetId = c.req.param("userId")
    if (auth.user.isBot) return apiError(c, 403, "forbidden", "forbidden")
    if (!targetId) return apiError(c, 400, "missing_user_id", "userId is required")

    const db = getPrimaryDb(c.env.DB)
    const result = await queries.communityFriendship.unblock(db, {
      blockerId: auth.userId,
      targetId,
    })
    if (result) {
      const deliveries: ApiCommunityUserDelivery[] = [
        { userId: targetId, event: { type: WS_EVENTS.FRIEND_UNBLOCK, userId: auth.userId } },
        {
          userId: auth.userId,
          event: { type: WS_EVENTS.FRIEND_UNBLOCK, userId: targetId, unblockedByViewer: true },
        },
      ]
      void broadcastDeliveriesSafe(makeFanoutDeps(c, db), deliveries)
    }

    return c.json({ ok: true, removed: result ?? null }, 200)
  })
