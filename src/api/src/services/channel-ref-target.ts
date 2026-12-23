import { canSeePrivateChannel, communityChannelResourceFromStorage, CommunityMessageRefsSchema, CommunityServerResourceSchema, DM_SERVER, extractChannelRefsFromText, formatRef, GROUP_DM_ID_RE, GROUP_SERVER, isServerOwner, parseNameAndTag, parseRef, WORK_SERVER, type CommunityChannelResource, type CommunityMessageRefs, type CommunityResolvedChannelRef, type CommunityServerResource } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { serverIconUrl } from "./list-channels"

const MAX_BATCH_CHANNEL_REFS = 100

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
    ReturnType<typeof queries.communityBatchRefReads.batchResolveRefContainersAndTopLevelChannels>
  >["topLevelChannels"][number]

  const groupById = new Map<string, GroupSummary>()
  const serverByHandle = new Map<string, { row: ServerSummary; position: number }>()
  const outcomes = new Map<string, CommunityResolvedChannelRef>()
  const parentByServerAndName = new Map<string, ParentAccessEntry>()

  const serverLookupsByHandle = new Map<
    string,
    { serverName: string; discriminator: string; channelNames: Set<string> }
  >()
  const serverThreadSeqs = new Map<
    string,
    { serverName: string; discriminator: string; channelName: string; seqs: Set<number> }
  >()
  const groupIds = new Set<string>()
  const groupThreadSeqs = new Map<string, Set<number>>()
  for (const destination of destinations.values()) {
    if (destination.isGroup) {
      groupIds.add(destination.channel)
      if (destination.threadRootSeq !== undefined && destination.threadRootSeq > 0) {
        let seqs = groupThreadSeqs.get(destination.channel)
        if (!seqs) {
          seqs = new Set()
          groupThreadSeqs.set(destination.channel, seqs)
        }
        seqs.add(destination.threadRootSeq)
      }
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
    if (destination.threadRootSeq !== undefined && destination.threadRootSeq > 0) {
      const key = `${destination.server}\0${destination.channel}`
      let entry = serverThreadSeqs.get(key)
      if (!entry) {
        entry = {
          serverName: lookup.serverName,
          discriminator: lookup.discriminator,
          channelName: destination.channel,
          seqs: new Set(),
        }
        serverThreadSeqs.set(key, entry)
      }
      entry.seqs.add(destination.threadRootSeq)
    }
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
        ...(serverThreadSeqs.size > 0
          ? {
              serverThreadLookups: [...serverThreadSeqs.values()].map((entry) => ({
                serverName: entry.serverName,
                discriminator: entry.discriminator,
                channelName: entry.channelName,
                seqs: [...entry.seqs],
              })),
            }
          : {}),
        ...(groupThreadSeqs.size > 0
          ? {
              groupThreadLookups: [...groupThreadSeqs.entries()].map(([groupId, seqs]) => ({
                groupId,
                seqs: [...seqs],
              })),
            }
          : {}),
      }),
    { route: "community/messages:refs-containers-channels" },
  )
  for (let position = 0; position < wave1.servers.length; position++) {
    const row = wave1.servers[position]!
    serverByHandle.set(`${asciiNoCase(row.name)}#${row.discriminator}`, { row, position })
  }
  for (const group of wave1.groups) groupById.set(group.id, group)
  for (const entry of wave1.topLevelChannels) {
    if (entry.channel.serverId && entry.channel.name !== null) {
      parentByServerAndName.set(`${entry.channel.serverId}\0${entry.channel.name}`, entry)
    }
  }
  for (const [refKey, destination] of destinations) {
    if (!destination.isGroup && !serverByHandle.has(destination.server)) {
      outcomes.set(refKey, { ref: refKey, status: "missing" })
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
    const threadRows =
      wave1.threadChannels !== undefined
        ? wave1.threadChannels
        : await withD1Retry(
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
