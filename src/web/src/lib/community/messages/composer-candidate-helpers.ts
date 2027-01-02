import type { Msg } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"

export type ChannelRefCandidate = {
  id: string
  name: string
  serverId: string
  serverName: string
  serverDiscriminator: string // required public server identity suffix
}

export function toChannelRefCandidate(
  server: { id: string; name: string; discriminator: string },
  channel: { id: string; name: string },
): ChannelRefCandidate {
  return {
    id: channel.id,
    name: channel.name,
    serverId: server.id,
    serverName: server.name,
    serverDiscriminator: server.discriminator,
  }
}

const recentSpeakerOrderCache = new WeakMap<
  Member[],
  { recentIds: readonly string[]; result: Member[] }
>()

// Reorders channel @-mention candidates so recent speakers in the current
// conversation appear first (most recent speaker first), while members who
// have not spoken in the loaded window keep their existing relative order.
export function orderMembersByRecentSpeakers(
  members: Member[],
  messages: readonly Pick<Msg, "authorId" | "type">[],
): Member[] {
  if (members.length <= 1 || messages.length === 0) return members
  const memberByUserId = new Map<string, Member>()
  for (const member of members) {
    memberByUserId.set(member.userId, member)
  }
  const recent: Member[] = []
  const recentIds: string[] = []
  const seen = new Set<string>()
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || message.type === "system" || !message.authorId || seen.has(message.authorId)) continue
    const member = memberByUserId.get(message.authorId)
    if (!member) continue
    seen.add(message.authorId)
    recent.push(member)
    recentIds.push(message.authorId)
    if (recent.length === members.length) break
  }
  if (recent.length === 0) return members
  const cached = recentSpeakerOrderCache.get(members)
  if (
    cached
    && cached.recentIds.length === recentIds.length
    && cached.recentIds.every((id, index) => id === recentIds[index])
  ) {
    return cached.result
  }
  const ordered = recent.length === members.length
    ? recent
    : [...recent, ...members.filter((member) => !seen.has(member.userId))]
  let sameAsInput = true
  for (let i = 0; i < members.length; i += 1) {
    if (ordered[i] !== members[i]) {
      sameAsInput = false
      break
    }
  }
  const result = sameAsInput ? members : ordered
  recentSpeakerOrderCache.set(members, { recentIds, result })
  return result
}

// Reorders cross-server `/` channel-ref candidates into three stable tiers:
// 1) recently visited channels (MRU), 2) remaining channels in recently visited
// servers (server MRU, preserving directory order within each server), and
// 3) remaining unvisited channels in directory order.
export function orderChannelRefCandidatesByRecency(
  candidates: ChannelRefCandidate[],
  recentChannelIds: readonly string[],
  recentServerIds: readonly string[],
): ChannelRefCandidate[] {
  if (candidates.length <= 1 || (recentChannelIds.length === 0 && recentServerIds.length === 0)) {
    return candidates
  }
  const channelRank = new Map<string, number>()
  for (let i = 0; i < recentChannelIds.length; i += 1) {
    const id = recentChannelIds[i]
    if (id && !channelRank.has(id)) channelRank.set(id, i)
  }
  const serverRank = new Map<string, number>()
  for (let i = 0; i < recentServerIds.length; i += 1) {
    const id = recentServerIds[i]
    if (id && !serverRank.has(id)) serverRank.set(id, i)
  }
  const tier1: Array<{ candidate: ChannelRefCandidate; rank: number }> = []
  const tier2: Array<{ candidate: ChannelRefCandidate; rank: number; index: number }> = []
  const tier3: ChannelRefCandidate[] = []
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    const cRank = channelRank.get(candidate.id)
    if (cRank !== undefined) {
      tier1.push({ candidate, rank: cRank })
      continue
    }
    const sRank = serverRank.get(candidate.serverId)
    if (sRank !== undefined) {
      tier2.push({ candidate, rank: sRank, index: i })
      continue
    }
    tier3.push(candidate)
  }
  if (tier1.length === 0 && tier2.length === 0) return candidates
  tier1.sort((a, b) => a.rank - b.rank)
  tier2.sort((a, b) => a.rank - b.rank || a.index - b.index)
  const ordered = [
    ...tier1.map((entry) => entry.candidate),
    ...tier2.map((entry) => entry.candidate),
    ...tier3,
  ]
  for (let i = 0; i < candidates.length; i += 1) {
    if (ordered[i] !== candidates[i]) return ordered
  }
  return candidates
}
