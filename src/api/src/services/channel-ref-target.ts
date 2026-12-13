import {
  canSeePrivateChannel,
  communityChannelResourceFromStorage,
  CommunityMessageRefsSchema,
  CommunityServerResourceSchema,
  DM_SERVER,
  extractChannelRefsFromText,
  formatRef,
  GROUP_DM_ID_RE,
  GROUP_SERVER,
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

const MAX_BATCH_CHANNEL_REFS = 100

function asciiNoCase(value: string): string {
  return value.replace(/[A-Z]/g, (char) => char.toLowerCase())
}

function parseChannelRefDestination(ref: string) {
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
    const parentBatches = await Promise.all(
      [...channelNamesByServerId.entries()].map(([serverId, names]) =>
        withD1Retry(
          () =>
            queries.communityChannel.resolveTopLevelChannelsForRefBatch(db, serverId, viewerId, [
              ...names,
            ]),
          { route: "community/messages:refs-channels" },
        ),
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

  interface PendingThreadRef {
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
    const rootBatches = await Promise.all(
      [...seqsByParentChannelId.entries()].map(([parentChannelId, seqs]) =>
        withD1Retry(
          () =>
            queries.communityMessage.listMessagesByChannelAndSeqs(db, parentChannelId, [...seqs]),
          { route: "community/messages:refs-roots" },
        ),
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
      const threadBatches = await Promise.all(
        [...rootIdsByParentChannelId.entries()].map(([parentChannelId, messageIds]) =>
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

  return CommunityMessageRefsSchema.parse({
    servers: [...serversOut.values()],
    channels: [...channelsOut.values()],
    resolvedRefs: [...destinations.keys()].flatMap((refKey) => {
      const outcome = outcomes.get(refKey)
      return outcome ? [outcome] : []
    }),
  })
}

export function resolveMessagePageRefs(
  db: Database,
  viewerId: string,
  messages: readonly { content?: string | null }[],
): Promise<CommunityMessageRefs> {
  const rawRefs: string[] = []
  for (const message of messages) {
    if (typeof message.content === "string" && message.content.includes("/")) {
      rawRefs.push(...extractChannelRefsFromText(message.content))
    }
  }
  return resolveChannelRefTargetsBatch(db, viewerId, rawRefs)
}
