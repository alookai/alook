import {
  canSeePrivateChannel,
  communityChannelResourceFromStorage,
  CommunityMessageRefsSchema,
  CommunityServerResourceSchema,
  DM_SERVER,
  formatRef,
  GROUP_DM_ID_RE,
  GROUP_SERVER,
  isGroupDm,
  isServerOwner,
  parseNameAndTag,
  parseRef,
  queries,
  withD1Retry,
  type CommunityChannelResource,
  type CommunityMessageRefs,
  type CommunityResolvedChannelRef,
  type CommunityServerResource,
  type Database,
} from "@alook/shared"
import { serverIconUrl } from "./list-channels"
import { requireChannelAccess, requireMessageSurfaceAccess } from "./permissions"

const MAX_BATCH_CHANNEL_REFS = 100
const MAX_BATCH_CONCURRENCY = 6

export type ApiTargetResolution =
  | { kind: "channel"; channelId: string }
  | { kind: "dm"; channelId: string; otherUserId: string }
  | { error: 400 | 403 | 404; message: string; hint?: Array<{ id: string; path: string }> }

export interface ApiChannelRefResources {
  servers: CommunityServerResource[]
  channels: CommunityChannelResource[]
}

export interface ApiChannelRefTarget {
  server: { id: string; name: string } | null
  channel: { id: string; name: string; parentChannelId: string | null }
}

export type ApiChannelRefTargetResult =
  | { target: ApiChannelRefTarget; resources?: ApiChannelRefResources }
  | { error: 400 | 403 | 404 }

export type ApiResolveMessageRefResult =
  | {
      ok: true
      messageId: string
      channelId: string
      channel?: {
        id: string
        type: string | null
        serverId: string | null
        parentChannelId: string | null
        parentMessageId: string | null
      }
    }
  | { ok: false; status: number; error: string }

function asciiNoCase(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase())
}

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++
        results[index] = await fn(items[index]!)
      }
    }),
  )
  return results
}

export function resolveTargetErrorResponse(
  resolved: Extract<ApiTargetResolution, { error: 400 | 403 | 404 }>,
): Response {
  return Response.json(
    { error: resolved.message, ...(resolved.hint ? { hint: resolved.hint } : {}) },
    { status: resolved.error },
  )
}

