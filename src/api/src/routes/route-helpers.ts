import {
  canonicalCommunityUserImage,
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_RESOURCE_CONTRACT_VERSION,
  communityChannelResourceFromStorage,
  communityReadSchemas,
  isDmRef,
  LOCAL_MACHINE_ID_HEADER,
  NOTIFICATION_LEVEL_VALUES,
  parseRef,
  readBoundedTextRequest,
  WS_EVENTS,
  type CommunityAccessDecision,
  type CommunityContract,
} from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import type { Context } from "hono"
import { formatZodIssues } from "../middleware/validation"
import { apiErrorResponse } from "../services/api-error"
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
  ApiHumanActor,
  AppEnv,
} from "../types"

const REF_PLACEHOLDER_ID = "resolve"
const LOCAL_MACHINE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export function parseLocalMachineIdHeader(headers: Headers): string | undefined {
  const raw = headers.get(LOCAL_MACHINE_ID_HEADER)?.trim()
  if (!raw || !LOCAL_MACHINE_ID_PATTERN.test(raw)) return undefined
  return raw
}

export type SafeParseSchema<T> = {
  safeParse: (
    input: unknown,
  ) =>
    | { success: true; data: T }
    | {
        success: false
        error: { issues: ReadonlyArray<{ code?: string; path: ReadonlyArray<PropertyKey>; message: string }> }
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
  return apiErrorResponse(429, "rate_limited", error, undefined, next)
}

export async function parseJsonBody<T = Record<string, unknown>>(
  req: Request,
  errorMessage = "invalid request body",
): Promise<[T, null] | [null, Response]> {
  try {
    return [(await req.json()) as T, null]
  } catch {
    return [null, apiErrorResponse(400, "invalid_request_body", errorMessage)]
  }
}

export async function parseOptionalJsonBody<T = Record<string, unknown>>(
  req: Request,
  errorMessage = "invalid request body",
  maxBytes = 64 * 1024,
): Promise<[T | undefined, null] | [null, Response]> {
  if (req.body === null) return [undefined, null]
  const read = await readBoundedTextRequest(req, maxBytes)
  if (!read.ok) {
    const oversized = read.reason === "oversized"
    return [
      null,
      apiErrorResponse(oversized ? 413 : 400, oversized ? "payload_too_large" : "invalid_request_body", errorMessage),
    ]
  }
  if (read.text.trim().length === 0) return [undefined, null]
  try {
    return [JSON.parse(read.text) as T, null]
  } catch {
    return [null, apiErrorResponse(400, "invalid_request_body", errorMessage)]
  }
}

export async function parseOptionalValidatedJsonBody<T>(
  req: Request,
  schema: SafeParseSchema<T>,
  errorMessage = "invalid request body",
  options?: { invalidJsonError?: string; requireJsonContentType?: boolean },
): Promise<[T | undefined, null] | [null, Response]> {
  if (options?.requireJsonContentType && !req.headers.get("content-type")?.includes("application/json")) {
    return [undefined, null]
  }
  const [raw, jsonErr] = await parseOptionalJsonBody<unknown>(req, options?.invalidJsonError ?? errorMessage)
  if (jsonErr || raw === undefined) return jsonErr ? [null, jsonErr] : [undefined, null]
  const parsed = schema.safeParse(raw)
  if (!parsed.success) return [null, apiErrorResponse(400, "validation_error", errorMessage)]
  return [parsed.data, null]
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
    if (fallbackError) {
      return [null, apiErrorResponse(400, "validation_error", parsed.error.issues[0]?.message ?? fallbackError)]
    }
    return [
      null,
      Response.json(
        { error: "validation error", code: "validation_error", details: formatZodIssues(parsed.error.issues) },
        { status: 400 },
      ),
    ]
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
      apiErrorResponse(400, "missing_server_id", opts?.missingError ?? "missing server id", undefined, opts?.headers),
    ] as const
  }
  const userId = opts?.userId ?? c.get("humanAuth")!.userId
  const auth = await guard(db, serverId, userId)
  if (!auth.ok) {
    const code = auth.status === 404 ? "server_not_found" : "forbidden"
    return [null, apiErrorResponse(auth.status, code, auth.error, undefined, opts?.headers)] as const
  }
  return [{ serverId, userId, db, member: auth.value }, null] as const
}

export const resolveServerAdminPrimary = (c: Context<AppEnv>, opts?: ServerAdminResolveOpts) =>
  resolveServerRoleWithDb(c, getPrimaryDb(c.env.DB), requireServerAdmin, opts)

export const resolveServerMemberRead = (c: Context<AppEnv>) =>
  resolveServerRoleWithDb(c, getDb(c.env.DB), requireServerMember)

export async function resolveOwnedBotPrimary(c: Context<AppEnv>, notFoundError = "bot not found") {
  const botId = c.req.param("id")
  if (!botId) return [null, apiErrorResponse(400, "missing_bot_id", "missing bot id")] as const
  const userId = c.get("humanAuth")!.userId
  const db = getPrimaryDb(c.env.DB)
  const bot = await queries.communityBot.getBotOwnedBy(db, botId, userId)
  if (!bot) return [null, apiErrorResponse(404, "bot_not_found", notFoundError)] as const
  return [{ bot, botId, userId, db }, null] as const
}

