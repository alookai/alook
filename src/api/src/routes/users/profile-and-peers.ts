import { BANNER_COLOR_REGEX, CACHE_REVALIDATE, canonicalCommunityUserImage, communityBotAvatarUrl, CommunitySelfProfileReadSchema, communityUserAvatarUrl, CommunityUserSearchReadSchema, createLogger, DEFAULT_USER_SEARCH_LIMIT, MAX_EMOJI_BYTES, MAX_PROFILE_ABOUT_LENGTH, MAX_SEARCH_LENGTH, MAX_SERVER_RAIL_REQUEST_BYTES, MAX_STATUS_TEXT_LENGTH, MIN_SEARCH_LENGTH, parseCommunitySelfProfileRead, parseCommunityUserCardRead, parseNameAndTag, projectCommunityUserFields, projectServerRailCommit, sanitizeCommunityName, serverRailCommitRequestSchema, validateCommunityName, WS_EVENTS } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { requireCommunityActor, requireHumanAuth } from "../../middleware/auth"
import { API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "../../services/attachment-media"
import { readCommunityResourceBundle } from "../../services/attention-resources"
import {
  cleanupAvatarCandidate,
  ensureAvatarAliasPresent,
  handleBotAvatarUpload,
  handleUserAvatarUpload,
  persistUploadedBotAvatar,
  resolveAvatarMediaKey,
  scheduleAvatarMediaReconciliation,
} from "../../services/avatar-media"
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
import { buildClearSessionDataCookies } from "../../services/session-auth"
import type { AppEnv } from "../../types"
import { makeFanoutDeps, tryGetExecutionCtx } from "../route-helpers"

const avatarReadLog = createLogger({ service: "api-community-user-avatar" })
const selfAvatarLog = createLogger({ service: "api-community-self-avatar" })
const PRIVATE_NO_STORE = "private, no-store"

function withExtraSetCookies(response: Response, cookies: readonly string[]): Response {
  if (cookies.length === 0) return response
  const next = new Response(response.body, response)
  for (const cookie of cookies) {
    next.headers.append("Set-Cookie", cookie)
  }
  return next
}

export const usersProfileAndPeersRoutes = new Hono<AppEnv>()
  .get("/search", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const q = c.req.query("q")?.trim()
    if (!q) return c.json({ error: "query parameter q is required" }, 400)
    if (q.length < MIN_SEARCH_LENGTH) {
      return c.json({ error: `query must be at least ${MIN_SEARCH_LENGTH} characters` }, 400)
    }
    if (q.length > MAX_SEARCH_LENGTH) {
      return c.json({ error: `query must be ≤ ${MAX_SEARCH_LENGTH} characters` }, 400)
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
  .get("/me/profile", requireCommunityActor({ allowWorkThreadMachine: true }), async (c) => {
    const db = getDb(c.env.DB)
    const userId = c.get("actor")!.userId
    const [profile, viewer] = await Promise.all([
      withD1Retry(() => queries.communityUserProfile.getProfile(db, userId), {
        route: "community/profile:self-profile",
      }),
      withD1Retry(() => queries.user.getUserSelf(db, userId), {
        route: "community/profile:self-user",
      }),
    ])
    if (!viewer) return c.json({ error: "profile not found" }, 404)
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
      }),
      200,
    )
  })
  .patch("/me/profile", requireCommunityActor(), async (c) => {
    const db = getPrimaryDb(c.env.DB)
    const actor = c.get("actor")!
    const userId = actor.userId

    let body: {
      name?: unknown
      aboutMe?: unknown
      bannerColor?: unknown
      statusEmoji?: unknown
      statusText?: unknown
    }
    try {
      body = (await c.req.raw.json()) as typeof body
    } catch {
      return c.json({ error: "invalid request body" }, 400)
    }

    if (actor.kind === "bot") {
      const forbidden = ["name", "bannerColor", "statusEmoji", "statusText"] as const
      if (forbidden.some((field) => body[field] !== undefined)) {
        return c.json({ error: "forbidden: bots may only update aboutMe" }, 403)
      }
    }

    if (
      body.aboutMe === undefined
      && body.bannerColor === undefined
      && body.name === undefined
      && body.statusEmoji === undefined
      && body.statusText === undefined
    ) {
      return c.json({ error: "no changes provided" }, 400)
    }

    let renamed = false
    if (body.name !== undefined && actor.kind === "human") {
      if (typeof body.name !== "string") return c.json({ error: "name must be a string" }, 400)
      const trimmed = body.name.trim()
      const nameCheck = validateCommunityName(trimmed)
      if (!nameCheck.ok) return c.json({ error: nameCheck.reason }, 400)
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
      if (typeof body.aboutMe !== "string") return c.json({ error: "aboutMe must be a string" }, 400)
      if (body.aboutMe.length > MAX_PROFILE_ABOUT_LENGTH) {
        return c.json({ error: `aboutMe must be ≤ ${MAX_PROFILE_ABOUT_LENGTH} characters` }, 400)
      }
      data.aboutMe = body.aboutMe
    }
    if (body.bannerColor !== undefined) {
      if (body.bannerColor !== null) {
        if (
          typeof body.bannerColor !== "string"
          || !BANNER_COLOR_REGEX.test(body.bannerColor.trim())
        ) {
          return c.json({ error: "bannerColor must be a hex color like #aabbcc" }, 400)
        }
        data.bannerColor = body.bannerColor.trim()
      } else {
        data.bannerColor = null
      }
    }
    if (body.statusEmoji !== undefined) {
      if (body.statusEmoji !== null) {
        if (typeof body.statusEmoji !== "string") {
          return c.json({ error: "statusEmoji must be a string" }, 400)
        }
        if (new TextEncoder().encode(body.statusEmoji).byteLength > MAX_EMOJI_BYTES) {
          return c.json({ error: `statusEmoji must be ≤ ${MAX_EMOJI_BYTES} bytes` }, 400)
        }
        data.statusEmoji = body.statusEmoji
      } else {
        data.statusEmoji = null
      }
    }
    if (body.statusText !== undefined) {
      if (body.statusText !== null) {
        if (typeof body.statusText !== "string") {
          return c.json({ error: "statusText must be a string" }, 400)
        }
        if (body.statusText.length > MAX_STATUS_TEXT_LENGTH) {
          return c.json({ error: `statusText must be ≤ ${MAX_STATUS_TEXT_LENGTH} characters` }, 400)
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

    if (actor.kind === "bot" && data.aboutMe !== undefined) {
      await queries.communityUserProfile.updateBotProfileAboutMe(db, userId, data.aboutMe)
    } else if (
      data.aboutMe !== undefined
      || data.bannerColor !== undefined
      || data.statusEmoji !== undefined
      || data.statusText !== undefined
    ) {
      await queries.communityUserProfile.updateProfile(db, userId, data)
    }

    const canonical = await queries.communityUserProfile.getPublicProfileForViewer(
      db,
      userId,
      userId,
    )
    if (!canonical) return c.json({ error: "user not found" }, 404)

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
      },
      userId,
    )
    const response = Response.json(payload, { status: 200 })
    if (renamed) {
      return withExtraSetCookies(response, buildClearSessionDataCookies(c.req.raw))
    }
    return response
  })
  .post("/me/avatar", requireCommunityActor(), async (c) => {
    const actor = c.get("actor")!
    const userId = actor.userId
    const db = getPrimaryDb(c.env.DB)
    const executionCtx = tryGetExecutionCtx(c)
    const fanoutDeps = makeFanoutDeps(c, db)

    if (actor.kind === "bot") {
      if (!(await queries.communityBot.getBotOwnedBy(db, userId, actor.ownerUserId))) {
        return c.json({ error: "bot not found" }, 404)
      }

      const upload = await handleBotAvatarUpload(c.req.raw, c.env.COMMUNITY_MEDIA, userId)
      if (!upload.ok) return c.json({ error: upload.error }, upload.status)

      const persisted = await persistUploadedBotAvatar(db, c.env.COMMUNITY_MEDIA, {
        botId: userId,
        ownerId: actor.ownerUserId,
        objectKey: upload.key,
      })
      if (persisted.kind === "not_found") return c.json({ error: "bot not found" }, 404)
      if (persisted.kind === "failed") return c.json({ error: "internal error" }, 500)

      const subject = { kind: "bot" as const, id: userId }
      if (!(await ensureAvatarAliasPresent(db, c.env.COMMUNITY_MEDIA, subject))) {
        selfAvatarLog.warn("community_bot_avatar_alias_unavailable", { phase: "before_response" })
        return c.json({ error: "internal error" }, 500)
      }

      void scheduleAvatarMediaReconciliation(db, c.env.COMMUNITY_MEDIA, executionCtx, {
        subject,
        candidates: [persisted.previousObjectKey, persisted.avatarObjectKey],
      })
      const url = communityUserAvatarUrl(userId, persisted.avatarVersion)
      void fanOutIdentityUpdate(fanoutDeps, userId, url, persisted.avatarVersion, actor.ownerUserId)
      return c.json({ url, avatarVersion: persisted.avatarVersion }, 200)
    }

    const upload = await handleUserAvatarUpload(c.req.raw, c.env.COMMUNITY_MEDIA, userId)
    if (!upload.ok) return c.json({ error: upload.error }, upload.status)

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
      return c.json({ error: "user not found" }, 404)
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

    return withExtraSetCookies(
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
    const rawBody = await c.req.raw.text()
    if (new TextEncoder().encode(rawBody).byteLength > MAX_SERVER_RAIL_REQUEST_BYTES) {
      return c.json({ error: "request body too large" }, 413)
    }

    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(rawBody)
    } catch {
      return c.json({ error: "invalid request body" }, 400)
    }

    const request = serverRailCommitRequestSchema.safeParse(parsedBody)
    if (!request.success) return c.json({ error: "invalid server rail commands" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const snapshot = await queries.communityServerRail.readServerRailSnapshot(db, auth.userId)
    const projection = projectServerRailCommit(snapshot, request.data, () => generateApiId())
    if (!projection.ok) return c.json({ error: projection.error }, projection.status)

    await queries.communityServerRail.applyServerRailProjection(db, auth.userId, projection.value)
    await broadcastToUserSafe(makeFanoutDeps(c, db), auth.userId, {
      type: WS_EVENTS.SERVER_RAIL_CHANGED,
    })

    return c.json({ createdFolderIds: projection.value.createdFolderIds }, 200)
  })
  .get("/:userId/avatar", requireHumanAuth(), async (c) => {
    const userId = c.req.param("userId")
    if (!userId) return c.json({ error: "missing user id" }, 400)

    const state = await queries.user.getLiveUserAvatarState(getDb(c.env.DB), userId)
    if (!state) return c.json({ error: "not found" }, 404)
    const validImage =
      state.image === communityUserAvatarUrl(userId)
      || (state.isBot && state.image === communityBotAvatarUrl(userId))
    if (!validImage) return c.json({ error: "not found" }, 404)

    const resolved = resolveAvatarMediaKey(
      { kind: state.isBot ? "bot" : "human", id: userId },
      state,
    )
    if (resolved.kind === "invalid") {
      avatarReadLog.warn("community_user_avatar_state_inconsistent", { stateKind: "invalid_pair" })
      return c.json({ error: "not found" }, 404)
    }

    const searchParams = new URL(c.req.raw.url).searchParams
    if (resolved.kind === "versioned") {
      if (searchParams.get("v") !== String(resolved.version)) {
        return new Response(null, {
          status: 307,
          headers: {
            Location: communityUserAvatarUrl(userId, resolved.version),
            "Cache-Control": PRIVATE_NO_STORE,
          },
        })
      }
    } else if (searchParams.has("v")) {
      return new Response(null, {
        status: 307,
        headers: {
          Location: communityUserAvatarUrl(userId),
          "Cache-Control": PRIVATE_NO_STORE,
        },
      })
    }

    const response = await getConditionalMediaResponse(c.env.COMMUNITY_MEDIA, resolved.key, c.req.raw, {
      cacheControl:
        resolved.kind === "versioned" ? API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE : CACHE_REVALIDATE,
    })
    return response ?? c.json({ error: "not found" }, 404)
  })
  .get("/:userId/profile", requireHumanAuth(), async (c) => {
    const id = c.req.param("userId")
    if (!id) return c.json({ error: "missing user id" }, 400)
    const auth = c.get("humanAuth")!

    const db = getDb(c.env.DB)
    const profile = await queries.communityUserProfile.getPublicProfileForViewer(
      db,
      id,
      auth.userId,
    )
    if (!profile) return c.json({ error: "user not found" }, 404)

    const serverId = c.req.query("serverId")?.trim() || null
    const [viewerServerIds, targetServerIds] = await Promise.all([
      queries.communityMember.listMemberServerIds(db, auth.userId),
      queries.communityMember.listMemberServerIds(db, id),
    ])
    const viewerSet = new Set(viewerServerIds)
    const targetSet = new Set(targetServerIds)
    const mutualServers = targetServerIds.filter((sid) => viewerSet.has(sid)).length
    let isHiddenBot = false
    if (profile.identity.kind === "bot" && !profile.identity.ownedByViewer && profile.id !== auth.userId) {
      if (serverId && (!viewerSet.has(serverId) || !targetSet.has(serverId))) {
        // Fail closed when caller or target is not a member of the requested serverId!
        isHiddenBot = true
      } else {
        const hiddenBotIds = await queries.communityUserProfile.resolveHiddenBotIdsForViewer(
          db,
          auth.userId,
          [{ id: profile.id, isBot: true, ownerUserId: profile.identity.ownerProfile.id }],
          serverId ? { serverId, revealToOwner: true } : { revealToOwner: true, preloadedViewerServerIds: viewerServerIds },
        )
        isHiddenBot = hiddenBotIds.has(profile.id)
      }
    }
    const includeRuntime = c.req.raw.headers.get("x-alook-profile-runtime") === "1"
    const projected = projectCommunityUserFields({
      id: profile.id,
      isBot: profile.identity.kind === "bot",
      revealBot: profile.identity.kind === "bot" && !isHiddenBot,
      image: profile.image,
      avatarVersion: profile.avatarVersion,
      aboutMe: profile.aboutMe,
      bannerColor: profile.bannerColor,
      statusEmoji: profile.statusEmoji,
      statusText: profile.statusText,
    })
    const identity = projected.isBot && profile.identity.kind === "bot"
      ? !includeRuntime
        ? {
            kind: "bot" as const,
            ownerProfile: profile.identity.ownerProfile,
            ownedByViewer: profile.identity.ownedByViewer,
          }
        : profile.identity
      : ({ kind: "human" as const })

    return c.json(
      parseCommunityUserCardRead(
        {
          id: profile.id,
          name: profile.name,
          discriminator: profile.discriminator,
          image: projected.avatar,
          avatarVersion: profile.avatarVersion,
          aboutMe: projected.aboutMe,
          bannerColor: projected.bannerColor,
          mutualServers,
          statusEmoji: projected.statusEmoji,
          statusText: projected.statusText,
          ...identity,
        },
        id,
        auth.userId,
      ),
      200,
    )
  })
  .post("/:userId/block", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const targetId = c.req.param("userId")
    if (auth.user.isBot) return c.json({ error: "forbidden" }, 403)
    if (!targetId) return c.json({ error: "userId is required" }, 400)
    if (targetId === auth.userId) return c.json({ error: "cannot block yourself" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const target = await queries.user.getUserPublic(db, targetId)
    if (!target) return c.json({ error: "user not found" }, 404)

    const result = await queries.communityFriendship.block(db, {
      blockerId: auth.userId,
      targetId,
    })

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
    void broadcastDeliveriesSafe(makeFanoutDeps(c, db), deliveries)

    return c.json(result.row, 200)
  })
  .post("/:userId/unblock", requireHumanAuth(), async (c) => {
    const auth = c.get("humanAuth")!
    const targetId = c.req.param("userId")
    if (auth.user.isBot) return c.json({ error: "forbidden" }, 403)
    if (!targetId) return c.json({ error: "userId is required" }, 400)

    const db = getPrimaryDb(c.env.DB)
    const result = await queries.communityFriendship.unblock(db, {
      blockerId: auth.userId,
      targetId,
    })

    return c.json({ ok: true, removed: result ?? null }, 200)
  })
