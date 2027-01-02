"use client"

import { useState } from "react"
import type { CommunityRole as Role } from "@alook/shared"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import type { HiddenBotScope } from "@/components/community/members/hidden-bot-badge"
import type { ReadOnlyPostersConfig } from "@/hooks/community/use-channel-posters"
import type { MemberManageContext } from "@/components/community/members/member-management-types"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { RightPanel } from "@/components/community/shell/panel-types"
import type { Thread } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"

export type CommunityPanelKind = Exclude<RightPanel, "pinned">

export type CommunityPanelProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  kind: CommunityPanelKind
  members: Member[]
  memberScopeId?: string
  membersLoading?: boolean
  membersKnown?: boolean
  memberActionsEnabled?: boolean
  membersFailed?: boolean
  membersError?: unknown
  membersRefreshing?: boolean
  onRetryMembers?: () => void
  membersLoadingMore?: boolean
  membersHasMore?: boolean
  onLoadMoreMembers?: () => void
  onSearchMembers?: (query: string) => void
  onAddMember?: () => void
  manageContext?: MemberManageContext
  readOnlyPosters?: ReadOnlyPostersConfig
  threads: Thread[]
  threadsLoading?: boolean
  threadsKnown?: boolean
  threadsError?: boolean
  onRetryThreads?: () => unknown
  onOpenThread: (id: string) => void
  onOpenProfile?: OpenProfile
  onSetRole?: (memberId: string, role: Role) => void
  onKickMember?: (memberId: string) => Promise<unknown> | void
  myRole?: Role
  currentUserId?: string
  hiddenBotIds?: ReadonlySet<string>
  hiddenBotScope?: HiddenBotScope
}

const LazyCommunityPanelSheet = createPreloadableLazy(
  () => import("./community-panel-sheet").then((m) => m.CommunityPanelSheet),
  undefined,
  { silent: true },
).Component

export function CommunityPanel(props: CommunityPanelProps) {
  const { kind } = props
  const [retained, setRetained] = useState(kind)
  if (kind && retained !== kind) setRetained(kind)
  const displayed = kind ?? retained
  if (!displayed) return null
  return (
    <LazyCommunityPanelSheet
      {...props}
      loadControl={{ active: true }}
      displayed={displayed}
      onClearRetained={() => setRetained(null)}
    />
  )
}
