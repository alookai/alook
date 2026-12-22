import { canSeePrivateChannel, communityChannelResourceFromStorage, CommunityMessageRefsSchema, CommunityServerResourceSchema, DM_SERVER, extractChannelRefsFromText, formatRef, GROUP_DM_ID_RE, GROUP_SERVER, isServerOwner, parseNameAndTag, parseRef, WORK_SERVER, type CommunityChannelResource, type CommunityMessageRefs, type CommunityResolvedChannelRef, type CommunityServerResource } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { serverIconUrl } from "./list-channels"
import { requireChannelAccess } from "./permissions"
import { resolveTargetForMember } from "./resolve-ref"

const MAX_BATCH_CHANNEL_REFS = 100
const MAX_BATCH_CONCURRENCY = 6

interface ApiChannelRefResources {
  servers: CommunityServerResource[]
  channels: CommunityChannelResource[]
}

interface ApiChannelRefTarget {
  server: { id: string; name: string } | null
  channel: { id: string; name: string; parentChannelId: string | null }
}

export type ApiChannelRefTargetResult =
  | { target: ApiChannelRefTarget; resources?: ApiChannelRefResources }
  | { error: 400 | 403 | 404 }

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

function parseChannelRefDestination(ref: string) {
  try {
    const parsed = parseRef(ref)
    if (parsed.server === DM_SERVER || parsed.server === WORK_SERVER) return null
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

async function resolveChannelRefTargetsBatch(
  db: Database,
  viewerId: string,
  rawRefs: readonly string[],
): Promise<CommunityMessageRefs> {
  const destinations = new Map<
    string,
    NonNullable<ReturnType<typeof parseChannelRefDestination>>
  >()
  for (const rawRef of rawRefs) {
    const destination = parseChannelRefDestination(rawRef)
    if (!destination || destinations.has(destination.ref)) continue
    destinations.set(destination.ref, destination)
    if (destinations.size >= MAX_BATCH_CHANNEL_REFS) break
  }
  if (destinations.size === 0) {
    return { servers: [], channels: [], resolvedRefs: [] }
  }

  const canRefBatch =
    typeof (db as { select?: unknown })?.select === "function"
    && typeof queries.communityBatchRefReads?.batchResolveRefContainersAndTopLevelChannels === "function"
    && typeof queries.communityBatchRefReads?.batchResolveThreadChannelsByRootSeqs === "function"

  type ServerSummary = {
    id: string
    name: string
    discriminator: string
    description: string | null
    ownerId: string
    icon: string | null
    official: boolean
    role?: string | null
  }
  type GroupSummary = {
    id: string
    channel: Record<string, unknown> & { name?: string | null }
    memberPreviews: ReadonlyArray<{ name: string }>
  }
  type ParentAccessEntry = Awaited<
    ReturnType<typeof queries.communityChannel.resolveTopLevelChannelsForRefBatch>
  >[number]

  const groupById = new Map<string, GroupSummary>()
  const serverByHandle = new Map<string, { row: ServerSummary; position: number }>()
  const outcomes = new Map<string, CommunityResolvedChannelRef>()
  const parentByServerAndName = new Map<string, ParentAccessEntry>()

  if (canRefBatch) {
    const serverLookupsByHandle = new Map<
      string,
      { serverName: string; discriminator: string; channelNames: Set<string> }
    >()
    const groupIds = new Set<string>()
    for (const destination of destinations.values()) {
      if (destination.isGroup) {
        groupIds.add(destination.channel)
        continue
      }
      let lookup = serverLookupsByHandle.get(destination.server)
      if (!lookup) {
        const hashIdx = destination.server.lastIndexOf("#")
        lookup = {
          serverName: destination.serverName,
          discriminator: destination.server.slice(hashIdx + 1),
          channelNames: new Set(),
        }
        serverLookupsByHandle.set(destination.server, lookup)
      }
      lookup.channelNames.add(destination.channel)
    }

    const wave1 = await withD1Retry(
      () =>
        queries.communityBatchRefReads.batchResolveRefContainersAndTopLevelChannels(db, {
          viewerId,
          serverLookups: [...serverLookupsByHandle.values()].map((entry) => ({
            serverName: entry.serverName,
            discriminator: entry.discriminator,
            channelNames: [...entry.channelNames],
          })),
          groupIds: [...groupIds],
        }),
      { route: "community/messages:refs-containers-channels" },
    )
    for (let position = 0; position < wave1.servers.length; position++) {
      const row = wave1.servers[position]!
      serverByHandle.set(`${asciiNoCase(row.name)}#${row.discriminator}`, { row, position })
    }
    for (const group of wave1.groups) {
      groupById.set(group.id, group)
    }
    for (const entry of wave1.topLevelChannels) {
      if (entry.channel.serverId && entry.channel.name !== null) {
        parentByServerAndName.set(`${entry.channel.serverId}\0${entry.channel.name}`, entry)
      }
    }
    for (const [refKey, destination] of destinations) {
      if (destination.isGroup) continue
      if (!serverByHandle.has(destination.server)) {
        outcomes.set(refKey, { ref: refKey, status: "missing" })
      }
    }
  } else {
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
    for (const group of userGroups) {
      groupById.set(group.id, group)
    }
    for (let position = 0; position < userServers.length; position++) {
      const row = userServers[position]!
      serverByHandle.set(`${asciiNoCase(row.name)}#${row.discriminator}`, { row, position })
    }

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
  }

  const serversOut = new Map<string, CommunityServerResource>()
  const channelsOut = new Map<string, CommunityChannelResource>()

  interface PendingThreadRef {
    refKey: string
    serverId: string | null
    server: ServerSummary | null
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
      outcomes.set(refKey, { ref: refKey, status: "missing" })
      continue
    }
    if (destination.threadRootSeq === undefined) {
      serversOut.set(
        serverMatch.row.id,
        serverResourceFromRow(serverMatch.row, serverMatch.position),
      )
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
    if (canRefBatch) {
      const threadRows = await withD1Retry(
        () =>
          queries.communityBatchRefReads.batchResolveThreadChannelsByRootSeqs(
            db,
            [...seqsByParentChannelId.entries()].map(([parentChannelId, seqs]) => ({
              parentChannelId,
              seqs: [...seqs],
            })),
          ),
        { route: "community/messages:refs-threads" },
      )
      const threadByParentAndSeq = new Map<string, ParentAccessEntry["channel"]>()
      for (const row of threadRows) {
        const { rootSeq, ...thread } = row
        if (thread.parentChannelId) {
          threadByParentAndSeq.set(`${thread.parentChannelId}\0${rootSeq}`, thread)
        }
      }
      for (const item of pendingThreads) {
        const thread = threadByParentAndSeq.get(`${item.parentChannel.id}\0${item.threadRootSeq}`)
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
    } else {
      const rootBatches = await mapBounded(
        [...seqsByParentChannelId.entries()],
        MAX_BATCH_CONCURRENCY,
        ([parentChannelId, seqs]) =>
          withD1Retry(
            () =>
              queries.communityMessage.listMessagesByChannelAndSeqs(db, parentChannelId, [...seqs]),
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
              threadByParentAndMsgId.set(
                `${thread.parentChannelId}\0${thread.parentMessageId}`,
                thread,
              )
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

function extractRawChannelRefs(messages: readonly { content?: string | null }[]): string[] {
  const rawRefs: string[] = []
  for (const message of messages) {
    if (typeof message.content === "string" && message.content.includes("/")) {
      rawRefs.push(...extractChannelRefsFromText(message.content))
    }
  }
  return rawRefs
}

export function resolveMessagePageRefs(
  db: Database,
  viewerId: string,
  messages: readonly { content?: string | null }[],
): Promise<CommunityMessageRefs> {
  return resolveChannelRefTargetsBatch(db, viewerId, extractRawChannelRefs(messages))
}

export async function mergeIncrementalMessagePageRefs(
  db: Database,
  viewerId: string,
  base: CommunityMessageRefs,
  extraMessages: readonly { content?: string | null }[],
): Promise<CommunityMessageRefs> {
  const remaining = MAX_BATCH_CHANNEL_REFS - base.resolvedRefs.length
  if (remaining <= 0 || extraMessages.length === 0) return base
  const seen = new Set(base.resolvedRefs.map((entry) => entry.ref))
  const extraRawRefs: string[] = []
  for (const rawRef of extractRawChannelRefs(extraMessages)) {
    const dest = parseChannelRefDestination(rawRef)
    if (!dest || seen.has(dest.ref)) continue
    seen.add(dest.ref)
    extraRawRefs.push(rawRef)
    if (extraRawRefs.length >= remaining) break
  }
  if (extraRawRefs.length === 0) return base
  const added = await resolveChannelRefTargetsBatch(db, viewerId, extraRawRefs)
  const servers = new Map(base.servers.map((server) => [server.id, server]))
  for (const server of added.servers) {
    if (!servers.has(server.id)) servers.set(server.id, server)
  }
  const channels = new Map(base.channels.map((channel) => [channel.id, channel]))
  for (const channel of added.channels) {
    if (!channels.has(channel.id)) channels.set(channel.id, channel)
  }
  return CommunityMessageRefsSchema.parse({
    servers: [...servers.values()],
    channels: [...channels.values()],
    resolvedRefs: [...base.resolvedRefs, ...added.resolvedRefs],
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
  if (!parentAccess.ok) return { error: 404 }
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
    if (!access.ok) return { error: 404 }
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
