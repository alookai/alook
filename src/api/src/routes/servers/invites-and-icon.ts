import { BUSINESS_SCHEMA_VERSION, canManageServer, CommunityInvitesReadSchema, createLogger, MAX_ACTIVE_INVITES_PER_SERVER, MAX_INVITE_EXPIRY_DAYS, MAX_INVITE_MAX_USES, MIN_INVITE_MAX_USES, readBoundedJsonRequest, WS_EVENTS, type CommunityInviteCreate } from "@alook/shared"
import { queries, withD1Retry } from "@alook/shared/db"
import { Hono } from "hono"
import { apiError } from "../../middleware/api-error"
import { requireHumanAuth } from "../../middleware/auth"
import { apiErrorResponse } from "../../services/api-error"
import { API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE } from "../../services/attachment-media"
import { readCommunityResourceBundle } from "../../services/attention-resources"
import { getDb, getPrimaryDb } from "../../services/db"
import { fanOutToServerAdminsAndCreator, fanOutToServerMembers } from "../../services/fanout"
import { withIdempotency } from "../../services/idempotency"
import { serverIconUrl } from "../../services/list-channels"
import {
  communityMediaCleanupErrorCategory,
  deleteCommunityMediaObjects,
  isOwnedServerIconKey,
  scheduleCommunityMediaCleanup,
} from "../../services/media-cleanup"
import {
  requireServerCapability,
  requireServerMember,
} from "../../services/permissions"
import { getConditionalMediaResponse } from "../../services/r2-conditional-media"
import { checkRateLimit } from "../../services/rate-limit"
import { handleServerIconUpload } from "../../services/server-icon-upload"
import type { AppEnv } from "../../types"
import { makeFanoutDeps, resolveServerAdminPrimary, tryGetExecutionCtx } from "../route-helpers"

const log = createLogger({ service: "api-community-server-icon" })
const INVITE_CREATE_BODY_MAX_BYTES = 4096

async function compensateServerIcon(
  bucket: Pick<R2Bucket, "delete">,
  serverId: string,
  iconKey: string,
): Promise<void> {
  try {
    await deleteCommunityMediaObjects(bucket, [iconKey])
  } catch (error) {
    log.warn("community_server_icon_cleanup_failed", {
      serverId,
      phase: "cas_compensation",
      keyCount: 1,
      errorCategory: communityMediaCleanupErrorCategory(error),
    })
  }
}

