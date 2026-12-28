import {
  communityChannelResourceFromStorage,
  DM_SERVER,
  formatAccessDeniedError,
  formatCanonicalRef,
  formatHandle,
  FORUM_ARCHIVE_TAG,
  GROUP_DM_ID_RE,
  GROUP_SERVER,
  parseNameAndTag,
  parseRef,
  type CommunityChannelResource,
  type WriteBlockedReason,
} from "@alook/shared"
import { channelRowFromKernelHead, resolveAndAuthorize } from "@alook/shared/messaging-kernel"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { requireMessageBearingSurface } from "./channel-write-guard"
import { createThreadForUser } from "./create-channels"
import { guardDmOpen } from "./dm-guard"
import type { ApiFanoutDeps } from "./fanout"
import type { ApiMessageTarget } from "./message-create"
import { recordMediaEdgeTier } from "./member-dto"
import { requireMessageSurfaceAccess, type ApiMessageSurfaceAccess } from "./permissions"

const LIVE_CHANNEL_TYPES = new Set(["text", "forum", "thread", "dm", "group_dm"])

export type ApiTargetResolution =
  | { kind: "channel"; channelId: string; canonicalRef?: string }
  | { kind: "dm"; channelId: string; otherUserId: string; canonicalRef?: string }
  | { error: 400 | 403 | 404; message: string; hint?: Array<{ id: string; path: string }> }

export interface ApiResolveTargetOpts {
  createDmIfMissing?: boolean
  createThreadIfMissing?: boolean
  callerKind?: "human" | "bot"
  fanoutDeps?: ApiFanoutDeps
}

export function resolveTargetErrorResponse(
  resolved: Extract<ApiTargetResolution, { error: 400 | 403 | 404 }>,
): Response {
  return Response.json(
    { error: resolved.message, ...(resolved.hint ? { hint: resolved.hint } : {}) },
    { status: resolved.error },
  )
}

function parseAndValidateChannelRef(
  ref: string,
):
  | { ok: true; parsed: ReturnType<typeof parseRef> }
  | { ok: false; status: 400 | 404; error: string } {
  let parsed: ReturnType<typeof parseRef>
  try {
    parsed = parseRef(ref)
  } catch {
    return { ok: false, status: 400, error: "malformed channel ref" }
  }
  if (parsed.seq !== undefined) {
    return {
      ok: false,
      status: 400,
      error: "channel ref must not pin a specific message (#N) — use a separate seq field",
    }
  }
  if (parsed.server === GROUP_SERVER && !GROUP_DM_ID_RE.test(parsed.channel)) {
    return { ok: false, status: 400, error: "invalid group ref, expected /.group/<8-char-id>" }
  }
  return { ok: true, parsed }
}

export async function resolveTargetForMember(
  db: Database,
  userId: string,
  ref: string,
  opts?: ApiResolveTargetOpts,
): Promise<ApiTargetResolution> {
  const checked = parseAndValidateChannelRef(ref)
  if (!checked.ok) return { error: checked.status, message: checked.error }
  const { parsed } = checked

  if (parsed.server === DM_SERVER && parsed.threadRootSeq === undefined) {
    const handle = parseNameAndTag(parsed.channel)
    if (!handle) return { error: 400, message: "invalid DM handle, expected name#0042" }
    const peer = await queries.user.getUserByNameAndDiscriminator(db, handle.name, handle.discriminator)
    if (!peer) return { error: 404, message: "user not found" }
    const canonicalRef =
      formatCanonicalRef({ type: "dm", peerSegment: formatHandle(peer.name, peer.discriminator) })
      ?? undefined
    const existing = await queries.communityDm.getDMBetween(db, userId, peer.id)
    if (existing) {
      return { kind: "dm", channelId: existing.id, otherUserId: peer.id, ...(canonicalRef ? { canonicalRef } : {}) }
    }
    if (!opts?.createDmIfMissing) return { error: 404, message: "dm not found" }
    const guard = await guardDmOpen(db, userId, peer.id, { callerKind: opts.callerKind })
    if (!guard.ok) return { error: guard.status, message: guard.error }
    const dm = await queries.communityDm.createOrGetDM(db, { userId1: userId, userId2: peer.id })
    return { kind: "dm", channelId: dm.id, otherUserId: peer.id, ...(canonicalRef ? { canonicalRef } : {}) }
  }

  const res = await withD1Retry(
    () => resolveAndAuthorize(db, { kind: "ref", ref, accountId: userId }),
    { route: "community/resolve-ref:kernel-target" },
  )
  if (res.ok) {
    const resolvedChannel = res.resolved.channel
    if (!LIVE_CHANNEL_TYPES.has(resolvedChannel.type)) {
      return { error: 404, message: "channel not found" }
    }
    return {
      kind: "channel",
      channelId: resolvedChannel.id,
      ...(res.resolved.canonicalRef ? { canonicalRef: res.resolved.canonicalRef } : {}),
    }
  }
  if (res.code === "thread_not_found" && res.rootMessageId) {
    if (parsed.server === DM_SERVER || !opts?.createThreadIfMissing || !opts.fanoutDeps) {
      return { error: 404, message: "thread not found" }
    }
    const created = await createThreadForUser(opts.fanoutDeps, {
      messageId: res.rootMessageId,
      actorUserId: userId,
    })
    if (!created.ok) {
      return {
        error: created.status === 400 || created.status === 403 ? created.status : 404,
        message: created.error,
      }
    }
    return {
      kind: "channel",
      channelId: created.value.id,
      ...(res.canonicalRef ? { canonicalRef: res.canonicalRef } : {}),
    }
  }
  if (res.error === "root message not found") {
    return { error: 404, message: `no message with seq #${parsed.threadRootSeq} in this channel` }
  }
  if (parsed.server === GROUP_SERVER) return { error: 404, message: "group not found" }
  return {
    error: 404,
    message: res.error === "server not found" ? "server not found" : `channel not found: ${parsed.channel}`,
  }
}

