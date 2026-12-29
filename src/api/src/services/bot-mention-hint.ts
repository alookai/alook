import { DM_SERVER, formatHandle, parseNameAndTag, parseRef } from "@alook/shared"
import { extractChatMentionHandles } from "@alook/shared/chat-markdown"
import type { ApiMentionResolution, ApiMessageTarget } from "./message-create"

const MAX_UNREACHABLE_MENTION_HINTS = 50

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

export function resolveBotSendMentionHint(params: {
  authorId: string
  authorHandle?: { name: string; discriminator: string }
  target: ApiMessageTarget
  canonicalRef?: string
  content: string
  mentionResolution?: ApiMentionResolution
}): { hint: string; count: number } | undefined {
  const { authorId, authorHandle, target, canonicalRef, content, mentionResolution } = params
  const mentionedHandles =
    mentionResolution?.mentionedHandles
    ?? (target.kind === "dm" && content.includes("@") ? extractChatMentionHandles(content) : [])
  if (mentionedHandles.length === 0) return undefined

  const isDmScope =
    target.kind === "dm" || (target.kind === "thread" && Boolean(target.dmOtherUserId))
  const dmPeerKey = isDmScope ? extractDmPeerHandleKey(canonicalRef) : null
  if (target.kind === "dm" && (!dmPeerKey || !authorHandle)) return undefined

  const mentionTargets = mentionResolution?.mentionTargets
  const dmOtherUserId =
    target.kind === "dm"
      ? target.otherUserId
      : target.kind === "thread"
        ? target.dmOtherUserId
        : undefined
  const skipKeys = new Set<string>()
  if (authorHandle) skipKeys.add(handleKey(authorHandle.name, authorHandle.discriminator))
  if (dmPeerKey) skipKeys.add(dmPeerKey)
  for (const m of mentionResolution?.matchedMembers ?? []) {
    if (
      m.userId === authorId
      || m.userId === dmOtherUserId
      || mentionTargets?.has(m.userId)
    ) {
      skipKeys.add(handleKey(m.userName, m.discriminator))
    }
  }

  const unreachable: string[] = []
  for (const h of mentionedHandles) {
    const key = handleKey(h.name, h.discriminator)
    if (skipKeys.has(key)) continue
    skipKeys.add(key)
    unreachable.push(`@${formatHandle(h.name, h.discriminator)}`)
    if (unreachable.length >= MAX_UNREACHABLE_MENTION_HINTS) break
  }
  const hint = formatUnreachableMentionHint(target, unreachable)
  return hint ? { hint, count: unreachable.length } : undefined
}
