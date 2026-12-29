import {
  assertNever,
  canBotInheritServerCreate,
  formatAccessDeniedError,
  formatHandle,
  parseNameAndTag,
} from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import {
  requireMessageSurfaceAccess as baseSurfaceAccess,
  requireMessageSurfaceCommunicationAccess as baseSurfaceCommAccess,
} from "@alook/shared/community-permissions"
import { recordMediaEdgeTier } from "./member-dto"

export {
  annotateRestrictedPrivateChannelMembers,
  canCommunicateInServerChannel,
  evaluateKernelMessageSurfaceAccess,
  evaluatePrefetchedMessageSurfaceAccess,
  requireChannelAccess,
  requireChannelMember,
  requireDMAccess,
  requireNotBlocked,
  requireServerAdmin,
  requireServerCapabilities,
  requireServerCapability,
  requireServerMember,
  type MessageSurfaceAccess as ApiMessageSurfaceAccess,
  type PermissionResult as ApiPermissionResult,
} from "@alook/shared/community-permissions"

export async function resolveBotServerCreateTarget(
  db: Database,
  params: {
    serverId?: string
    serverHandle?: unknown
    botUserId: string
    ownerUserId: string | null | undefined
  },
): Promise<
  | { ok: true; serverId: string; serverHandle?: string; ownerRole: string | null }
  | { ok: false; status: 400 | 401 | 403 | 404; error: string }
> {
  if (!params.ownerUserId || params.ownerUserId === params.botUserId) {
    return { ok: false, status: 403, error: "admin permission required" }
  }
  if (params.serverId && params.serverHandle !== undefined) {
    return { ok: false, status: 400, error: "server and serverId are mutually exclusive" }
  }
  let serverId: string
  let serverHandle: string | undefined
  if (params.serverHandle !== undefined) {
    if (typeof params.serverHandle !== "string" || !params.serverHandle.trim()) {
      return { ok: false, status: 400, error: "server must be a server handle (name#0042)" }
    }
    const handle = params.serverHandle.trim()
    if (!parseNameAndTag(handle)) {
      return { ok: false, status: 400, error: "invalid server handle, expected name#0042" }
    }
    const servers = await queries.communityServer.resolveServerByNameForMember(
      db,
      params.botUserId,
      handle,
    )
    if (servers.length === 0) {
      return { ok: false, status: 404, error: `server not found: ${handle}` }
    }
    serverId = servers[0]!.id
    serverHandle = formatHandle(servers[0]!.name, servers[0]!.discriminator)
  } else if (typeof params.serverId === "string" && params.serverId) {
    serverId = params.serverId
  } else {
    return { ok: false, status: 400, error: "server is required" }
  }
  const ownerUserId = params.ownerUserId
  const [botMember, ownerMember] = await Promise.all([
    withD1Retry(() => queries.communityMember.getMember(db, serverId, params.botUserId), {
      route: "community/permissions:bot-create-bot-member",
    }),
    withD1Retry(() => queries.communityMember.getMember(db, serverId, ownerUserId), {
      route: "community/permissions:bot-create-owner-member",
    }),
  ])
  const check = canBotInheritServerCreate({
    botMemberRole: botMember?.role,
    botAccessMode: botMember?.botAccessMode,
    ownerRole: ownerMember?.role,
  })
  if (!check.ok) {
    switch (check.reason) {
      case "not_member":
        return { ok: false, status: 403, error: "not a member of this server" }
      case "server_read_only":
        return {
          ok: false,
          status: 403,
          error: formatAccessDeniedError(
            "server_read_only",
            "This bot is set to read-only in this server",
          ),
        }
      case "owner_not_admin":
        return { ok: false, status: 403, error: "admin permission required" }
      default:
        return assertNever(check.reason, "BotServerCreateDenyReason")
    }
  }
  return {
    ok: true,
    serverId,
    ...(serverHandle ? { serverHandle } : {}),
    ownerRole: ownerMember!.role,
  }
}

export const requireMessageSurfaceAccess: typeof baseSurfaceAccess = async (db, channelId, userId, options) => {
  const res = await baseSurfaceAccess(db, channelId, userId, options)
  if (res.ok) recordMediaEdgeTier(channelId, res.value)
  return res
}

export const requireMessageSurfaceCommunicationAccess: typeof baseSurfaceCommAccess = async (db, channelId, userId, options) => {
  const res = await baseSurfaceCommAccess(db, channelId, userId, options)
  if (res.ok) recordMediaEdgeTier(channelId, res.value)
  return res
}
