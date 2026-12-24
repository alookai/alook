import { canonicalCommunityUserImage, COMMUNITY_CONTRACT_HEADER, COMMUNITY_RESOURCE_CONTRACT_VERSION, communityChannelResourceFromStorage, communityReadSchemas, formatHandle, isDmRef, NOTIFICATION_LEVEL_VALUES, parseRef, WS_EVENTS, type CommunityAccessDecision, type CommunityContract } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { Context } from "hono"
import { formatZodIssues } from "../middleware/validation"
import type { ApiPrefetchedBundleMessage } from "../services/attention-resources"
import type { ApiExecutionContextLike } from "../services/broadcast"
import { getDb, getPrimaryDb } from "../services/db"
import { broadcastToUserSafe, type ApiFanoutDeps } from "../services/fanout"
import type { ApiDispatchDeps } from "../services/message-dispatcher"
import type { ApiMessageSendDeps } from "../services/message-send"
import {
  requireChannelAccess,
  requireServerAdmin,
  requireServerMember,
} from "../services/permissions"
import { resolveTargetForMember } from "../services/resolve-ref"
import type {
  ApiBotActor,
  ApiCommunityActor,
  AppEnv,
} from "../types"

const REF_PLACEHOLDER_ID = "resolve"

type SafeParseSchema<T> = {
  safeParse: (
    input: unknown,
  ) =>
    | { success: true; data: T }
    | {
        success: false
        error: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }
      }
}

type ServerAdminResolveOpts = {
  userId?: string
  missingError?: string
  headers?: HeadersInit
}

export function tryGetExecutionCtx(c: Context<AppEnv>): ApiExecutionContextLike | undefined {
  try {
    return c.executionCtx
  } catch {
    return undefined
  }
}

export function rateLimitExceededResponse(
  retryAfterSec: number,
  error = "rate limited",
  headers?: HeadersInit,
): Response {
  const next = new Headers(headers)
  next.set("Retry-After", String(retryAfterSec))
  return Response.json({ error }, { status: 429, headers: next })
}

export async function parseJsonBody<T = Record<string, unknown>>(
  req: Request,
  errorMessage = "invalid request body",
): Promise<[T, null] | [null, Response]> {
  try {
    return [(await req.json()) as T, null]
  } catch {
    return [null, Response.json({ error: errorMessage }, { status: 400 })]
  }
}

export async function parseValidatedJsonBody<T>(
  req: Request,
  schema: SafeParseSchema<T>,
  fallbackError?: string,
  invalidJsonError?: string,
): Promise<[T, null] | [null, Response]> {
  const [rawBody, jsonErr] = await parseJsonBody<unknown>(req, invalidJsonError)
  if (jsonErr) return [null, jsonErr]
  const parsed = schema.safeParse(rawBody)
  if (!parsed.success) {
    const body = fallbackError
      ? { error: parsed.error.issues[0]?.message ?? fallbackError }
      : { error: "validation error", details: formatZodIssues(parsed.error.issues) }
    return [null, Response.json(body, { status: 400 })]
  }
  return [parsed.data, null]
}

async function resolveServerRoleWithDb<T>(
  c: Context<AppEnv>,
  db: Database,
  guard: (
    db: Database,
    serverId: string,
    userId: string,
  ) => Promise<{ ok: true; value: T } | { ok: false; status: number; error: string }>,
  opts?: ServerAdminResolveOpts,
) {
  const serverId = c.req.param("id")
  if (!serverId) {
    return [
      null,
      Response.json(
        { error: opts?.missingError ?? "missing server id" },
        { status: 400, headers: opts?.headers },
      ),
    ] as const
  }
  const userId = opts?.userId ?? c.get("humanAuth")!.userId
  const auth = await guard(db, serverId, userId)
  if (!auth.ok) {
    return [
      null,
      Response.json({ error: auth.error }, { status: auth.status, headers: opts?.headers }),
    ] as const
  }
  return [{ serverId, userId, db, member: auth.value }, null] as const
}

export const resolveServerAdminPrimary = (c: Context<AppEnv>, opts?: ServerAdminResolveOpts) =>
  resolveServerRoleWithDb(c, getPrimaryDb(c.env.DB), requireServerAdmin, opts)

export const resolveServerMemberRead = (c: Context<AppEnv>) =>
  resolveServerRoleWithDb(c, getDb(c.env.DB), requireServerMember)