export async function resolveTargetForMember(
  db: Database,
  userId: string,
  ref: string,
): Promise<ApiTargetResolution> {
  let parsed: ReturnType<typeof parseRef>
  try {
    parsed = parseRef(ref)
  } catch {
    return { error: 400, message: "malformed channel ref" }
  }

  if (parsed.seq !== undefined) {
    return {
      error: 400,
      message: "channel ref must not pin a specific message (#N) — use a separate seq field",
    }
  }

  if (parsed.server === DM_SERVER) {
    if (parsed.threadRootSeq !== undefined) {
      return { error: 404, message: "DM threads are not supported" }
    }
    const handle = parseNameAndTag(parsed.channel)
    if (!handle) {
      return { error: 400, message: "invalid DM handle, expected name#0042" }
    }
    const peer = await queries.user.getUserByNameAndDiscriminator(
      db,
      handle.name,
      handle.discriminator,
    )
    if (!peer) {
      return { error: 404, message: "user not found" }
    }
    const existing = await queries.communityDm.getDMBetween(db, userId, peer.id)
    if (existing) return { kind: "dm", channelId: existing.id, otherUserId: peer.id }
    return { error: 404, message: "dm not found" }
  }

  if (parsed.server === GROUP_SERVER) {
    if (!GROUP_DM_ID_RE.test(parsed.channel)) {
      return { error: 400, message: "invalid group ref, expected /.group/<8-char-id>" }
    }
    const group = await withD1Retry(() => queries.communityChannel.getChannel(db, parsed.channel), {
      route: "community/resolve-ref:group-dm",
    })
    if (!group || !isGroupDm(group.type)) return { error: 404, message: "group not found" }
    const isMember = await withD1Retry(
      () => queries.communityChannel.isChannelMember(db, group.id, userId, "access"),
      { route: "community/resolve-ref:group-member" },
    )
    if (!isMember) return { error: 404, message: "group not found" }

    if (parsed.threadRootSeq === undefined) {
      return { kind: "channel", channelId: group.id }
    }

    const rootMessage = await withD1Retry(
      () =>
        queries.communityMessage.getMessageByChannelAndSeq(
          db,
          { channelId: group.id },
          parsed.threadRootSeq!,
        ),
      { route: "community/resolve-ref:group-root-message" },
    )
    if (!rootMessage || parsed.threadRootSeq === 0) {
      return {
        error: 404,
        message: `no message with seq #${parsed.threadRootSeq} in this channel`,
      }
    }

    const existingThread = await withD1Retry(
      () => queries.communityChannel.getThreadChannelByParentMessage(db, group.id, rootMessage.id),
      { route: "community/resolve-ref:group-thread" },
    )
    if (existingThread) return { kind: "channel", channelId: existingThread.id }
    return { error: 404, message: "thread not found" }
  }

  const servers = await withD1Retry(
    () => queries.communityServer.resolveServerByNameForMember(db, userId, parsed.server),
    { route: "community/resolve-ref:server" },
  )
  if (servers.length === 0) return { error: 404, message: "server not found" }
  const serverId = servers[0]!.id

  const matches = await withD1Retry(
    () => queries.communityChannel.resolveChannelByNameForMember(db, serverId, userId, parsed.channel),
    { route: "community/resolve-ref:channel" },
  )
  if (matches.length === 0) return { error: 404, message: `channel not found: ${parsed.channel}` }
  const channel = matches[0]!

  if (parsed.threadRootSeq === undefined) {
    return { kind: "channel", channelId: channel.id }
  }

  if (channel.parentChannelId) {
    return { error: 400, message: "can't start a thread inside a thread or forum post" }
  }

  const rootMessage = await withD1Retry(
    () =>
      queries.communityMessage.getMessageByChannelAndSeq(
        db,
        { channelId: channel.id },
        parsed.threadRootSeq!,
      ),
    { route: "community/resolve-ref:root-message" },
  )
  if (!rootMessage || parsed.threadRootSeq === 0) {
    return {
      error: 404,
      message: `no message with seq #${parsed.threadRootSeq} in this channel`,
    }
  }

  const existingThread = await withD1Retry(
    () => queries.communityChannel.getThreadChannelByParentMessage(db, channel.id, rootMessage.id),
    { route: "community/resolve-ref:thread" },
  )
  if (existingThread) return { kind: "channel", channelId: existingThread.id }
  return { error: 404, message: "thread not found" }
}

export async function resolveMessageRefForBot(
  db: Database,
  userId: string,
  raw: unknown,
  opts: { requireSurfaceAccess: boolean },
): Promise<ApiResolveMessageRefResult> {
  const body = (raw ?? {}) as { channel?: unknown; seq?: unknown }
  const ref = typeof body.channel === "string" ? body.channel : ""
  const seq = typeof body.seq === "number" ? body.seq : Number.NaN
  if (!ref) return { ok: false, status: 400, error: "channel ref required" }
  if (!Number.isSafeInteger(seq) || seq <= 0) {
    return { ok: false, status: 400, error: "valid seq required" }
  }

  const resolved = await resolveTargetForMember(db, userId, ref)
  if ("error" in resolved) {
    return { ok: false, status: resolved.error, error: resolved.message }
  }

  const isRealDb = typeof (db as { select?: unknown })?.select === "function"
  if (opts.requireSurfaceAccess && isRealDb) {
    const [access, message] = await Promise.all([
      requireMessageSurfaceAccess(db, resolved.channelId, userId),
      queries.communityMessage.getMessageIdentityByChannelAndSeq(
        db,
        { channelId: resolved.channelId },
        seq,
      ),
    ])
    if (!access.ok) {
      return { ok: false, status: access.status, error: access.error }
    }
    if (!message) return { ok: false, status: 404, error: "message not found" }
    return {
      ok: true,
      messageId: message.id,
      channelId: message.channelId,
      channel: {
        id: access.value.channel.id,
        type: access.value.channel.type,
        serverId: access.value.channel.serverId,
        parentChannelId: access.value.channel.parentChannelId,
        parentMessageId: access.value.channel.parentMessageId,
      },
    }
  }

  let channel:
    | {
        id: string
        type: string | null
        serverId: string | null
        parentChannelId: string | null
        parentMessageId: string | null
      }
    | undefined
  if (opts.requireSurfaceAccess) {
    const access = await requireMessageSurfaceAccess(db, resolved.channelId, userId)
    if (!access.ok) {
      return { ok: false, status: access.status, error: access.error }
    }
    if (access.value?.channel) {
      channel = {
        id: access.value.channel.id,
        type: access.value.channel.type,
        serverId: access.value.channel.serverId,
        parentChannelId: access.value.channel.parentChannelId,
        parentMessageId: access.value.channel.parentMessageId,
      }
    }
  }

  const message = await queries.communityMessage.getMessageIdentityByChannelAndSeq(
    db,
    { channelId: resolved.channelId },
    seq,
  )
  if (!message) return { ok: false, status: 404, error: "message not found" }
  return {
    ok: true,
    messageId: message.id,
    channelId: message.channelId,
    ...(channel ? { channel } : {}),
  }
}

