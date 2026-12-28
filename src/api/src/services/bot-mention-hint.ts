import { DM_SERVER, formatHandle, parseNameAndTag, parseRef } from "@alook/shared"
import { extractChatMentionHandles } from "@alook/shared/chat-markdown"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import { createActorEgress } from "./actor-egress"
import type { ApiMentionResolution, ApiMessageTarget } from "./message-create"

const MAX_UNMATCHED_MENTION_HINT_LOOKUPS = 50

function handleKey(name: string, discriminator: string): string {
  return `${name.toLowerCase()}#${discriminator}`
}

function extractDmPeerHandleKey(canonicalRef?: string): string | null {
  if (!canonicalRef) return null
  try {
    const parsed = parseRef(canonicalRef)
    if (parsed.server !== DM_SERVER) return null
    const handle = parseNameAndTag(parsed.channel)
    return handle ? handleKey(handle.name, handle.discriminator) : null
  } catch {
    return null
  }
}

export function formatUnreachableMentionHint(
  target: ApiMessageTarget,
  handles: readonly string[],
): string | undefined {
  if (handles.length === 0) return undefined
  const place =
    target.kind === "dm" || (target.kind === "thread" && Boolean(target.dmOtherUserId))
      ? "this DM"
      : target.kind === "group_dm" || (target.kind === "thread" && target.serverId === null)
        ? "this group"
        : target.kind === "thread"
          ? "the parent channel"
          : "this channel"
  return handles.length === 1
    ? `${handles[0]} is not in ${place} and cannot see your message.`
    : `${handles.join(", ")} are not in ${place} and cannot see your message.`
}

export async function resolveBotSendMentionHint(
  db: Database,
  params: {
    authorId: string
    authorOwnerUserId?: string
    authorHandle?: { name: string; discriminator: string }
    target: ApiMessageTarget
    canonicalRef?: string
    content: string
    mentionResolution?: ApiMentionResolution
  },
): Promise<{ hint: string; count: number } | undefined> {
  const { authorId, authorOwnerUserId, authorHandle, target, canonicalRef, content, mentionResolution } = params
  const mentionedHandles =
    mentionResolution?.mentionedHandles
    ?? (target.kind === "dm" && content.includes("@") ? extractChatMentionHandles(content) : [])
  if (mentionedHandles.length === 0) return undefined

  const byKey = new Map<string, { userId: string; userName: string; discriminator: string }>()
  for (const m of mentionResolution?.matchedMembers ?? []) {
    const key = handleKey(m.userName, m.discriminator)
    if (!byKey.has(key)) byKey.set(key, m)
  }

  const audienceIds = mentionResolution?.audienceIds ?? null
  const mentionTargets = mentionResolution?.mentionTargets ?? new Set<string>()
  const skipOutsideKeys = new Set<string>()
  if (authorHandle) skipOutsideKeys.add(handleKey(authorHandle.name, authorHandle.discriminator))
  if (target.kind === "dm" || (target.kind === "thread" && target.dmOtherUserId)) {
    const peerKey = extractDmPeerHandleKey(canonicalRef)
    if (peerKey) skipOutsideKeys.add(peerKey)
  }

  const inAudienceUnreadableIds: string[] = []
  const unmatchedHandles: Array<{ name: string; discriminator: string }> = []
  for (const h of mentionedHandles) {
    const key = handleKey(h.name, h.discriminator)
    const matched = byKey.get(key)
    if (!matched) {
      if (!skipOutsideKeys.has(key) && unmatchedHandles.length < MAX_UNMATCHED_MENTION_HINT_LOOKUPS) {
        unmatchedHandles.push(h)
      }
      continue
    }
    if (matched.userId !== authorId && !mentionTargets.has(matched.userId) && audienceIds?.has(matched.userId)) {
      inAudienceUnreadableIds.push(matched.userId)
    }
  }

  const excludedUserIds = new Set<string>([authorId])
  if (target.kind === "dm") excludedUserIds.add(target.otherUserId)
  else if (target.kind === "thread" && target.dmOtherUserId) excludedUserIds.add(target.dmOtherUserId)
  const serverId = target.kind === "channel" || target.kind === "forum" || target.kind === "thread"
    ? target.serverId
    : null

  const [suppressedHiddenBotIds, outsideKnown] = await Promise.all([
    serverId && inAudienceUnreadableIds.length > 0
      ? withD1Retry(
          () => queries.communityChannel.filterChannelReadableUserIds(
            db, target.channelId, inAudienceUnreadableIds, { includeUnattendedPrivateBots: true },
          ),
          { route: "message-handler:mention-hint-unattended" },
        ).then((unattendedIds) => {
          if (unattendedIds.length === 0) return new Set<string>()
          const viewerId = authorOwnerUserId ?? authorId
          // Anti-oracle guard (Hide My Bots): suppress the hint for a foreign hidden bot whose
          // private-channel access row still exists while its owner is absent, matching human behavior.
          return createActorEgress(db, viewerId).resolveHiddenByUserIds(
            { kind: "server", serverId, viewerId, revealToOwner: true },
            unattendedIds,
          )
        })
      : Promise.resolve(new Set<string>()),
    unmatchedHandles.length > 0
      ? withD1Retry(
          () => queries.communityMember.findActorKnownUsersByHandles(db, {
            actorId: authorId,
            ownerUserId: authorOwnerUserId,
            handles: unmatchedHandles,
            excludeUserIds: excludedUserIds,
          }),
          { route: "message-handler:mention-hint-known-handles" },
        )
      : Promise.resolve([]),
  ])

  for (const m of outsideKnown) {
    const key = handleKey(m.userName, m.discriminator)
    if (!byKey.has(key)) byKey.set(key, m)
  }

  const seenUserIds = new Set<string>()
  const unreachable: string[] = []
  for (const h of mentionedHandles) {
    const member = byKey.get(handleKey(h.name, h.discriminator))
    if (
      !member
      || excludedUserIds.has(member.userId)
      || mentionTargets.has(member.userId)
      || suppressedHiddenBotIds.has(member.userId)
      || seenUserIds.has(member.userId)
    ) {
      continue
    }
    seenUserIds.add(member.userId)
    unreachable.push(`@${formatHandle(member.userName, member.discriminator)}`)
  }
  const hint = formatUnreachableMentionHint(target, unreachable)
  return hint ? { hint, count: unreachable.length } : undefined
}