export async function resolveOwnedBotPrimary(c: Context<AppEnv>, notFoundError = "bot not found") {
  const botId = c.req.param("id")
  if (!botId) return [null, Response.json({ error: "missing bot id" }, { status: 400 })] as const
  const userId = c.get("humanAuth")!.userId
  const db = getPrimaryDb(c.env.DB)
  const bot = await queries.communityBot.getBotOwnedBy(db, botId, userId)
  if (!bot) return [null, Response.json({ error: notFoundError }, { status: 404 })] as const
  return [{ bot, botId, userId, db }, null] as const
}

async function resolveChannelAccessWithDb(c: Context<AppEnv>, db: Database, userId?: string) {
  const channelId = c.req.param("id")
  if (!channelId) {
    return [null, Response.json({ error: "missing channel id" }, { status: 400 })] as const
  }
  const resolvedUserId = userId ?? c.get("humanAuth")!.userId
  const access = await requireChannelAccess(db, channelId, resolvedUserId)
  if (!access.ok) {
    return [null, Response.json({ error: access.error }, { status: access.status })] as const
  }
  return [{ channelId, userId: resolvedUserId, db, access: access.value }, null] as const
}

export const resolveChannelAccessRead = (c: Context<AppEnv>) =>
  resolveChannelAccessWithDb(c, getDb(c.env.DB))

export const resolveChannelAccessPrimary = (c: Context<AppEnv>, userId?: string) =>
  resolveChannelAccessWithDb(c, getPrimaryDb(c.env.DB), userId)

export function rejectBotResponse(actor: ApiCommunityActor): Response | null {
  if (actor.kind === "bot") {
    return Response.json({ error: "forbidden: not available to bots" }, { status: 403 })
  }
  return null
}

export function requireBotActor(
  actor: ApiCommunityActor,
): { ok: true; bot: ApiBotActor } | { ok: false; response: Response } {
  if (actor.kind !== "bot") {
    return {
      ok: false,
      response: Response.json({ error: "forbidden: bot-only endpoint" }, { status: 403 }),
    }
  }
  return { ok: true, bot: actor }
}

export function makeFanoutDeps(c: Context<AppEnv>, db: Database): ApiFanoutDeps {
  return {
    db,
    env: c.env,
    executionCtx: tryGetExecutionCtx(c),
  }
}

export function makeDispatchDeps(c: Context<AppEnv>, db: Database): ApiDispatchDeps {
  return {
    db,
    env: c.env,
    executionCtx: tryGetExecutionCtx(c),
  }
}

export function makeMessageSendDeps(c: Context<AppEnv>, db: Database): ApiMessageSendDeps {
  return {
    db,
    env: c.env,
    executionCtx: tryGetExecutionCtx(c),
  }
}

export function writeCommunityContractJson(
  data: unknown,
  contract: CommunityContract = COMMUNITY_RESOURCE_CONTRACT_VERSION,
  status = 200,
): Response {
  return Response.json(data, {
    status,
    headers: { [COMMUNITY_CONTRACT_HEADER]: String(contract) },
  })
}

export function writeCommunityChannelRead(
  channelId: string,
  channel: unknown,
  access?: Omit<CommunityAccessDecision, "channelId">,
  contract: CommunityContract = COMMUNITY_RESOURCE_CONTRACT_VERSION,
): Response {
  const normalized = communityChannelResourceFromStorage(channel)
  if (normalized.id !== channelId) throw new Error("Channel resource id mismatch")
  return writeCommunityContractJson(
    communityReadSchemas(contract).channel.parse({
      contractVersion: contract,
      channelId,
      channel: normalized,
      ...(access ? { access: { channelId, ...access } } : {}),
    }),
    contract,
  )
}

export async function resolveChannelLeaveTarget(
  db: Database,
  url: URL,
  actor: { kind: "human" | "bot"; userId: string },
  pathChannelId: string | undefined,
  pathTargetUserId: string | undefined,
): Promise<[{ channelId: string; targetUserId: string }, null] | [null, Response]> {
  if (!pathChannelId || !pathTargetUserId) {
    return [null, Response.json({ error: "missing params" }, { status: 400 })]
  }
  if (actor.kind !== "bot") {
    return [{ channelId: pathChannelId, targetUserId: pathTargetUserId }, null]
  }
  if (pathChannelId !== REF_PLACEHOLDER_ID || pathTargetUserId !== "self") {
    return [
      null,
      Response.json({ error: "bots may only leave themselves by channel ref" }, { status: 403 }),
    ]
  }
  const ref = url.searchParams.get("ref")
  if (!ref) return [null, Response.json({ error: "channel ref required" }, { status: 400 })]
  if (isDmRef(ref)) return [null, Response.json({ error: "DMs cannot be left" }, { status: 400 })]
  const resolved = await resolveTargetForMember(db, actor.userId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: "bot",
  })
  if ("error" in resolved) {
    return [null, Response.json({ error: resolved.message }, { status: resolved.error })]
  }
  if (resolved.kind === "dm") {
    return [null, Response.json({ error: "DMs cannot be left" }, { status: 400 })]
  }
  return [{ channelId: resolved.channelId, targetUserId: actor.userId }, null]
}