export function parseChannelRefDestination(ref: string) {
  try {
    const parsed = parseRef(ref)
    if (parsed.server === DM_SERVER) return null
    if (parsed.server === GROUP_SERVER) {
      if (!GROUP_DM_ID_RE.test(parsed.channel)) return null
      return {
        ref: formatRef({ ...parsed, seq: undefined }),
        server: GROUP_SERVER,
        serverName: "",
        channel: parsed.channel,
        threadRootSeq: parsed.threadRootSeq,
        messageSeq: parsed.seq,
        isGroup: true as const,
      }
    }
    const handle = parseNameAndTag(parsed.server)
    if (!handle) return null
    const server = `${asciiNoCase(handle.name)}#${handle.discriminator}`
    return {
      ref: formatRef({ ...parsed, server, seq: undefined }),
      server,
      serverName: handle.name,
      channel: parsed.channel,
      threadRootSeq: parsed.threadRootSeq,
      messageSeq: parsed.seq,
      isGroup: false as const,
    }
  } catch {
    return null
  }
}

function serverResourceFromRow(
  row: {
    id: string
    name: string
    discriminator: string
    description: string | null
    ownerId: string
    icon: string | null
    official: boolean
    role?: string | null
  },
  position: number,
  role?: string | null,
): CommunityServerResource {
  return CommunityServerResourceSchema.parse({
    id: row.id,
    position,
    name: row.name,
    discriminator: row.discriminator,
    description: row.description ?? "",
    ownerId: row.ownerId,
    icon: serverIconUrl(row),
    official: row.official,
    isOwner: isServerOwner(role ?? row.role ?? "member"),
  })
}

