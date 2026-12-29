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
