import { community_shell_inbox_group_chat } from "#paraglide/messages/community_shell_inbox_group_chat"
import type { CommunityResourceProfile, CommunityMemberRelation, CommunityChannelIdentity } from "@alook/shared"

export type Presence = "online" | "offline"

export type CommunityProfile = Pick<CommunityResourceProfile, "id"> & Partial<Omit<CommunityResourceProfile, "id">> & { presence?: Presence }

export type CommunityProfilePatch = Pick<CommunityProfile, "id"> & {
  identityAbout?: Partial<Pick<
    CommunityProfile,
    "name" | "discriminator" | "aboutMe" | "bannerColor" | "kind" | "ownerUserId"
  >>
  avatar?: Pick<CommunityResourceProfile, "avatarVersion"> & Partial<Pick<CommunityResourceProfile, "avatar">>
  status?: Pick<CommunityProfile, "statusEmoji" | "statusText">
  card?: Pick<CommunityProfile, "ownerHandle" | "mutualServers" | "ownedByViewer" | "botRuntime">
  presence?: Presence
}

export type CommunityUserCore = {
  [Field in "name" | "discriminator" | "avatar" | "avatarVersion"]: NonNullable<CommunityResourceProfile[Field]>
}

export type Member = CommunityUserCore & Pick<CommunityProfile, "statusEmoji" | "statusText" | "kind"> & Pick<CommunityMemberRelation, "userId"> & Partial<Pick<CommunityMemberRelation, "isCreator">> & {
  id: string
  status: Presence
  sub: string
  role: import("@alook/shared").CommunityRole
  source?: CommunityMemberRelation["source"]
}

export type Friend = CommunityUserCore & Pick<CommunityProfile, "statusEmoji" | "statusText"> & Partial<Pick<CommunityMemberRelation, "userId">> & {
  id: string
  status: Presence
  sub: string
}

export type PendingRequest = Pick<CommunityUserCore, "name" | "avatar" | "avatarVersion"> & {
  id: string
  userId: CommunityProfile["id"]
  kind: "incoming" | "outgoing"
  // The gating owner id while a bot-touched row is pending; null once
  // unlocked. Drives whether Approve/Reject buttons render.
  needsOwnerApproval?: string | null
}

export type BlockedUser = Pick<CommunityUserCore, "name" | "avatar" | "avatarVersion"> & {
  id: string
  userId?: CommunityProfile["id"]
}

export type GroupDmMemberPreview = Pick<CommunityUserCore, "name" | "avatar" | "avatarVersion"> & {
  id: string
  kind?: "human" | "bot"
}

export function formatGroupDmDisplayName(
  name: string | null | undefined,
  memberPreviews: readonly Pick<GroupDmMemberPreview, "name">[],
): string {
  const trimmed = name?.trim()
  if (trimmed) return trimmed
  const fallback = memberPreviews
    .map((member) => member.name.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(", ")
  return fallback || community_shell_inbox_group_chat()
}

// DM summary shown in the DM sidebar. Actual conversation history is loaded
// into `ctx.messages` once the user opens the DM — DM summaries don't carry
// inline messages.
export type DM = CommunityUserCore & {
  id: CommunityChannelIdentity["id"] // DM conversation nanoid or 8-char group_dm id
  userId: CommunityProfile["id"] // Peer user id for 1:1 DM (empty string for group_dm)
  kind?: "dm" | "group_dm"
  peerKind?: CommunityProfile["kind"]
  creatorId?: string | null
  memberCount?: number
  memberPreviews?: GroupDmMemberPreview[]
  status: Presence
  preview: string
  /** Server-authoritative `lastMessageAt ?? createdAt`, used only for list order. */
  activityAt?: NonNullable<CommunityChannelIdentity["lastMessageAt"]>
  pinnedAt?: string | null
  unread?: boolean
  lastUnreadSeq?: number
  hasSidechats?: boolean
}

// ── Settings rows ──────────────────────────────────────────────────────────
export type InviteRow = {
  code: string
  uses: number
  maxUses: number | null // null = unlimited
  expiresAt: string | null // ISO timestamp or null = never
  by: string
  creatorId: string | null
}

export type ServerBanRow = {
  userId: string
  name: string
  discriminator: string
  avatar: string
  avatarVersion: number
  isBot: boolean
  reason: string | null
  bannedBy: string | null
  bannedByName: string
  createdAt: string
}