export async function resolveChannelRefTargetsBatch(
  db: Database,
  viewerId: string,
  rawRefs: readonly string[],
): Promise<CommunityMessageRefs> {
  const destinations = new Map<string, NonNullable<ReturnType<typeof parseChannelRefDestination>>>()
  for (const rawRef of rawRefs) {
    const destination = parseChannelRefDestination(rawRef)
    if (!destination || destinations.has(destination.ref)) continue
    destinations.set(destination.ref, destination)
    if (destinations.size >= MAX_BATCH_CHANNEL_REFS) break
  }
  if (destinations.size === 0) {
    return { servers: [], channels: [], resolvedRefs: [] }
  }

  const hasServerDestinations = [...destinations.values()].some((d) => !d.isGroup)
  const hasGroupDestinations = [...destinations.values()].some((d) => d.isGroup)
  const [userServers, userGroups] = await Promise.all([
    hasServerDestinations
      ? withD1Retry(() => queries.communityServer.listUserServers(db, viewerId), {
          route: "community/messages:refs-servers",
        })
      : Promise.resolve([]),
    hasGroupDestinations
      ? withD1Retry(() => queries.communityGroupDm.listGroupDMs(db, viewerId), {
          route: "community/messages:refs-groups",
        })
      : Promise.resolve([]),
  ])
  const groupById = new Map(userGroups.map((g) => [g.id, g]))
  const serverByHandle = new Map<
    string,
    { row: (typeof userServers)[number]; position: number }
  >()
  for (let position = 0; position < userServers.length; position++) {
    const row = userServers[position]!
    serverByHandle.set(`${asciiNoCase(row.name)}#${row.discriminator}`, { row, position })
  }

  const outcomes = new Map<string, CommunityResolvedChannelRef>()
  const channelNamesByServerId = new Map<string, Set<string>>()

  for (const [refKey, destination] of destinations) {
    if (destination.isGroup) continue
    const match = serverByHandle.get(destination.server)
    if (!match) {
      outcomes.set(refKey, { ref: refKey, status: "missing" })
      continue
    }
    let names = channelNamesByServerId.get(match.row.id)
    if (!names) {
      names = new Set()
      channelNamesByServerId.set(match.row.id, names)
    }
    names.add(destination.channel)
  }

  type ParentAccessEntry = Awaited<
    ReturnType<typeof queries.communityChannel.resolveTopLevelChannelsForRefBatch>
  >[number]
  const parentByServerAndName = new Map<string, ParentAccessEntry>()
  if (channelNamesByServerId.size > 0) {
    const parentBatches = await mapBounded(
      [...channelNamesByServerId.entries()],
      MAX_BATCH_CONCURRENCY,
      ([serverId, names]) =>
        withD1Retry(
          () =>
            queries.communityChannel.resolveTopLevelChannelsForRefBatch(db, serverId, viewerId, [
              ...names,
            ]),
          { route: "community/messages:refs-channels" },
        ),
    )
    for (const batch of parentBatches) {
      for (const entry of batch) {
        if (entry.channel.serverId && entry.channel.name !== null) {
          parentByServerAndName.set(`${entry.channel.serverId}\0${entry.channel.name}`, entry)
        }
      }
    }
  }

  const serversOut = new Map<string, CommunityServerResource>()
  const channelsOut = new Map<string, CommunityChannelResource>()

  type PendingThreadRef = {
    refKey: string
    serverId: string | null
    server: (typeof userServers)[number] | null
    serverPosition: number
    parentChannel: ParentAccessEntry["channel"]
    threadRootSeq: number
  }
  const pendingThreads: PendingThreadRef[] = []
  const seqsByParentChannelId = new Map<string, Set<number>>()

  for (const [refKey, destination] of destinations) {
    if (outcomes.has(refKey)) continue
    if (destination.isGroup) {
      const group = groupById.get(destination.channel)
      if (!group) {
        outcomes.set(refKey, { ref: refKey, status: "missing" })
        continue
      }
      const fallbackName =
        group.channel.name
        || group.memberPreviews
          .slice(0, 3)
          .map((m) => m.name)
          .filter(Boolean)
          .join(", ")
        || null
      const groupChannelForRef = { ...group.channel, name: fallbackName }
      if (destination.threadRootSeq === undefined) {
        channelsOut.set(group.id, communityChannelResourceFromStorage(groupChannelForRef))
        outcomes.set(refKey, { ref: refKey, status: "ready", serverId: null, channelId: group.id })
        continue
      }
      if (destination.threadRootSeq === 0) {
        outcomes.set(refKey, { ref: refKey, status: "missing" })
        continue
      }
      pendingThreads.push({
        refKey,
        serverId: null,
        server: null,
        serverPosition: 0,
        parentChannel: groupChannelForRef as ParentAccessEntry["channel"],
        threadRootSeq: destination.threadRootSeq,
      })
      let seqs = seqsByParentChannelId.get(group.id)
      if (!seqs) {
        seqs = new Set()
        seqsByParentChannelId.set(group.id, seqs)
      }
      seqs.add(destination.threadRootSeq)
      continue
    }
    const serverMatch = serverByHandle.get(destination.server)!
    const parentEntry = parentByServerAndName.get(`${serverMatch.row.id}\0${destination.channel}`)
    if (!parentEntry) {
      outcomes.set(refKey, { ref: refKey, status: "missing" })
      continue
    }
    const hasAccess = parentEntry.isPrivate
      ? canSeePrivateChannel({
          isCreator: parentEntry.isCreator,
          isChannelMember: parentEntry.isChannelMember,
        })
      : true
    if (!hasAccess) {
      outcomes.set(refKey, { ref: refKey, status: "forbidden" })
      continue
    }
    if (destination.threadRootSeq === undefined) {
      serversOut.set(serverMatch.row.id, serverResourceFromRow(serverMatch.row, serverMatch.position))
      channelsOut.set(
        parentEntry.channel.id,
        communityChannelResourceFromStorage(parentEntry.channel),
      )
      outcomes.set(refKey, {
        ref: refKey,
        status: "ready",
        serverId: serverMatch.row.id,
        channelId: parentEntry.channel.id,
      })
      continue
    }
    if (destination.threadRootSeq === 0) {
      outcomes.set(refKey, { ref: refKey, status: "missing" })
      continue
    }
    pendingThreads.push({
      refKey,
      serverId: serverMatch.row.id,
      server: serverMatch.row,
      serverPosition: serverMatch.position,
      parentChannel: parentEntry.channel,
      threadRootSeq: destination.threadRootSeq,
    })
    let seqs = seqsByParentChannelId.get(parentEntry.channel.id)
    if (!seqs) {
      seqs = new Set()
      seqsByParentChannelId.set(parentEntry.channel.id, seqs)
    }
    seqs.add(destination.threadRootSeq)
  }

  if (pendingThreads.length > 0) {
    const rootBatches = await mapBounded(
      [...seqsByParentChannelId.entries()],
      MAX_BATCH_CONCURRENCY,
      ([parentChannelId, seqs]) =>
        withD1Retry(
          () => queries.communityMessage.listMessagesByChannelAndSeqs(db, parentChannelId, [...seqs]),
          { route: "community/messages:refs-roots" },
        ),
    )
    const rootIdByChannelAndSeq = new Map<string, string>()
    const rootIdsByParentChannelId = new Map<string, Set<string>>()
    for (const batch of rootBatches) {
      for (const row of batch) {
        rootIdByChannelAndSeq.set(`${row.channelId}\0${row.seq}`, row.id)
        let ids = rootIdsByParentChannelId.get(row.channelId)
        if (!ids) {
          ids = new Set()
          rootIdsByParentChannelId.set(row.channelId, ids)
        }
        ids.add(row.id)
      }
    }

    const threadByParentAndMsgId = new Map<
      string,
      Awaited<ReturnType<typeof queries.communityChannel.listChildChannelsByParentMessageIds>>[number]
    >()
    if (rootIdsByParentChannelId.size > 0) {
      const threadBatches = await mapBounded(
        [...rootIdsByParentChannelId.entries()],
        MAX_BATCH_CONCURRENCY,
        ([parentChannelId, messageIds]) =>
          withD1Retry(
            () =>
              queries.communityChannel.listChildChannelsByParentMessageIds(
                db,
                parentChannelId,
                [...messageIds],
                null,
              ),
            { route: "community/messages:refs-threads" },
          ),
      )
      for (const batch of threadBatches) {
        for (const thread of batch) {
          if (thread.parentChannelId && thread.parentMessageId) {
            threadByParentAndMsgId.set(`${thread.parentChannelId}\0${thread.parentMessageId}`, thread)
          }
        }
      }
    }

    for (const item of pendingThreads) {
      const rootId = rootIdByChannelAndSeq.get(`${item.parentChannel.id}\0${item.threadRootSeq}`)
      if (!rootId) {
        outcomes.set(item.refKey, { ref: item.refKey, status: "missing" })
        continue
      }
      const thread = threadByParentAndMsgId.get(`${item.parentChannel.id}\0${rootId}`)
      if (!thread || thread.serverId !== item.serverId) {
        outcomes.set(item.refKey, { ref: item.refKey, status: "missing" })
        continue
      }
      if (item.serverId && item.server) {
        serversOut.set(item.serverId, serverResourceFromRow(item.server, item.serverPosition))
      }
      channelsOut.set(
        item.parentChannel.id,
        communityChannelResourceFromStorage(item.parentChannel),
      )
      channelsOut.set(thread.id, communityChannelResourceFromStorage(thread))
      outcomes.set(item.refKey, {
        ref: item.refKey,
        status: "ready",
        serverId: item.serverId,
        channelId: thread.id,
      })
    }
  }

  return CommunityMessageRefsSchema.parse({
    servers: [...serversOut.values()],
    channels: [...channelsOut.values()],
    resolvedRefs: [...destinations.keys()].flatMap((refKey) => {
      const outcome = outcomes.get(refKey)
      return outcome ? [outcome] : []
    }),
  })
}