interface ApiResolvedMessageChannel {
  id: string
  type: string | null
  serverId: string | null
  parentChannelId: string | null
  parentMessageId: string | null
  parentChannelType?: string | null
}

export type ApiResolveMessageRefResult =
  | {
      ok: true
      messageId: string
      channelId: string
      canWrite?: boolean
      writeBlockedReason?: WriteBlockedReason | null
      authorId?: string
      authorIsVisibleBot?: boolean
      prevMark?: queries.communityMessageMark.MessageMarkRow | null
      channel?: ApiResolvedMessageChannel
    }
  | { ok: false; status: number; error: string }

export async function resolveMessageRefForBot(
  db: Database,
  userId: string,
  raw: unknown,
  opts: {
    requireSurfaceAccess: boolean
    visibilityForUserId?: string | null
    includeMarkForUserId?: string | null
  },
): Promise<ApiResolveMessageRefResult> {
  const body = (raw ?? {}) as { channel?: unknown; seq?: unknown }
  const ref = typeof body.channel === "string" ? body.channel : ""
  const seq = typeof body.seq === "number" ? body.seq : NaN
  if (!ref) return { ok: false, status: 400, error: "channel ref required" }
  if (!Number.isSafeInteger(seq) || seq <= 0) {
    return { ok: false, status: 400, error: "valid seq required" }
  }
  const resolved = await resolveMessageTarget(db, userId, { ref }, "bot", "read")
  if (!resolved.ok) return { ok: false, status: resolved.status, error: resolved.error }
  const channelId = resolved.value.target.channelId
  const message = await queries.communityMessage.getMessageIdentityByChannelAndSeq(
    db,
    { channelId },
    seq,
    opts.visibilityForUserId
      ? {
          visibilityForUserId: opts.visibilityForUserId,
          markForUserId: opts.includeMarkForUserId,
        }
      : undefined,
  )
  if (!message) return { ok: false, status: 404, error: "message not found" }
  const ch = opts.requireSurfaceAccess ? resolved.value.access.channel : undefined
  const parentChannelType =
    resolved.value.access.surface === "channel" ? resolved.value.access.parentChannel?.type : undefined
  return {
    ok: true,
    messageId: message.id,
    channelId: message.channelId,
    ...(resolved.value.canWrite !== undefined ? { canWrite: resolved.value.canWrite } : {}),
    ...(resolved.value.writeBlockedReason !== undefined
      ? { writeBlockedReason: resolved.value.writeBlockedReason }
      : {}),
    ...(message.authorId !== undefined ? { authorId: message.authorId } : {}),
    ...(message.authorIsVisibleBot !== undefined ? { authorIsVisibleBot: Boolean(message.authorIsVisibleBot) } : {}),
    ...(message.prevMark !== undefined ? { prevMark: message.prevMark } : {}),
    ...(ch
      ? {
          channel: {
            id: ch.id,
            type: ch.type,
            serverId: ch.serverId,
            parentChannelId: ch.parentChannelId,
            parentMessageId: ch.parentMessageId,
            ...(parentChannelType ? { parentChannelType } : {}),
          },
        }
      : {}),
  }
}