async function resolveChannelAccessWithDb(c: Context<AppEnv>, db: Database, userId?: string) {
  const channelId = c.req.param("id")
  if (!channelId) {
    return [null, apiErrorResponse(400, "missing_channel_id", "missing channel id")] as const
  }
  const resolvedUserId = userId ?? c.get("humanAuth")!.userId
  const access = await requireChannelAccess(db, channelId, resolvedUserId)
  if (!access.ok) {
    const code = access.status === 404 ? "channel_not_found" : "forbidden"
    return [null, apiErrorResponse(access.status, code, access.error)] as const
  }
  return [{ channelId, userId: resolvedUserId, db, access: access.value }, null] as const
}

export const resolveChannelAccessRead = (c: Context<AppEnv>) =>
  resolveChannelAccessWithDb(c, getDb(c.env.DB))

export const resolveChannelAccessPrimary = (c: Context<AppEnv>, userId?: string) =>
  resolveChannelAccessWithDb(c, getPrimaryDb(c.env.DB), userId)

export function rejectBotResponse(actor: ApiCommunityActor): Response | null {
  if (actor.kind === "bot") {
    return apiErrorResponse(403, "bots_not_allowed", "forbidden: not available to bots")
  }
  return null
}

export function requireHumanActor(
  actor: ApiCommunityActor,
): { ok: true; human: ApiHumanActor } | { ok: false; response: Response } {
  if (actor.kind !== "human" || actor.isBot) {
    return {
      ok: false,
      response: apiErrorResponse(403, "human_only_endpoint", "forbidden: human-only endpoint"),
    }
  }
  return { ok: true, human: actor }
}

export function requireBotActor(
  actor: ApiCommunityActor,
): { ok: true; bot: ApiBotActor } | { ok: false; response: Response } {
  if (actor.kind !== "bot" || actor.delegatedByUserId) {
    return {
      ok: false,
      response: apiErrorResponse(403, "bot_only_endpoint", "forbidden: bot-only endpoint"),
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

export const makeDispatchDeps = (c: Context<AppEnv>, db: Database): ApiDispatchDeps =>
  makeFanoutDeps(c, db)

export const makeMessageSendDeps = (c: Context<AppEnv>, db: Database): ApiMessageSendDeps =>
  makeFanoutDeps(c, db)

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

function channelRefErrorCode(status: number): string {
  if (status === 404) return "channel_not_found"
  return status === 403 ? "forbidden" : "invalid_channel_ref"
}

export async function resolveChannelLeaveTarget(
  db: Database,
  url: URL,
  actor: { kind: "human" | "bot"; userId: string },
  pathChannelId: string | undefined,
  pathTargetUserId: string | undefined,
): Promise<[{ channelId: string; targetUserId: string }, null] | [null, Response]> {
  if (!pathChannelId || !pathTargetUserId) {
    return [null, apiErrorResponse(400, "missing_params", "missing params")]
  }
  if (actor.kind !== "bot") {
    return [{ channelId: pathChannelId, targetUserId: pathTargetUserId }, null]
  }
  if (pathChannelId !== REF_PLACEHOLDER_ID || pathTargetUserId !== "self") {
    return [
      null,
      apiErrorResponse(403, "bot_leave_ref_required", "bots may only leave themselves by channel ref"),
    ]
  }
  const ref = url.searchParams.get("ref")
  if (!ref) return [null, apiErrorResponse(400, "channel_ref_required", "channel ref required")]
  if (isDmRef(ref)) return [null, apiErrorResponse(400, "dm_cannot_be_left", "DMs cannot be left")]
  const resolved = await resolveTargetForMember(db, actor.userId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: "bot",
  })
  if ("error" in resolved) {
    return [null, apiErrorResponse(resolved.error, channelRefErrorCode(resolved.error), resolved.message)]
  }
  if (resolved.kind === "dm") {
    return [null, apiErrorResponse(400, "dm_cannot_be_left", "DMs cannot be left")]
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
    return [null, apiErrorResponse(400, "missing_channel_id", "missing channel id")]
  }
  if (actor.kind === "human") {
    return [pathChannelId, null]
  }
  if (pathChannelId !== REF_PLACEHOLDER_ID) {
    return [
      null,
      apiErrorResponse(403, "bot_rename_ref_required", "bots may only rename side threads by channel ref"),
    ]
  }
  const ref = url.searchParams.get("ref")
  if (!ref) return [null, apiErrorResponse(400, "channel_ref_required", "channel ref required")]
  let parsed: ReturnType<typeof parseRef>
  try {
    parsed = parseRef(ref)
  } catch {
    return [null, apiErrorResponse(400, "malformed_channel_ref", "malformed channel ref")]
  }
  if (parsed.seq !== undefined) {
    return [
      null,
      apiErrorResponse(
        400,
        "channel_ref_pin_forbidden",
        "channel ref must not pin a specific message (#N) — use the /#N side thread ref",
      ),
    ]
  }
  if (parsed.threadRootSeq === undefined) {
    return [null, apiErrorResponse(400, "side_thread_required", "only side threads can be renamed")]
  }
  const resolved = await resolveTargetForMember(db, actor.userId, ref, {
    createDmIfMissing: false,
    createThreadIfMissing: false,
    callerKind: actor.kind === "bot" ? "bot" : "human",
  })
  if ("error" in resolved) {
    return [null, apiErrorResponse(resolved.error, channelRefErrorCode(resolved.error), resolved.message)]
  }
  if (resolved.kind === "dm") {
    return [null, apiErrorResponse(400, "side_thread_required", "only side threads can be renamed")]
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
    const allowedLevels = NOTIFICATION_LEVEL_VALUES.join(", ")
    return [
      null,
      apiErrorResponse(400, "invalid_notification_level", `level must be one of: ${allowedLevels}`),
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