export async function resolveChannelRefTarget(
  db: Database,
  userId: string,
  ref: string,
): Promise<ApiChannelRefTargetResult> {
  const destination = parseChannelRefDestination(ref)
  if (!destination) return { error: 400 }

  if (typeof (db as { select?: unknown })?.select === "function") {
    const batch = await resolveChannelRefTargetsBatch(db, userId, [destination.ref])
    const outcome = batch.resolvedRefs[0]
    if (!outcome || outcome.status === "missing") return { error: 404 }
    if (outcome.status === "forbidden") return { error: 403 }
    if (outcome.status !== "ready") return { error: 404 }
    const channel = batch.channels.find((c) => c.id === outcome.channelId)
    if (!channel) return { error: 404 }
    if (destination.isGroup) {
      const parentChannel = channel.parentChannelId
        ? batch.channels.find((c) => c.id === channel.parentChannelId)
        : channel
      const groupDisplayName = parentChannel?.name || "Group"
      const channelName =
        channel.id === parentChannel?.id ? groupDisplayName : (channel.name ?? groupDisplayName)
      return {
        target: {
          server: null,
          channel: { id: channel.id, name: channelName, parentChannelId: channel.parentChannelId },
        },
        resources: { servers: [], channels: batch.channels },
      }
    }
    const server = outcome.serverId
      ? batch.servers.find((s) => s.id === outcome.serverId)
      : undefined
    const serverName = server?.name ?? destination.serverName
    return {
      target: {
        server: { id: outcome.serverId!, name: serverName },
        channel: { id: channel.id, name: channel.name ?? "", parentChannelId: channel.parentChannelId },
      },
      ...(server
        ? { resources: { servers: [{ ...server, position: 0 }], channels: batch.channels } }
        : {}),
    }
  }

  const base = await resolveTargetForMember(
    db,
    userId,
    formatRef({ server: destination.server, channel: destination.channel }),
  )
  if ("error" in base) return { error: base.error }
  if (base.kind !== "channel") return { error: 400 }
  const parentAccess = await requireChannelAccess(db, base.channelId, userId)
  if (!parentAccess.ok) return { error: 403 }
  const parentChannel = parentAccess.value.channel
  let channel = parentChannel
  let role = parentAccess.value.member.role
  if (destination.threadRootSeq !== undefined) {
    if (destination.threadRootSeq === 0) return { error: 404 }
    const root = await withD1Retry(
      () =>
        queries.communityMessage.getMessageByChannelAndSeq(
          db,
          { channelId: parentChannel.id },
          destination.threadRootSeq!,
        ),
      { route: "community/channel-ref:root" },
    )
    if (!root) return { error: 404 }
    const thread = await withD1Retry(
      () => queries.communityChannel.getThreadChannelByParentMessage(db, parentChannel.id, root.id),
      { route: "community/channel-ref:thread" },
    )
    if (!thread) return { error: 404 }
    const access = await requireChannelAccess(db, thread.id, userId)
    if (!access.ok) return { error: 403 }
    channel = access.value.channel
    role = access.value.member.role
  }
  if (destination.isGroup) {
    const rawChannels = channel.id === parentChannel.id ? [channel] : [parentChannel, channel]
    let groupDisplayName = parentChannel.name
    if (!groupDisplayName) {
      const members = await withD1Retry(
        () => queries.communityGroupDm.listGroupDmMembersWithMeta(db, parentChannel.id),
        { route: "community/channel-ref:group-members" },
      )
      groupDisplayName =
        members
          .slice(0, 3)
          .map((m) => m.name)
          .filter(Boolean)
          .join(", ") || "Group"
    }
    const channelName =
      channel.id === parentChannel.id ? groupDisplayName : (channel.name ?? groupDisplayName)
    return {
      target: {
        server: null,
        channel: { id: channel.id, name: channelName, parentChannelId: channel.parentChannelId },
      },
      resources: {
        servers: [],
        channels: rawChannels.map((raw) => communityChannelResourceFromStorage(raw)),
      },
    }
  }
  const serverRow = await withD1Retry(
    () => queries.communityServer.getServer(db, channel.serverId!),
    { route: "community/channel-ref:server" },
  )
  const serverName = serverRow?.name ?? destination.serverName
  const channels = new Map<string, CommunityChannelResource>()
  const rawChannels = channel.id === parentChannel.id ? [channel] : [parentChannel, channel]
  let resources: ApiChannelRefResources | undefined
  if (serverRow) {
    for (const raw of rawChannels) {
      channels.set(raw.id, communityChannelResourceFromStorage(raw))
    }
    resources = {
      servers: [serverResourceFromRow(serverRow, 0, role)],
      channels: [...channels.values()],
    }
  }
  return {
    target: {
      server: { id: channel.serverId!, name: serverName },
      channel: { id: channel.id, name: channel.name, parentChannelId: channel.parentChannelId },
    },
    ...(resources ? { resources } : {}),
  }
}
