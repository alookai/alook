import type {
  CommunityRole as Role,
  ServerDefaultNotificationLevel,
  ServerPolicyScope,
} from "@alook/shared"
import type { Member } from "@/lib/community/models/people"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { ServerSettingsEditor } from "./server-settings-editor"

export type SettingsSection =
  | "overview"
  | "trust"
  | "channels"
  | "members"
  | "invites"
  | "notifications"
  | "bot-privacy"
  | "appearance"

export interface ServerSettingsProps {
  section: SettingsSection
  setSection: (s: SettingsSection) => void
  onClose: () => void
  guardClose?: boolean
  serverId: string
  serverName: string
  serverIcon?: string | null
  serverTheme?: string | null
  isAdmin?: boolean
  isOwner?: boolean
  myRole?: Role
  currentUserId?: string
  invitePolicy?: ServerPolicyScope
  privateChannelCreatePolicy?: ServerPolicyScope
  defaultNotificationLevel?: ServerDefaultNotificationLevel
  notificationLevel?: string
  hasServerNotificationOverride?: boolean
  onSetNotificationLevel?: (level: string) => void
  savingPolicy?: boolean
  savingTheme?: boolean
  transferPending?: boolean
  onUpdatePolicies?: (patch: {
    invitePolicy?: ServerPolicyScope
    privateChannelCreatePolicy?: ServerPolicyScope
    defaultNotificationLevel?: ServerDefaultNotificationLevel
  }) => void
  onUpdateTheme?: (theme: string | null) => void
  onTransferOwnership?: (targetUserId: string, targetName: string) => void
  members: Member[]
  membersLoading?: boolean
  membersKnown?: boolean
  membersFailed?: boolean
  membersRefreshing?: boolean
  onRetryMembers?: () => void
  membersLoadingMore?: boolean
  membersHasMore?: boolean
  membersTotal?: number
  onLoadMoreMembers?: () => void
  onSearchMembers?: (q: string) => void
  onOpenProfile?: OpenProfile
  onKickMember?: (memberId: string) => void
  onBanMember?: (memberId: string, userId: string, reason?: string) => void
  onUnbanMember?: (userId: string) => void
  onSetRole?: (memberId: string, role: Role) => void
  onRevokeInvite?: (code: string) => void
  onCopyInvite?: (code: string) => void
  onDeleteServer?: () => void
  onUploadIcon?: () => void
  editor: ServerSettingsEditor
  captureSaveFeedback: () => () => void
}

export function serverNotificationActorDescription({
  serverName,
  botName,
}: {
  serverName?: string
  botName?: string | null
}) {
  const scope = serverName ? serverName : "this server"
  if (botName) {
    return `Only affects when ${botName} wakes up in ${scope}. Does not change your personal alerts.`
  }
  return `Only affects your personal alerts in ${scope}. Does not change your bots or other members.`
}
