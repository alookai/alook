import { useSyncExternalStore } from "react"
import * as m from "#paraglide/messages"
import { MAX_GROUP_DM_MEMBERS } from "@alook/shared"
import { extractChatMentionedUserIds } from "@alook/shared/chat-markdown"
import type { BotSummary } from "@/lib/community/bots/bots"
import type { DM, Friend, Member } from "@/lib/community/models/people"
import { avatarInitial } from "@/lib/community/media/avatar"
import {
  readNavigationMemory,
  subscribeNavigationMemory,
  writeNavigationMemory,
} from "@/lib/community/navigation/navigation-memory"

const DM_MENTION_GROUP_MUTED_PREFIX = "community:dmMentionGroupMuted:"

export type DmMentionGroupParticipant = {
  userId: string
  name: string
  avatar: string
}

export const dmMentionGroupMutedKey = (accountId: string): string => `${DM_MENTION_GROUP_MUTED_PREFIX}${accountId}`
export const isDmMentionGroupPromptMuted = (accountId: string): boolean => !accountId || readNavigationMemory(dmMentionGroupMutedKey(accountId)) === "1"
export const muteDmMentionGroupPrompt = (accountId: string): void => { if (accountId) writeNavigationMemory(dmMentionGroupMutedKey(accountId), "1") }
export const useDmMentionGroupPromptMuted = (accountId: string): boolean =>
  useSyncExternalStore(subscribeNavigationMemory, () => isDmMentionGroupPromptMuted(accountId), () => true)

type DmRecency = { activityMs: number; activityAt: string; order: number; dm: DM }

function compareRecency(a: DmRecency | undefined, b: DmRecency | undefined, left: Member, right: Member): number {
  const aTs = a?.activityAt ? a.activityMs : -Infinity
  const bTs = b?.activityAt ? b.activityMs : -Infinity
  if (aTs !== bTs) return bTs - aTs
  if ((a?.activityAt ?? "") !== (b?.activityAt ?? "")) return (b?.activityAt ?? "").localeCompare(a?.activityAt ?? "")
  const aOrder = a ? a.order : Infinity
  const bOrder = b ? b.order : Infinity
  if (aOrder !== bOrder) return aOrder - bOrder
  if (left.status !== right.status) return left.status === "online" ? -1 : 1
  return left.name.localeCompare(right.name)
}

