import { formatCanonicalRef } from "@alook/shared/community-cli-contract"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { authClient } from "@/lib/auth-session"
import type { OwnerSignSpec } from "@/lib/owner-auth/egress-stub"

const fmtHandle = (name?: string | null, disc?: string | null): string | null => {
  const n = name?.trim().replace(/^@/, "")
  const d = disc?.trim().replace(/^#/, "")
  return n && d ? `${n}#${d}` : null
}

export function readSessionOwnerHandle(accountId?: string | null): string | null {
  try {
    const u = authClient.$store.atoms.session.get().data?.user as
      | { id?: string; name?: string; discriminator?: string }
      | undefined
    if (u && (!accountId || u.id === accountId)) return fmtHandle(u.name, u.discriminator)
  } catch { /* session atom may be unavailable in unit tests */ }
  return null
}

function viewerHandle(registry: CommunityDbRegistry | null | undefined, viewerId?: string | null): string | null {
  if (viewerId) {
    const p = registry?.collections.profiles.get(viewerId)
    const seg = fmtHandle(p?.name, p?.discriminator)
    if (seg) return seg
  }
  return readSessionOwnerHandle(viewerId)
}

function dmPeerHandle(
  registry: CommunityDbRegistry | null | undefined,
  dmRootId: string,
  viewerId?: string | null,
): string | null {
  if (!registry || !viewerId) return null
  for (const m of registry.collections.channelMemberships.values()) {
    if (m.channelId !== dmRootId || m.relation !== "access" || m.userId === viewerId) continue
    const p = registry.collections.profiles.get(m.userId)
    return fmtHandle(p?.name, p?.discriminator)?.toLowerCase() ?? null
  }
  return null
}

export async function preloadCanonicalMessageSignContext(
  registry: CommunityDbRegistry | null | undefined,
): Promise<void> {
  await registry?.ready
  if (!registry) return
  await Promise.all([
    registry.collections.channels.preload(),
    registry.collections.servers.preload(),
    registry.collections.profiles.preload(),
    registry.collections.channelMemberships.preload(),
    registry.collections.messages.preload(),
  ])
}

export function resolveCanonicalDmSignSpec(
  registry: CommunityDbRegistry | null | undefined,
  viewerId?: string | null,
  peerUserId?: string | null,
): OwnerSignSpec | null {
  const peerSegment = viewerHandle(registry, viewerId)
  const peerProfile = peerUserId ? registry?.collections.profiles.get(peerUserId) : undefined
  const dmRecipientHandle = fmtHandle(peerProfile?.name, peerProfile?.discriminator)?.toLowerCase()
  const conversationRef = peerSegment ? formatCanonicalRef({ type: "dm", peerSegment }) : null
  if (!conversationRef || !dmRecipientHandle) return null
  return { kind: "message", conversationRef, replyToRef: null, dmRecipientHandle }
}

export function resolveCanonicalMessageSignSpec(
  registry: CommunityDbRegistry | null | undefined,
  channelId: string,
  viewerId?: string | null,
  reply?: { replyToId?: string | null; replyToSeq?: number | null },
): OwnerSignSpec | null {
  const ch = registry?.collections.channels.get(channelId)
  if (!ch) return null
  const parent = ch.parentChannelId ? registry?.collections.channels.get(ch.parentChannelId) : undefined
  const parentMsgSeq = ch.parentMessageId ? registry?.collections.messages.get(ch.parentMessageId)?.seq : undefined
  const rawSeq = ch.openerSeq ?? parentMsgSeq
  const rootSeq = typeof rawSeq === "number" && rawSeq > 0 ? rawSeq : undefined
  const emitType = ch.parentChannelId && parent && rootSeq !== undefined ? "thread" : ch.type
  const isDm = ch.type === "dm" || parent?.type === "dm"
  const peerSegment = isDm ? (viewerHandle(registry, viewerId) ?? undefined) : undefined
  const dmRootId = ch.type === "dm" ? ch.id : parent?.id
  const dmRecipientHandle = isDm && dmRootId ? (dmPeerHandle(registry, dmRootId, viewerId) ?? undefined) : undefined
  if (isDm && (!peerSegment || !dmRecipientHandle)) return null
  const srv = ch.serverId ? registry?.collections.servers.get(ch.serverId) : undefined
  const conversationRef = formatCanonicalRef({
    type: emitType,
    serverHandle: fmtHandle(srv?.name, srv?.discriminator) ?? undefined,
    name: ch.name ?? undefined,
    parentName: parent?.name ?? undefined,
    rootSeq,
    peerSegment,
    groupId: ch.type === "group_dm" ? ch.id : parent?.type === "group_dm" ? parent.id : undefined,
  })
  if (!conversationRef) return null
  const replyId = reply?.replyToId?.trim() || null
  const extra = dmRecipientHandle ? { dmRecipientHandle } : {}
  if (!replyId) return { kind: "message", conversationRef, replyToRef: null, ...extra }
  const seq = reply?.replyToSeq ?? registry?.collections.messages.get(replyId)?.seq
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0) return null
  return { kind: "message", conversationRef, replyToRef: `#${seq}`, ...extra }
}