export async function resolveChannelRenameTarget(
  db: Database,
  url: URL,
  actor: { kind: "human" | "bot"; userId: string },
  pathChannelId: string | undefined,
): Promise<[string, null] | [null, Response]> {
  if (!pathChannelId) {
    return [null, Response.json({ error: "missing channel id" }, { status: 400 })]
  }
  if (actor.kind === "human") {
    return [pathChannelId, null]
  }
  if (pathChannelId !== REF_PLACEHOLDER_ID) {
    return [
      null,
      Response.json({ error: "bots may only rename side threads by channel ref" }, { status: 403 }),
    ]
  }
  const ref = url.searchParams.get("ref")
  if (!ref) return [null, Response.json({ error: "channel ref required" }, { status: 400 })]
  let parsed: ReturnType<typeof parseRef>
  try {
    parsed = parseRef(ref)
  } catch {
    return [null, Response.json({ error: "malformed channel ref" }, { status: 400 })]
  }
  if (parsed.seq !== undefined) {
    return [
      null,
      Response.json(
        { error: "channel ref must not pin a specific message (#N) — use the /#N side thread ref" },
        { status: 400 },
      ),
    ]
  }
  if (parsed.threadRootSeq === undefined) {
    return [null, Response.json({ error: "only side threads can be renamed" }, { status: 400 })]
  }
  const resolved = await resolveTargetForMember(db, actor.userId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: actor.kind === "bot" ? "bot" : "human",
  })
  if ("error" in resolved) {
    return [null, Response.json({ error: resolved.message }, { status: resolved.error })]
  }
  if (resolved.kind === "dm") {
    return [null, Response.json({ error: "only side threads can be renamed" }, { status: 400 })]
  }
  return [resolved.channelId, null]
}

export { runBoundedTasks } from "@alook/shared"

export type ApiFollowingBotChannelRow =
  queries.communityBotFollow.FollowingBotPublicProfileRow & {
    channelId: string
    followUpdatedAt: string
  }

export function formatFollowingBotsByChannel(rows: readonly ApiFollowingBotChannelRow[]): {
  channels: Record<
    string,
    Array<{
      id: string
      name: string
      discriminator: string
      avatar: string | null
      lastActivityAt: string
    }>
  >
} {
  const channels: Record<
    string,
    Array<{
      id: string
      name: string
      discriminator: string
      avatar: string | null
      lastActivityAt: string
    }>
  > = {}
  for (const row of rows) {
    const list = channels[row.channelId] ?? (channels[row.channelId] = [])
    list.push({
      id: row.id,
      name: row.name,
      discriminator: row.discriminator,
      avatar: canonicalCommunityUserImage(row.id, row.image, row.avatarVersion),
      lastActivityAt: row.followUpdatedAt,
    })
  }
  return { channels }
}

export async function parseNotificationLevelBody(
  req: Request,
): Promise<[string, null] | [null, Response]> {
  const [body, err] = await parseJsonBody<{ level?: string }>(req)
  if (err) return [null, err]
  if (!body.level || !(NOTIFICATION_LEVEL_VALUES as readonly string[]).includes(body.level)) {
    return [
      null,
      Response.json(
        { error: `level must be one of: ${NOTIFICATION_LEVEL_VALUES.join(", ")}` },
        { status: 400 },
      ),
    ]
  }
  return [body.level, null]
}

export async function broadcastNotificationPolicyRevision(
  deps: ApiFanoutDeps,
  userId: string,
  revision: number | null,
): Promise<void> {
  if (revision === null) return
  await broadcastToUserSafe(deps, userId, {
    type: WS_EVENTS.INBOX_CHANGED,
    revision,
    inboxChanged: true,
    reason: "notification_policy",
  })
}