export const serverInvitesAndIconRoutes = new Hono<AppEnv>()
  .get("/:id/icon", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return apiError(c, 400, "invalid_request", "missing server id")

    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)
    const [auth, server] = await Promise.all([
      requireServerMember(db, serverId, authUser.userId),
      withD1Retry(() => queries.communityServer.getServer(db, serverId), {
        route: "community/servers/icon:get",
      }),
    ])
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)
    if (!server?.icon) return apiError(c, 404, "server_icon_not_found", "no icon")

    if (c.req.query("v") !== server.icon) {
      return new Response(null, {
        status: 307,
        headers: {
          Location: serverIconUrl(server)!,
          "Cache-Control": "private, no-store",
        },
      })
    }

    const response = await getConditionalMediaResponse(
      c.env.COMMUNITY_MEDIA,
      server.icon,
      c.req.raw,
      {
        cacheControl: API_ATTACHMENT_PRIVATE_IMMUTABLE_CACHE,
        includeContentTypeOn304: true,
      },
    )
    return response ?? apiError(c, 404, "server_icon_not_found", "not found")
  })
  .post("/:id/icon", requireHumanAuth(), async (c) => {
    const rate = await checkRateLimit(c.env, "community:upload", c.get("humanAuth")!.userId)
    if (!rate.allowed) {
      return apiErrorResponse(
        429,
        "rate_limited",
        "Upload limit reached. Try again shortly.",
        undefined,
        { "Retry-After": String(rate.retryAfterSec) },
      )
    }
    const [ctx, err] = await resolveServerAdminPrimary(c)
    if (err) return err
    const { serverId, db } = ctx

    const previousKey = (await queries.communityServer.getServer(db, serverId))?.icon ?? null
    const executionCtx = tryGetExecutionCtx(c)
    if (!executionCtx) {
      return c.json({ error: "internal error" }, 500)
    }

    const result = await handleServerIconUpload(c.req.raw, c.env.COMMUNITY_MEDIA, serverId)
    if (!result.ok) return c.json({ error: result.error }, result.status)

    const iconKey = result.key
    let updated
    try {
      updated = await queries.communityServer.updateServerIconIfCurrent(db, {
        serverId,
        expectedIcon: previousKey,
        nextIcon: iconKey,
      })
    } catch (error) {
      let live
      try {
        live = await queries.communityServer.getServer(db, serverId)
      } catch (verificationError) {
        log.warn("community_server_icon_cas_state_verification_failed", {
          serverId,
          phase: "cas_error_verification",
          objectState: "retained_unverified",
          errorCategory: communityMediaCleanupErrorCategory(verificationError),
        })
        throw error
      }
      if (live?.icon !== iconKey) {
        await compensateServerIcon(c.env.COMMUNITY_MEDIA, serverId, iconKey)
      }
      throw error
    }

    if (!updated) {
      let live
      try {
        live = await queries.communityServer.getServer(db, serverId)
      } catch (error) {
        log.warn("community_server_icon_cas_state_verification_failed", {
          serverId,
          phase: "cas_zero_verification",
          objectState: "retained_unverified",
          errorCategory: communityMediaCleanupErrorCategory(error),
        })
        return c.json({ error: "internal error" }, 500)
      }
      if (live?.icon !== iconKey) {
        await compensateServerIcon(c.env.COMMUNITY_MEDIA, serverId, iconKey)
      }
      if (!live) return apiError(c, 404, "server_not_found", "server not found")
      return apiError(c, 409, "server_icon_conflict", "server icon changed; retry")
    }

    if (previousKey && previousKey !== iconKey && isOwnedServerIconKey(previousKey, serverId)) {
      scheduleCommunityMediaCleanup(c.env.COMMUNITY_MEDIA, executionCtx, {
        db,
        keys: [previousKey],
        warning: {
          event: "community_server_icon_cleanup_failed",
          fields: { serverId, phase: "old_key_cleanup" },
        },
      })
    }

    const url = serverIconUrl({ id: serverId, icon: iconKey })!
    void fanOutToServerMembers(makeFanoutDeps(c, db), serverId, {
      type: WS_EVENTS.SERVER_UPDATE,
      serverId,
      changes: { icon: url },
    })
    return c.json({ url }, 200)
  })
  .get("/:id/invites", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return apiError(c, 400, "invalid_request", "server id is required")
    const authUser = c.get("humanAuth")!
    const db = getDb(c.env.DB)

    const auth = await requireServerCapability(db, serverId, authUser.userId, "server.create_invite")
    if (!auth.ok) return c.json({ error: auth.error }, auth.status)

    const rows = await withD1Retry(() => queries.communityInvite.listServerInvites(db, serverId), {
      route: "community/servers/invites:list",
    })
    const isAdmin = canManageServer(auth.value.member.role)
    const visibleRows = isAdmin ? rows : rows.filter((row) => row.creatorId === authUser.userId)
    const invites = visibleRows.map((row) => ({
      id: row.id,
      token: row.token,
      maxUses: row.maxUses,
      uses: row.uses,
      expiresAt: row.expiresAt,
      createdAt: row.createdAt,
      creatorId: row.creatorId,
    }))
    const resources = await readCommunityResourceBundle(db, authUser.userId, {
      channelIds: [],
      serverIds: [serverId],
      profileIds: [
        ...new Set(invites.flatMap((row) => (row.creatorId === null ? [] : [row.creatorId]))),
      ],
    })
    return c.json(
      CommunityInvitesReadSchema.parse({
        contractVersion: BUSINESS_SCHEMA_VERSION,
        serverId,
        invites,
        resources,
      }),
      200,
    )
  })
  .post("/:id/invites", requireHumanAuth(), async (c) => {
    const serverId = c.req.param("id")
    if (!serverId) return apiError(c, 400, "invalid_request", "server id is required")
    const authUser = c.get("humanAuth")!
    const rate = await checkRateLimit(c.env, "community:inviteCreate", authUser.userId)
    if (!rate.allowed) {
      return apiErrorResponse(
        429,
        "rate_limited",
        "Too many invite requests",
        undefined,
        { "Retry-After": String(rate.retryAfterSec) },
      )
    }

    return withIdempotency(
      c.req.raw,
      {
        resolveDb: () => getPrimaryDb(c.env.DB),
        userId: authUser.userId,
        routeScope: `/api/community/servers/${serverId}/invites`,
        maxBodyBytes: INVITE_CREATE_BODY_MAX_BYTES,
      },
      async () => {
        const db = getPrimaryDb(c.env.DB)
        const auth = await requireServerCapability(
          db,
          serverId,
          authUser.userId,
          "server.create_invite",
        )
        if (!auth.ok) return Response.json({ error: auth.error }, { status: auth.status })

        let body: { maxUses?: unknown; expiresAt?: unknown } = {}
        const raw = await readBoundedJsonRequest(c.req.raw, INVITE_CREATE_BODY_MAX_BYTES)
        if (!raw.ok) {
          if (raw.reason === "oversized") {
            return apiErrorResponse(413, "payload_too_large", "request body too large")
          }
        } else if (raw.value && typeof raw.value === "object" && !Array.isArray(raw.value)) {
          body = raw.value as { maxUses?: unknown; expiresAt?: unknown }
        }

        if (body.maxUses !== undefined) {
          if (
            typeof body.maxUses !== "number"
            || !Number.isInteger(body.maxUses)
            || body.maxUses < MIN_INVITE_MAX_USES
            || body.maxUses > MAX_INVITE_MAX_USES
          ) {
            return apiErrorResponse(
              400,
              "invite_invalid_max_uses",
              `maxUses must be an integer between ${MIN_INVITE_MAX_USES} and ${MAX_INVITE_MAX_USES}`,
              { min: MIN_INVITE_MAX_USES, max: MAX_INVITE_MAX_USES },
            )
          }
        }
        if (body.expiresAt !== undefined) {
          if (typeof body.expiresAt !== "string") {
            return apiErrorResponse(
              400,
              "invite_invalid_expiry",
              "expiresAt must be an ISO date string",
            )
          }
          const expiry = new Date(body.expiresAt)
          const now = Date.now()
          const maxExpiry = now + MAX_INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000
          const ts = expiry.getTime()
          if (Number.isNaN(ts) || ts <= now || ts > maxExpiry) {
            return apiErrorResponse(
              400,
              "invite_expiry_out_of_range",
              `expiresAt must be a future ISO date within ${MAX_INVITE_EXPIRY_DAYS} days`,
              { maxDays: MAX_INVITE_EXPIRY_DAYS },
            )
          }
        }

        const invite = await queries.communityInvite.createInvite(db, {
          serverId,
          createdBy: authUser.userId,
          maxUses: body.maxUses as number | undefined,
          expiresAt: body.expiresAt as string | undefined,
          maxActive: MAX_ACTIVE_INVITES_PER_SERVER,
        })
        if (!invite) {
          const capMsg =
            `server has reached the active invite cap (${MAX_ACTIVE_INVITES_PER_SERVER});`
            + " revoke an existing invite first"
          return apiErrorResponse(
            409,
            "server_invite_limit_reached",
            capMsg,
            { max: MAX_ACTIVE_INVITES_PER_SERVER },
          )
        }

        const event: CommunityInviteCreate = {
          type: WS_EVENTS.INVITE_CREATE,
          serverId,
          invite: {
            id: invite.id,
            token: invite.token,
            maxUses: invite.maxUses,
            uses: invite.uses,
            expiresAt: invite.expiresAt,
            createdAt: invite.createdAt,
          },
        }
        void fanOutToServerAdminsAndCreator(makeFanoutDeps(c, db), serverId, authUser.userId, event)

        return Response.json({ invite }, { status: 201 })
      },
    )
  })
