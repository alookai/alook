import { useSyncExternalStore } from "react"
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
const INLINE_QUOTE_RE = /\[\[>[^\n]*?\]\]/g
const BLOCKQUOTE_LINE_RE = /^[ \t]*>.*$/gm

export type DmMentionGroupParticipant = {
  userId: string
  name: string
  avatar: string
}

export const dmMentionGroupMutedKey = (accountId: string): string =>
  `${DM_MENTION_GROUP_MUTED_PREFIX}${accountId}`

export const isDmMentionGroupPromptMuted = (accountId: string): boolean =>
  !accountId || readNavigationMemory(dmMentionGroupMutedKey(accountId)) === "1"

export const muteDmMentionGroupPrompt = (accountId: string): void => {
  if (accountId) writeNavigationMemory(dmMentionGroupMutedKey(accountId), "1")
}

export const useDmMentionGroupPromptMuted = (accountId: string): boolean =>
  useSyncExternalStore(
    subscribeNavigationMemory,
    () => isDmMentionGroupPromptMuted(accountId),
    () => true,
  )

type DmActivityEntry = {
  activityAt: string
  activityMs: number
  order: number
  dm: DM
}

function parseActivityMs(activityAt?: string): number {
  if (!activityAt) return Number.NaN
  return Date.parse(activityAt)
}

function compareRecency(
  left: DmActivityEntry | undefined,
  right: DmActivityEntry | undefined,
  leftMember: Member,
  rightMember: Member,
): number {
  const leftHasActivity = Boolean(left?.activityAt)
  const rightHasActivity = Boolean(right?.activityAt)
  if (leftHasActivity !== rightHasActivity) return leftHasActivity ? -1 : 1
  if (leftHasActivity && rightHasActivity && left && right) {
    const leftMsValid = Number.isFinite(left.activityMs)
    const rightMsValid = Number.isFinite(right.activityMs)
    if (leftMsValid && rightMsValid && left.activityMs !== right.activityMs) {
      return right.activityMs - left.activityMs
    }
    if (left.activityAt !== right.activityAt) {
      return right.activityAt.localeCompare(left.activityAt)
    }
    if (left.order !== right.order) return left.order - right.order
  }
  const leftHasDm = Boolean(left)
  const rightHasDm = Boolean(right)
  if (leftHasDm !== rightHasDm) return leftHasDm ? -1 : 1
  if (left && right && left.order !== right.order) return left.order - right.order
  if (leftMember.status !== rightMember.status) return leftMember.status === "online" ? -1 : 1
  return leftMember.name.localeCompare(rightMember.name)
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
}): {
  candidates: Member[]
  peerEligible: boolean
} {
  const recentDmByUserId = new Map<string, DmActivityEntry>()
  for (let index = 0; index < dms.length; index += 1) {
    const dm = dms[index]
    if (!dm || dm.kind === "group_dm" || !dm.userId) continue
    const existing = recentDmByUserId.get(dm.userId)
    const activityAt = dm.activityAt ?? ""
    const activityMs = parseActivityMs(activityAt)
    if (
      !existing
      || (activityAt && (!existing.activityAt || activityMs > existing.activityMs))
    ) {
      recentDmByUserId.set(dm.userId, { activityAt, activityMs, order: index, dm })
    }
  }

  const inactiveBotIds = new Set<string>()
  for (const bot of bots) {
    if (bot.isActive === false) inactiveBotIds.add(bot.id)
  }

  const eligibleByUserId = new Map<string, Member>()

  for (const friend of friends) {
    const userId = friend.userId ?? friend.id
    if (!userId || userId === currentUserId || blockedUserIds.has(userId) || inactiveBotIds.has(userId)) {
      continue
    }
    const recentDm = recentDmByUserId.get(userId)?.dm
    const discriminator = friend.discriminator || recentDm?.discriminator || ""
    const status = friend.status === "online" || recentDm?.status === "online" ? "online" : "offline"
    eligibleByUserId.set(userId, {
      id: userId,
      userId,
      name: friend.name,
      discriminator,
      avatar: friend.avatar || recentDm?.avatar || avatarInitial(friend.name),
      avatarVersion: friend.avatarVersion,
      status,
      statusEmoji: friend.statusEmoji ?? null,
      statusText: friend.statusText ?? "",
      sub: friend.sub,
      role: "member",
      ...(recentDm?.peerKind ? { kind: recentDm.peerKind } : {}),
    })
  }

  for (const bot of bots) {
    if (bot.isActive === false || bot.id === currentUserId || blockedUserIds.has(bot.id)) continue
    const recentDm = recentDmByUserId.get(bot.id)?.dm
    const existing = eligibleByUserId.get(bot.id)
    const discriminator = bot.discriminator || existing?.discriminator || recentDm?.discriminator || ""
    const status = bot.presence === "online" || existing?.status === "online" || recentDm?.status === "online"
      ? "online"
      : "offline"
    eligibleByUserId.set(bot.id, {
      id: bot.id,
      userId: bot.id,
      name: bot.name || existing?.name || recentDm?.name || "",
      discriminator,
      avatar: bot.image || existing?.avatar || recentDm?.avatar || avatarInitial(bot.name),
      avatarVersion: bot.avatarVersion,
      status,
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
    && (eligibleByUserId.has(currentPeerId) || peerOwnedByViewer),
  )

  const candidates = [...eligibleByUserId.values()]
    .filter((member) => member.userId !== currentPeerId && Boolean(member.discriminator))
    .sort((left, right) =>
      compareRecency(
        recentDmByUserId.get(left.userId),
        recentDmByUserId.get(right.userId),
        left,
        right,
      ),
    )

  return { candidates, peerEligible }
}

function stripQuotedText(markdown: string): string {
  return markdown.replace(INLINE_QUOTE_RE, "").replace(BLOCKQUOTE_LINE_RE, "")
}

export function resolveDmMentionedOtherContacts({
  markdown,
  candidates,
  currentUserId,
  currentPeerId,
}: {
  markdown: string
  candidates: readonly Member[]
  currentUserId: string
  currentPeerId: string | null
}): DmMentionGroupParticipant[] {
  if (!markdown || !currentPeerId || candidates.length === 0) return []
  const cleaned = stripQuotedText(markdown)
  if (!cleaned.includes("@")) return []

  const matchedUserIds = extractChatMentionedUserIds(
    cleaned,
    candidates.map((candidate) => ({
      userId: candidate.userId,
      name: candidate.name,
      discriminator: candidate.discriminator,
    })),
  )
  if (matchedUserIds.length === 0) return []

  const byUserId = new Map(candidates.map((candidate) => [candidate.userId, candidate]))
  const others: DmMentionGroupParticipant[] = []
  for (const userId of matchedUserIds) {
    if (userId === currentUserId || userId === currentPeerId) continue
    const member = byUserId.get(userId)
    if (!member) continue
    others.push({
      userId: member.userId,
      name: member.name,
      avatar: member.avatar,
    })
  }

  if (others.length === 0 || 2 + others.length > MAX_GROUP_DM_MEMBERS) return []
  return others
}

export function formatProposedGroupNames(members: readonly Pick<DmMentionGroupParticipant, "name">[]): string {
  const names = members.map((member) => member.name.trim()).filter(Boolean)
  if (names.length === 0) return "these contacts"
  if (names.length === 1) return names[0]!
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  if (names.length === 3) return `${names[0]}, ${names[1]}, and ${names[2]}`
  const remaining = names.length - 2
  return `${names[0]}, ${names[1]}, and ${remaining} others`
}
