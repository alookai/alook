import { isChannelDefaultNotificationLevel, parseNameAndTag, type NotificationSettingResult } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { apiErrorResponse } from "./api-error"
import { requireMessageSurfaceAccess } from "./permissions"
import { resolveTargetErrorResponse, resolveTargetForMember } from "./resolve-ref"

const REF_PLACEHOLDER_ID = "resolve"

function parseServerTargetHandle(ref: string): string | null {
  if (!ref.startsWith("/")) return null
  const rest = ref.slice(1)
  if (!rest || rest.includes("/")) return null
  return parseNameAndTag(rest) ? rest : null
}

export async function resolveBotServerId(
  db: Database,
  userId: string,
  pathId: string,
  serverRef: string | null,
): Promise<{ ok: true; serverId: string; serverRef: string } | { ok: false; response: Response }> {
  if (pathId !== REF_PLACEHOLDER_ID) {
    return {
      ok: false,
      response: apiErrorResponse(403, "bot_server_handle_required", "bots must reference servers by handle"),
    }
  }
  if (!serverRef) {
    return {
      ok: false,
      response: apiErrorResponse(400, "missing_server_param", "missing server query param"),
    }
  }
  if (!parseNameAndTag(serverRef)) {
    return {
      ok: false,
      response: apiErrorResponse(400, "invalid_server_handle", "invalid server handle, expected name#0042"),
    }
  }
  const servers = await queries.communityServer.resolveServerByNameForMember(db, userId, serverRef)
  if (servers.length === 0) {
    return {
      ok: false,
      response: apiErrorResponse(404, "server_not_found", `server not found: ${serverRef}`),
    }
  }
  return { ok: true, serverId: servers[0]!.id, serverRef }
}

export async function resolveBotChannelId(
  db: Database,
  userId: string,
  pathId: string,
  ref: string | null,
): Promise<{ ok: true; channelId: string; ref: string } | { ok: false; response: Response }> {
  if (pathId !== REF_PLACEHOLDER_ID) {
    return {
      ok: false,
      response: apiErrorResponse(403, "bot_channel_ref_required", "bots must reference channels by ref"),
    }
  }
  if (!ref) {
    return {
      ok: false,
      response: apiErrorResponse(400, "missing_ref_param", "missing ref query param"),
    }
  }
  const resolved = await resolveTargetForMember(db, userId, ref)
  if ("error" in resolved) {
    return { ok: false, response: resolveTargetErrorResponse(resolved) }
  }
  return { ok: true, channelId: resolved.channelId, ref }
}

export async function buildServerNotificationSettingResult(
  db: Database,
  userId: string,
  target: string,
  serverId: string,
): Promise<NotificationSettingResult> {
  const lookup = await queries.communityNotificationEligibility.loadUserNotificationSettingLookup(
    db,
    userId,
    { includeServerDefaults: true },
  )
  const override = lookup.byServerId.get(serverId) ?? null
  const rawDefault = lookup.serverDefaultByServerId?.get(serverId)
  const serverDefault = rawDefault === "mentions" ? "mentions" : "all"
  return {
    target,
    scope: "server",
    override,
    effective: override ?? serverDefault,
    serverDefault,
  }
}

export async function buildChannelNotificationSettingResult(
  db: Database,
  userId: string,
  target: string,
  channel: {
    id: string
    serverId: string | null
    parentChannelId: string | null
    defaultNotificationLevel?: string | null
    type?: string | null
  },
): Promise<NotificationSettingResult> {
  const lookup = await queries.communityNotificationEligibility.loadUserNotificationSettingLookup(
    db,
    userId,
    { includeServerDefaults: true },
  )
  const override = lookup.byChannelId.get(channel.id) ?? null
  const effective = queries.communityNotificationEligibility.resolveEffectiveNotificationLevel(
    lookup,
    channel,
  )
  const channelDefault =
    (isChannelDefaultNotificationLevel(channel.defaultNotificationLevel)
      ? channel.defaultNotificationLevel
      : lookup.channelDefaultByChannelId?.get(channel.id))
    ?? (channel.parentChannelId
      ? lookup.channelDefaultByChannelId?.get(channel.parentChannelId)
      : undefined)
  const rawDefault = channel.serverId
    ? lookup.serverDefaultByServerId?.get(channel.serverId)
    : undefined
  const serverDefault = channel.serverId
    ? rawDefault === "mentions"
      ? "mentions"
      : "all"
    : undefined
  return {
    target,
    scope: "channel",
    override,
    effective,
    ...(channelDefault ? { channelDefault } : {}),
    ...(serverDefault ? { serverDefault } : {}),
  }
}

export async function resolveNotificationSettingByRef(
  db: Database,
  userId: string,
  ref: string,
): Promise<
  { ok: true; result: NotificationSettingResult } | { ok: false; response: Response }
> {
  const serverHandle = parseServerTargetHandle(ref)
  if (serverHandle) {
    const servers = await queries.communityServer.resolveServerByNameForMember(
      db,
      userId,
      serverHandle,
    )
    if (servers.length === 0) {
      return {
        ok: false,
        response: apiErrorResponse(404, "server_not_found", `server not found: ${serverHandle}`),
      }
    }
    const result = await buildServerNotificationSettingResult(db, userId, ref, servers[0]!.id)
    return { ok: true, result }
  }

  if (!ref.startsWith("/") || !ref.slice(1).includes("/")) {
    return {
      ok: false,
      response: apiErrorResponse(
        400,
        "invalid_target_ref",
        "invalid target ref, expected /<server#0042> or /<server#0042>/<channel>",
      ),
    }
  }

  const resolved = await resolveTargetForMember(db, userId, ref)
  if ("error" in resolved) {
    return { ok: false, response: resolveTargetErrorResponse(resolved) }
  }

  const auth = await requireMessageSurfaceAccess(db, resolved.channelId, userId)
  if (!auth.ok) {
    return {
      ok: false,
      response: apiErrorResponse(
        auth.status,
        auth.status === 404 ? "channel_not_found" : "not_allowed",
        auth.error,
      ),
    }
  }

  const result = await buildChannelNotificationSettingResult(db, userId, ref, auth.value.channel)
  return { ok: true, result }
}
