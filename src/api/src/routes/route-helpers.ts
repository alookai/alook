import { canonicalCommunityUserImage, COMMUNITY_CONTRACT_HEADER, COMMUNITY_RESOURCE_CONTRACT_VERSION, communityChannelResourceFromStorage, communityReadSchemas, DM_SERVER, isDmRef, NOTIFICATION_LEVEL_VALUES, parseRef, readBoundedJsonRequest, WS_EVENTS, type CommunityAccessDecision, type CommunityContract } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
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
  ApiBotOrWorkThreadActor,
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

type ServerResolveOpts = {
  userId?: string
  paramName?: string
  missingError?: string
  headers?: HeadersInit
}

type OwnedBotResolveOpts = {
  botId?: string
  userId?: string
  paramName?: string
  missingError?: string
  notFoundError?: string
  retryRoute?: string
}

type ChannelAccessResolveOpts = {
  channelId?: string
  userId?: string
  paramName?: string
  missingError?: string
}

export function tryGetExecutionCtx(c: Context<AppEnv>): ApiExecutionContextLike | undefined {
  try {
    return c.executionCtx
  } catch {
    return undefined
  }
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

export async function parseBoundedValidatedJsonBody<T>(
  req: Request,
  maxBytes: number,
  schema: SafeParseSchema<T>,
  opts: {
    error: string
    invalidBodyError?: string
    oversizedError?: string
    oversizedStatus?: number
    headers?: HeadersInit
  },
): Promise<[T, null] | [null, Response]> {
  const raw = await readBoundedJsonRequest(req, maxBytes)
  if (!raw.ok) {
    const isOversized = raw.reason === "oversized"
    const status = isOversized ? (opts.oversizedStatus ?? 400) : 400
    const error = isOversized
      ? (opts.oversizedError ?? opts.invalidBodyError ?? opts.error)
      : (opts.invalidBodyError ?? opts.error)
    return [null, Response.json({ error }, { status, headers: opts.headers })]
  }
  const parsed = schema.safeParse(raw.value)
  if (!parsed.success) {
    return [null, Response.json({ error: opts.error }, { status: 400, headers: opts.headers })]
  }
  return [parsed.data, null]
}

export function parseValidatedQuery<T>(
  reqUrl: string,
  schema: SafeParseSchema<T>,
  error: string,
  headers?: HeadersInit,
): [T, null] | [null, Response] {
  const parsed = schema.safeParse(Object.fromEntries(new URL(reqUrl).searchParams))
  if (!parsed.success) {
    return [null, Response.json({ error }, { status: 400, headers })]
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
  opts?: ServerResolveOpts,
) {
  const serverId = c.req.param(opts?.paramName ?? "id")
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

export const resolveServerAdminRead = (c: Context<AppEnv>, opts?: ServerResolveOpts) =>
  resolveServerRoleWithDb(c, getDb(c.env.DB), requireServerAdmin, opts)

export const resolveServerAdminPrimary = (c: Context<AppEnv>, opts?: ServerResolveOpts) =>
  resolveServerRoleWithDb(c, getPrimaryDb(c.env.DB), requireServerAdmin, opts)

export const resolveServerMemberRead = (c: Context<AppEnv>, opts?: ServerResolveOpts) =>
  resolveServerRoleWithDb(c, getDb(c.env.DB), requireServerMember, opts)

export const resolveServerMemberPrimary = (c: Context<AppEnv>, opts?: ServerResolveOpts) =>
  resolveServerRoleWithDb(c, getPrimaryDb(c.env.DB), requireServerMember, opts)

async function resolveOwnedBotWithDb(
  c: Context<AppEnv>,
  db: Database,
  opts?: OwnedBotResolveOpts,
) {
  const botId = opts?.botId ?? c.req.param(opts?.paramName ?? "id")
  if (!botId) {
    return [null, Response.json({ error: opts?.missingError ?? "missing bot id" }, { status: 400 })] as const
  }
  const userId = opts?.userId ?? c.get("humanAuth")!.userId
  const bot = opts?.retryRoute
    ? await withD1Retry(() => queries.communityBot.getBotOwnedBy(db, botId, userId), {
        route: opts.retryRoute,
      })
    : await queries.communityBot.getBotOwnedBy(db, botId, userId)
  if (!bot) {
    return [null, Response.json({ error: opts?.notFoundError ?? "bot not found" }, { status: 404 })] as const
  }
  return [{ bot, botId, userId, db }, null] as const
}

export const resolveOwnedBotRead = (c: Context<AppEnv>, opts?: OwnedBotResolveOpts) =>
  resolveOwnedBotWithDb(c, getDb(c.env.DB), opts)

export const resolveOwnedBotPrimary = (c: Context<AppEnv>, opts?: OwnedBotResolveOpts) =>
  resolveOwnedBotWithDb(c, getPrimaryDb(c.env.DB), opts)

async function resolveChannelAccessWithDb(
  c: Context<AppEnv>,
  db: Database,
  opts?: ChannelAccessResolveOpts,
) {
  const channelId = opts?.channelId ?? c.req.param(opts?.paramName ?? "id")
  if (!channelId) {
    return [null, Response.json({ error: opts?.missingError ?? "missing channel id" }, { status: 400 })] as const
  }
  const userId = opts?.userId ?? c.get("humanAuth")!.userId
  const access = await requireChannelAccess(db, channelId, userId)
  if (!access.ok) {
    return [null, Response.json({ error: access.error }, { status: access.status })] as const
  }
  return [{ channelId, userId, db, access: access.value }, null] as const
}

export const resolveChannelAccessRead = (c: Context<AppEnv>, opts?: ChannelAccessResolveOpts) =>
  resolveChannelAccessWithDb(c, getDb(c.env.DB), opts)

export const resolveChannelAccessPrimary = (c: Context<AppEnv>, opts?: ChannelAccessResolveOpts) =>
  resolveChannelAccessWithDb(c, getPrimaryDb(c.env.DB), opts)

export function rejectBotResponse(actor: ApiCommunityActor): Response | null {
  if (actor.kind === "bot" || actor.kind === "work_thread_machine") {
    return Response.json({ error: "forbidden: not available to bots" }, { status: 403 })
  }
  return null
}

export function requireBotOrWorkThreadActor(
  actor: ApiCommunityActor,
): { ok: true; actor: ApiBotOrWorkThreadActor } | { ok: false; response: Response } {
  if (actor.kind === "bot" || actor.kind === "work_thread_machine") {
    return { ok: true, actor }
  }
  return {
    ok: false,
    response: Response.json({ error: "forbidden: bot or work thread required" }, { status: 403 }),
  }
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
  actor: { kind: "human" | "bot" | "work_thread_machine"; userId: string },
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
  if (parsed.server === DM_SERVER || parsed.threadRootSeq === undefined) {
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