export async function readArchivedForumPost(
  db: Database,
  viewerId: string,
  channel: Pick<CommunityChannelResource, "type" | "serverId" | "parentChannelId" | "parentMessageId">,
  prefetchedParent?: NonNullable<Awaited<ReturnType<typeof queries.communityChannel.getChannel>>> | null,
) {
  const { serverId, parentChannelId, parentMessageId } = channel
  if (channel.type !== "thread" || !serverId || !parentChannelId || !parentMessageId) {
    return undefined
  }
  let parent = prefetchedParent ?? undefined
  if (!parent) {
    const access = await requireMessageSurfaceAccess(db, parentChannelId, viewerId)
    if (!access.ok || access.value.surface !== "channel") return undefined
    parent = access.value.channel
  }
  if (
    parent.type !== "forum"
    || parent.serverId !== serverId
    || parent.parentChannelId
    || parent.archived
  ) {
    return undefined
  }
  const batched = await withD1Retry(
    () =>
      queries.communityBatchEntryReads.batchReadArchivedForumPostOpenerAndTags(
        db,
        parentChannelId,
        parentMessageId,
      ),
    { route: "community/archived-forum-opener" },
  )
  const { opener, tags } = batched
  if (!opener || opener.deletedAt || !tags.includes(FORUM_ARCHIVE_TAG)) return undefined
  return { parent: communityChannelResourceFromStorage(parent), opener, tags }
}

export type ApiMessageTargetDescriptor =
  | { id: string; ref?: undefined }
  | {
      ref: string
      id?: undefined
      createDmIfMissing?: boolean
      createThreadIfMissing?: boolean
      fanoutDeps?: ApiFanoutDeps
    }

export interface ApiDoorTarget {
  target: ApiMessageTarget
  isDm: boolean
  dmPeerIsBot?: boolean
  access: ApiMessageSurfaceAccess
  canWrite?: boolean
  writeBlockedReason?: WriteBlockedReason | null
  canonicalRef?: string
  prefetchedSeq?: number
  prefetchedReadSeq?: number
  prefetchedThreadParticipant?: boolean
  archivedForumPost?: NonNullable<Awaited<ReturnType<typeof readArchivedForumPost>>>
}

export type ApiDoorResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; error: string; hint?: unknown }

