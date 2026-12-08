import { withAuth } from "@/lib/middleware/auth-policy"
import { BUSINESS_SCHEMA_VERSION, CommunityInvitesReadSchema } from "@alook/shared"
import { readCommunityResourceBundle } from "@/lib/community/server/attention-resources.server"
import { writeCommunityContractJSON } from "@/lib/community/server/read-contract.server"
import { humanAuthPolicy } from "@/lib/middleware/auth"
import { writeJSON, writeError } from "@/lib/middleware/helpers"
import { withIdempotency } from "@/lib/middleware/idempotency"
import { getDb, getPrimaryDb } from "@/lib/db"
import {
  queries,
  MIN_INVITE_MAX_USES,
  MAX_INVITE_MAX_USES,
  MAX_INVITE_EXPIRY_DAYS,
  MAX_ACTIVE_INVITES_PER_SERVER,
  WS_EVENTS,
} from "@alook/shared"
import type { CommunityInviteCreate } from "@alook/shared"
import { fanOutToServerMembers } from "@/lib/community/server/fanout.server"
import { requireServerMember } from "@/lib/community/server/permissions.server"

export const GET = withAuth(humanAuthPolicy, async (_req, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("server id is required", 400)

  const db = getDb(ctx.env.DB)
  // Any member can see the invite list.
  const auth = await requireServerMember(db, serverId, ctx.userId)
  if (!auth.ok) return writeError(auth.error, auth.status)

  const rows = await queries.communityInvite.listServerInvites(db, serverId)
  const invites = rows.map(row => ({ id: row.id, token: row.token, maxUses: row.maxUses, uses: row.uses, expiresAt: row.expiresAt, createdAt: row.createdAt, creatorId: row.creatorId }))
  const resources = await readCommunityResourceBundle(db, ctx.userId, { channelIds: [], serverIds: [serverId], profileIds: [...new Set(invites.flatMap(row => row.creatorId === null ? [] : [row.creatorId]))] })
  return writeCommunityContractJSON(CommunityInvitesReadSchema.parse({ contractVersion: BUSINESS_SCHEMA_VERSION, serverId, invites, resources }))
})

export const POST = withAuth(humanAuthPolicy, async (req, ctx) => {
  const serverId = ctx.params?.id
  if (!serverId) return writeError("server id is required", 400)

  return withIdempotency(
    req,
    {
      resolveDb: () => getPrimaryDb(ctx.env.DB),
      userId: ctx.userId,
      routeScope: `/api/community/servers/${serverId}/invites`,
    },
    async () => {
      const db = getPrimaryDb(ctx.env.DB)
      // Any member can create an invite. Growth is bounded by
      // MAX_ACTIVE_INVITES_PER_SERVER + expiry + maxUses, not by role.
      const auth = await requireServerMember(db, serverId, ctx.userId)
      if (!auth.ok) return writeError(auth.error, auth.status)

      let body: { maxUses?: number; expiresAt?: string } = {}
      try {
        body = await req.json()
      } catch {
        // empty body is fine — all fields are optional
      }

      if (body.maxUses !== undefined) {
        if (
          !Number.isInteger(body.maxUses) ||
          body.maxUses < MIN_INVITE_MAX_USES ||
          body.maxUses > MAX_INVITE_MAX_USES
        ) {
          return writeError(
            `maxUses must be an integer between ${MIN_INVITE_MAX_USES} and ${MAX_INVITE_MAX_USES}`,
            400,
          )
        }
      }
      if (body.expiresAt !== undefined) {
        if (typeof body.expiresAt !== "string") {
          return writeError("expiresAt must be an ISO date string", 400)
        }
        const expiry = new Date(body.expiresAt)
        const now = Date.now()
        const maxExpiry = now + MAX_INVITE_EXPIRY_DAYS * 24 * 60 * 60 * 1000
        const ts = expiry.getTime()
        if (Number.isNaN(ts) || ts <= now || ts > maxExpiry) {
          return writeError(
            `expiresAt must be a future ISO date within ${MAX_INVITE_EXPIRY_DAYS} days`,
            400,
          )
        }
      }

      const invite = await queries.communityInvite.createInvite(db, {
        serverId,
        createdBy: ctx.userId,
        maxUses: body.maxUses,
        expiresAt: body.expiresAt,
        maxActive: MAX_ACTIVE_INVITES_PER_SERVER,
      })
      if (!invite) {
        return writeError(
          `server has reached the active invite cap (${MAX_ACTIVE_INVITES_PER_SERVER}); revoke an existing invite first`,
          409,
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

      void fanOutToServerMembers(serverId, event)

      return writeJSON({ invite }, 201)
    },
  )
})