export function buildDmMentionCandidates({
  dms,
  friends,
  bots,
  blockedUserIds,
  currentUserId,
  currentPeerId,
  peerOwnedByViewer = false,
}: {
  dms: readonly DM[]
  friends: readonly Friend[]
  bots: readonly BotSummary[]
  blockedUserIds: ReadonlySet<string>
  currentUserId: string
  currentPeerId: string | null
  peerOwnedByViewer?: boolean
}): { candidates: Member[]; peerEligible: boolean } {
  const recentDmByUserId = new Map<string, DmRecency>()
  for (let order = 0; order < dms.length; order += 1) {
    const dm = dms[order]
    if (!dm || dm.kind === "group_dm" || !dm.userId) continue
    const activityAt = dm.activityAt ?? ""
    const parsed = activityAt ? Date.parse(activityAt) : Number.NaN
    const activityMs = Number.isFinite(parsed) ? parsed : -Infinity
    const prev = recentDmByUserId.get(dm.userId)
    if (!prev || (activityAt && (!prev.activityAt || activityMs > prev.activityMs))) {
      recentDmByUserId.set(dm.userId, { activityAt, activityMs, order, dm })
    }
  }

  const inactiveBotIds = new Set(bots.filter((bot) => bot.isActive === false).map((bot) => bot.id))
  const eligible = new Map<string, Member>()
  const upsert = (member: Member) => {
    if (!member.userId || member.userId === currentUserId || blockedUserIds.has(member.userId) || inactiveBotIds.has(member.userId)) return
    eligible.set(member.userId, member)
  }

  for (const friend of friends) {
    const userId = friend.userId ?? friend.id
    const recent = recentDmByUserId.get(userId)?.dm
    upsert({
      id: userId,
      userId,
      name: friend.name,
      discriminator: friend.discriminator || recent?.discriminator || "",
      avatar: friend.avatar || recent?.avatar || avatarInitial(friend.name),
      avatarVersion: friend.avatarVersion,
      status: friend.status === "online" || recent?.status === "online" ? "online" : "offline",
      statusEmoji: friend.statusEmoji ?? null,
      statusText: friend.statusText ?? "",
      sub: friend.sub,
      role: "member",
      ...(recent?.peerKind ? { kind: recent.peerKind } : {}),
    })
  }

  for (const bot of bots) {
    if (bot.isActive === false) continue
    const recent = recentDmByUserId.get(bot.id)?.dm
    const existing = eligible.get(bot.id)
    upsert({
      id: bot.id,
      userId: bot.id,
      name: bot.name || existing?.name || recent?.name || "",
      discriminator: bot.discriminator || existing?.discriminator || recent?.discriminator || "",
      avatar: bot.image || existing?.avatar || recent?.avatar || avatarInitial(bot.name),
      avatarVersion: bot.avatarVersion,
      status: bot.presence === "online" || existing?.status === "online" || recent?.status === "online" ? "online" : "offline",
      statusEmoji: bot.statusEmoji ?? existing?.statusEmoji ?? null,
      statusText: bot.statusText ?? existing?.statusText ?? "",
      sub: existing?.sub ?? "",
      role: "member",
      kind: "bot",
    })
  }

  const peerEligible = Boolean(
    currentPeerId
      && !blockedUserIds.has(currentPeerId)
      && !inactiveBotIds.has(currentPeerId)
      && (eligible.has(currentPeerId) || peerOwnedByViewer),
  )
  if (!peerEligible) return { candidates: [], peerEligible: false }

  const candidates = [...eligible.values()]
    .filter((member) => member.userId !== currentPeerId && Boolean(member.discriminator))
    .sort((left, right) => compareRecency(recentDmByUserId.get(left.userId), recentDmByUserId.get(right.userId), left, right))

  return { candidates, peerEligible }
}

export function resolveDmMentionedOtherContacts({
  markdown,
  nonQuoteMarkdown,
  candidates,
  currentUserId,
  currentPeerId,
}: {
  markdown: string
  nonQuoteMarkdown?: string
  candidates: readonly Member[]
  currentUserId: string
  currentPeerId: string | null
}): DmMentionGroupParticipant[] {
  const source = nonQuoteMarkdown ?? markdown
  if (!source || !currentPeerId || candidates.length === 0 || !source.includes("@")) return []

  const matchedUserIds = extractChatMentionedUserIds(
    source,
    candidates.map(({ userId, name, discriminator }) => ({ userId, name, discriminator })),
  )
  const byUserId = new Map(candidates.map((candidate) => [candidate.userId, candidate]))
  const others: DmMentionGroupParticipant[] = []
  for (const userId of matchedUserIds) {
    if (userId === currentUserId || userId === currentPeerId) continue
    const member = byUserId.get(userId)
    if (member) others.push({ userId: member.userId, name: member.name, avatar: member.avatar })
  }
  return others.length > 0 && 2 + others.length <= MAX_GROUP_DM_MEMBERS ? others : []
}

export function formatProposedGroupNames(members: readonly Pick<DmMentionGroupParticipant, "name">[]): string {
  const names = members.map((member) => member.name.trim()).filter(Boolean)
  if (names.length === 0) return m.community_channels_group_mention_contacts()
  if (names.length === 1) return names[0]!
  if (names.length === 2) {
    return m.community_channels_group_mention_two({ first: names[0]!, second: names[1]! })
  }
  if (names.length === 3) {
    return m.community_channels_group_mention_three({
      first: names[0]!,
      second: names[1]!,
      third: names[2]!,
    })
  }
  return m.community_channels_group_mention_many({
    first: names[0]!,
    second: names[1]!,
    count: names.length - 2,
  })
}