export async function resolveMessageTarget(
  db: Database,
  userId: string,
  descriptor: ApiMessageTargetDescriptor,
  callerKind: "human" | "bot",
  intent: "read" | "communicate" = "read",
  opts?: { computeCanSend?: boolean },
): Promise<ApiDoorResult<ApiDoorTarget>> {
  let parsedRef: ReturnType<typeof parseRef> | undefined
  if (descriptor.ref !== undefined) {
    const checked = parseAndValidateChannelRef(descriptor.ref)
    if (!checked.ok) return checked
    parsedRef = checked.parsed
  }

  const includeCommunicationChecks = intent === "communicate" || opts?.computeCanSend === true
  let kernelRes = await withD1Retry(
    () =>
      resolveAndAuthorize(
        db,
        descriptor.ref !== undefined
          ? { kind: "ref", ref: descriptor.ref, accountId: userId, includeCommunicationChecks }
          : { kind: "channel_id", channelId: descriptor.id, accountId: userId, includeCommunicationChecks },
      ),
    { route: "community/resolve-ref:kernel" },
  )

  if (!kernelRes.ok && descriptor.ref !== undefined && parsedRef !== undefined) {
    const canCreateThread =
      kernelRes.code === "thread_not_found"
      && parsedRef.server !== DM_SERVER
      && Boolean(descriptor.createThreadIfMissing && descriptor.fanoutDeps)
    const canCreateDm =
      kernelRes.code === "not_found"
      && parsedRef.server === DM_SERVER
      && parsedRef.threadRootSeq === undefined
      && Boolean(descriptor.createDmIfMissing)
    if (canCreateThread || canCreateDm) {
      const created = await resolveTargetForMember(db, userId, descriptor.ref, {
        createDmIfMissing: descriptor.createDmIfMissing,
        createThreadIfMissing: descriptor.createThreadIfMissing,
        callerKind,
        fanoutDeps: descriptor.fanoutDeps,
      })
      if ("error" in created) {
        return { ok: false, status: created.error, error: created.message, hint: created.hint }
      }
      kernelRes = await withD1Retry(
        () =>
          resolveAndAuthorize(db, {
            kind: "channel_id",
            channelId: created.channelId,
            accountId: userId,
            includeCommunicationChecks,
          }),
        { route: "community/resolve-ref:kernel-after-create" },
      )
      if (kernelRes.ok && created.canonicalRef && !kernelRes.resolved.canonicalRef) {
        kernelRes.resolved.canonicalRef = created.canonicalRef as never
      }
    }
  }

  if (!kernelRes.ok) {
    if (
      descriptor.ref !== undefined
      && parsedRef
      && kernelRes.code === "forbidden"
      && parsedRef.server !== DM_SERVER
    ) {
      return { ok: false, status: 404, error: "channel not found" }
    }
    return { ok: false, status: kernelRes.status, error: kernelRes.error }
  }

  const { resolved } = kernelRes
  const ch = resolved.channel
  const channelRow = channelRowFromKernelHead(ch)
  const canSendField = opts?.computeCanSend ? { canSend: resolved.canWrite } : {}
  const extraMeta = {
    canWrite: resolved.canWrite,
    ...(resolved.writeBlockedReason !== undefined
      ? { writeBlockedReason: resolved.writeBlockedReason }
      : {}),
    prefetchedSeq: ch.lastSeq,
    ...(resolved.viewerReadSeq !== undefined ? { prefetchedReadSeq: resolved.viewerReadSeq } : {}),
    ...(resolved.viewerIsThreadParticipant !== undefined
      ? { prefetchedThreadParticipant: resolved.viewerIsThreadParticipant }
      : {}),
    ...(resolved.canonicalRef ? { canonicalRef: resolved.canonicalRef } : {}),
  }

  const okTarget = (value: ApiDoorTarget): ApiDoorResult<ApiDoorTarget> => {
    recordMediaEdgeTier(value.target.channelId, value.access)
    return { ok: true, value }
  }

  if (ch.type === "dm") {
    if (intent === "communicate" && !resolved.canWrite) {
      return { ok: false, status: 403, error: "must be friends to send messages" }
    }
    const otherUserId = resolved.dmOtherUserId!
    return okTarget({
      target: { kind: "dm", channelId: ch.id, otherUserId },
      isDm: true,
      ...(resolved.dmPeerIsBot !== undefined ? { dmPeerIsBot: resolved.dmPeerIsBot } : {}),
      access: {
        surface: "dm",
        dm: {
          id: ch.id,
          lastMessageAt: ch.lastMessageAt,
          createdAt: ch.createdAt,
          otherUserId,
        },
        channel: channelRow,
        ...canSendField,
      },
      ...extraMeta,
    })
  }
  if (ch.type === "group_dm") {
    return okTarget({
      target: { kind: "group_dm", channelId: ch.id },
      isDm: false,
      access: { surface: "group_dm", channel: channelRow, ...canSendField },
      ...extraMeta,
    })
  }
  if (!LIVE_CHANNEL_TYPES.has(ch.type)) {
    return { ok: false, status: 404, error: "channel not found" }
  }
  if (intent === "communicate" && !resolved.canWrite) {
    return {
      ok: false,
      status: 403,
      error: formatAccessDeniedError(resolved.writeBlockedReason, "This channel is read-only"),
    }
  }
  const bearing = requireMessageBearingSurface(ch.type)
  if (!bearing.ok) return { ok: false, status: bearing.status, error: bearing.error }
  const parentChannelRow = resolved.parentChannel
    ? channelRowFromKernelHead(resolved.parentChannel)
    : undefined
  let archivedForumPost: Awaited<ReturnType<typeof readArchivedForumPost>>
  if (ch.archived) {
    archivedForumPost = await readArchivedForumPost(db, userId, channelRow, parentChannelRow)
    if (!archivedForumPost) return { ok: false, status: 403, error: "channel is archived" }
  }
  const target: ApiMessageTarget = ch.parentChannelId
    ? {
        kind: "thread",
        channelId: ch.id,
        parentChannelId: ch.parentChannelId,
        serverId: ch.serverId,
        ...(resolved.parentChannel?.type === "dm" && resolved.dmOtherUserId
          ? { dmOtherUserId: resolved.dmOtherUserId }
          : {}),
      }
    : ch.type === "forum"
      ? { kind: "forum", channelId: ch.id, serverId: ch.serverId! }
      : { kind: "channel", channelId: ch.id, serverId: ch.serverId! }
  return okTarget({
    target,
    isDm: false,
    access: {
      surface: "channel",
      channel: channelRow,
      isPrivate: resolved.caps.isPrivate,
      ...(parentChannelRow ? { parentChannel: parentChannelRow } : {}),
      ...canSendField,
    },
    ...extraMeta,
    ...(archivedForumPost ? { archivedForumPost } : {}),
  })
}