function parseOptionalJsonEmbeds(raw: unknown): unknown {
  if (typeof raw !== "string") return raw ?? undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

export async function resolveApprovalTargetChannel(
  db: Database,
  actor: ApiBotActor,
  requestedTargetChannelId: string | undefined,
): Promise<
  | { ok: true; targetChannelId: string | undefined; isSidechat: boolean; sidechatRef: string | null }
  | { ok: false; response: Response }
> {
  if (!requestedTargetChannelId) {
    return { ok: true, targetChannelId: undefined, isSidechat: false, sidechatRef: null }
  }
  const [ownerDm, targetChannel] = await Promise.all([
    queries.communityDm.getDMBetween(db, actor.ownerUserId, actor.userId),
    queries.communityChannel.getChannel(db, requestedTargetChannelId),
  ])
  if (
    !ownerDm
    || !targetChannel
    || targetChannel.type !== "thread"
    || targetChannel.parentChannelId !== ownerDm.id
    || targetChannel.archived
  ) {
    return {
      ok: false,
      response: Response.json(
        {
          error: "targetChannelId must be an active sidechat thread of the owner DM",
          code: "INVALID_TARGET_CHANNEL",
        },
        { status: 403 },
      ),
    }
  }
  const sidechatRef =
    typeof queries.communityAgentInbox?.resolveUnreadNoticeChannel === "function"
      ? await queries.communityAgentInbox.resolveUnreadNoticeChannel(
          db,
          { channelId: targetChannel.id, channel: targetChannel },
          actor.userId,
        )
      : null
  return { ok: true, targetChannelId: targetChannel.id, isSidechat: true, sidechatRef }
}

export async function resolveStoredApprovalChannelMeta(
  db: Database,
  actor: ApiBotActor,
  storedChannelId: string,
  targetResolution: { isSidechat: boolean; sidechatRef: string | null },
  isNew: boolean,
): Promise<{ dmRef: string | null; isSidechat: boolean }> {
  if (targetResolution.isSidechat && targetResolution.sidechatRef) {
    return { dmRef: targetResolution.sidechatRef, isSidechat: true }
  }
  if (!isNew && !targetResolution.isSidechat && storedChannelId) {
    const storedChannel = await queries.communityChannel.getChannel(db, storedChannelId)
    if (storedChannel && storedChannel.type === "thread" && storedChannel.parentChannelId) {
      const storedRef =
        typeof queries.communityAgentInbox?.resolveUnreadNoticeChannel === "function"
          ? await queries.communityAgentInbox.resolveUnreadNoticeChannel(
              db,
              { channelId: storedChannel.id, channel: storedChannel },
              actor.userId,
            )
          : null
      if (storedRef) return { dmRef: storedRef, isSidechat: true }
    }
  }
  const owner = await queries.user.getUserPublic(db, actor.ownerUserId)
  return {
    dmRef: owner ? `/.dm/${formatHandle(owner.name, owner.discriminator)}` : null,
    isSidechat: targetResolution.isSidechat,
  }
}

export function buildPrefetchedBundleMessages(
  rows: ReadonlyArray<{
    message?: {
      id: string
      channelId: string
      authorId: string
      content: string | null
      type: string | null
      mentionType: string | null
      replyToId: string | null
      embeds: unknown
      seq: number
      createdAt: string
      clientNonce: string | null
      friendshipId: string | null
      deletedAt: string | null
    } | null
    author?: {
      name: string
      image: string | null
      avatarVersion: number
      ownerUserId: string | null
    } | null
  }>,
): ApiPrefetchedBundleMessage[] | undefined {
  if (
    rows.length === 0
    || !rows.every(
      (row) =>
        row.message
        && row.author
        && typeof row.message.channelId === "string"
        && typeof row.message.authorId === "string"
        && typeof row.message.seq === "number"
        && typeof row.author.name === "string",
    )
  ) {
    return undefined
  }
  return rows.map((row) => ({
    id: row.message!.id,
    channelId: row.message!.channelId,
    authorId: row.message!.authorId,
    authorName: row.author!.name,
    authorImage: row.author!.image,
    authorAvatarVersion: row.author!.avatarVersion,
    authorOwnerUserId: row.author!.ownerUserId,
    content: row.message!.content,
    type: row.message!.type,
    mentionType: row.message!.mentionType,
    replyToId: row.message!.replyToId,
    embeds: parseOptionalJsonEmbeds(row.message!.embeds),
    seq: row.message!.seq,
    createdAt: row.message!.createdAt,
    clientNonce: row.message!.clientNonce,
    friendshipId: row.message!.friendshipId,
    deletedAt: row.message!.deletedAt,
  }))
}
