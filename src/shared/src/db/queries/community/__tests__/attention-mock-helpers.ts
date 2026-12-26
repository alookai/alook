import type { Mock } from "vitest"

export interface AttentionDiscoveryMockFns {
  visible: Mock
  readableDmIds: Mock
  readableDmSummaries: Mock
  dms: Mock
  groupDmIds: Mock
  notificationSettings: Mock
  friends: Mock
}

export interface AttentionUnreadBucketMockFns {
  channels: Mock
  dms: Mock
  groupDms: Mock
  groupDmThreads: Mock
}

export function buildDiscoveryMockSlot(mocks: AttentionDiscoveryMockFns) {
  return (plan: any) => {
    const slot = plan.add(
      Promise.resolve().then(async () => {
        const [
          visibleTopLevelChannels,
          dmChannelIds,
          dmSummaries,
          unreadDms,
          groupDmChannelIds,
          settings,
          friends,
        ] = await Promise.all([
          mocks.visible(),
          mocks.readableDmIds(),
          mocks.readableDmSummaries(),
          mocks.dms(),
          mocks.groupDmIds(),
          mocks.notificationSettings(),
          mocks.friends(),
        ])
        const dmPeerByChannelId = new Map<string, any>()
        for (const r of [...(unreadDms ?? []), ...(dmSummaries ?? [])]) {
          if (r.channelId) dmPeerByChannelId.set(r.channelId, r)
        }
        return {
          rawFriendships: (friends ?? []).map((f: any) => ({
            id: f.id,
            status: "pending",
            requesterId: f.userId,
            addresseeId: "user_1",
            createdAt: f.createdAt,
            reqName: f.name,
            reqDiscriminator: f.discriminator,
            reqImage: f.image,
            reqAvatarVersion: f.avatarVersion,
          })),
          discovery: {
            visibleTopLevelChannels: visibleTopLevelChannels ?? [],
            candidateTopLevelIds: (visibleTopLevelChannels ?? []).map((c: any) => c.id),
            dmChannelIds: dmChannelIds ?? [],
            candidateDmIds: dmChannelIds ?? [],
            dmPeerByChannelId,
            groupDmChannelIds: groupDmChannelIds ?? [],
            candidateGroupDmIds: groupDmChannelIds ?? [],
            candidateServerThreads: [],
            candidateGroupDmThreads: [],
            channelById: new Map(),
            serverSummaryById: new Map(),
            notificationSettings: {
              byChannelId: settings?.byChannelId ?? new Map(),
              byServerId: settings?.byServerId ?? new Map(),
              serverDefaultByServerId: settings?.serverDefaultByServerId ?? new Map(),
              channelDefaultByChannelId: settings?.channelDefaultByChannelId ?? new Map(),
            },
          },
        }
      }),
    )
    return (res: any) => res.get(slot)
  }
}

export function createUnreadBucketSlotAdder(mocks: AttentionUnreadBucketMockFns) {
  let callIndex = 0
  return (plan: any) => {
    const idx = callIndex++ % 4
    const fn = [mocks.channels, mocks.dms, mocks.groupDms, mocks.groupDmThreads][idx]!
    const slot = plan.add(Promise.resolve().then(() => fn()))
    return (res: any) => res.get(slot) ?? []
  }
}

export function mapMockUnreadMentionRow(r: any, defaultServerId: string | null) {
  return {
    mentionId: r.mention.id,
    mentionKind: r.mention.kind,
    mentionCreatedAt: r.message.createdAt,
    msgId: r.message.id,
    msgChannelId: r.message.channelId,
    msgType: r.message.type,
    msgSeq: r.message.seq,
    msgCreatedAt: r.message.createdAt,
    msgContent: r.message.content,
    channelServerId: defaultServerId !== null ? (r.message.serverId ?? defaultServerId) : null,
    channelParentChannelId: defaultServerId !== null ? (r.message.parentChannelId ?? null) : null,
    authorId: r.author.id,
    authorName: r.author.name,
    authorDiscriminator: r.author.discriminator,
    authorImage: r.author.image,
    authorAvatarVersion: r.author.avatarVersion,
  }
}

export function createMockGroupDmSummaryLoader(fn: Mock) {
  return (db: unknown, ids: unknown, opts?: { plan?: any }) => {
    if (opts?.plan) {
      const slot = opts.plan.add(Promise.resolve().then(() => fn(db, ids)))
      return (res: any) => res.get(slot) ?? []
    }
    return fn(db, ids)
  }
}

export function createMockForumOpenersSlotAdder(fn: Mock) {
  return (plan: any, ...args: unknown[]) => {
    const slot = plan.add(Promise.resolve().then(() => fn(...args)))
    return (res: any) => res.get(slot) ?? []
  }
}

export const mockBatchDb = {
  batch: (stmts: Promise<unknown>[]) => Promise.all(stmts),
} as never
