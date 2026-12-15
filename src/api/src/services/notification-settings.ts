import { isChannelDefaultNotificationLevel, parseNameAndTag, type NotificationSettingResult } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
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
      response: Response.json({ error: "bots must reference servers by handle" }, { status: 403 }),
    }
  }
  if (!serverRef) {
    return {
      ok: false,
      response: Response.json({ error: "missing server query param" }, { status: 400 }),
    }
  }
  if (!parseNameAndTag(serverRef)) {
    return {
      ok: false,
      response: Response.json(
        { error: "invalid server handle, expected name#0042" },
        { status: 400 },
      ),
    }
  }
  const servers = await queries.communityServer.resolveServerByNameForMember(db, userId, serverRef)
  if (servers.length === 0) {
    return {
      ok: false,
      response: Response.json({ error: `server not found: ${serverRef}` }, { status: 404 }),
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
      response: Response.json({ error: "bots must reference channels by ref" }, { status: 403 }),
    }
  }
  if (!ref) {
    return {
      ok: false,
      response: Response.json({ error: "missing ref query param" }, { status: 400 }),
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
    ?? (channel.type === "work_thread" ? "mentions" : undefined)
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
        response: Response.json({ error: `server not found: ${serverHandle}` }, { status: 404 }),
      }
    }
    const result = await buildServerNotificationSettingResult(db, userId, ref, servers[0]!.id)
    return { ok: true, result }
  }

  if (!ref.startsWith("/") || !ref.slice(1).includes("/")) {
    return {
      ok: false,
      response: Response.json(
        { error: "invalid target ref, expected /<server#0042> or /<server#0042>/<channel>" },
        { status: 400 },
      ),
    }
  }

  const resolved = await resolveTargetForMember(db, userId, ref)
  if ("error" in resolved) {
    return { ok: false, response: resolveTargetErrorResponse(resolved) }
  }

  const auth = await requireMessageSurfaceAccess(db, resolved.channelId, userId)
  if (!auth.ok) {
    return { ok: false, response: Response.json({ error: auth.error }, { status: auth.status }) }
  }

  const result = await buildChannelNotificationSettingResult(db, userId, ref, auth.value.channel)
  return { ok: true, result }
}
