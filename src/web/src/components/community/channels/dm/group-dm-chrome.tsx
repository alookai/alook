"use client"

import * as m from "#paraglide/messages"
import { community_channels_group_dm_member_count } from "#paraglide/messages/community_channels_group_dm_member_count"
import { MAX_GROUP_DM_MEMBERS, USE_SERVER_DEFAULT, type NotifLevel } from "@alook/shared"
import { Badge } from "@/components/ui/badge"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { CommunityPanel } from "@/components/community/shell/community-panel"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { tid } from "@/lib/community/testids"
import type { GroupDmViewController } from "./use-group-dm-view"

export type GroupDmHeaderModel = Pick<
  GroupDmViewController,
  "displayName" | "memberCount" | "memberPreviews" | "rightPanel" | "toggleRightPanel"
> & Partial<
  Pick<GroupDmViewController, "rawName" | "onRename" | "onLeave" | "isCreator" | "isLastHumanCreator" | "onDissolve">
>

export function GroupDmHeader({
  group,
  notifLevel,
  onSetNotifLevel,
  onBack,
  showThreadsTool = true,
}: {
  group: GroupDmHeaderModel
  notifLevel: NotifLevel
  onSetNotifLevel: (level: NotifLevel) => void
  onBack: () => void
  showThreadsTool?: boolean
}) {
  return (
    <ChannelHeader
      channel={group.displayName}
      kind="text"
      conversationKind="group"
      leadingIcon={<GroupDmAvatar members={group.memberPreviews} size={24} />}
      badge={(
        <Badge
          variant="secondary"
          data-testid={tid.groupDmHeaderCount}
          className="tabular-nums text-muted-foreground"
        >
          {group.memberCount} / {MAX_GROUP_DM_MEMBERS}
        </Badge>
      )}
      rightPanel={group.rightPanel}
      onToggle={group.toggleRightPanel}
      tools={{ threads: showThreadsTool, pinned: false, members: true }}
      mobileBack={onBack}
      noServerDefaultNotif
      notifLevel={notifLevel}
      onSetNotifLevel={(level) => {
        if (level === USE_SERVER_DEFAULT) return
        onSetNotifLevel(level)
      }}
      allowFreeformRename={Boolean(group.onRename)}
      renameValue={group.rawName ?? ""}
      renameTitle={m.community_channels_group_rename_title()}
      onRename={group.onRename}
      onLeave={group.onLeave}
      leaveDescription={group.isCreator
        ? m.community_channels_group_leave_owner()
        : m.community_channels_group_leave_member()}
      leaveDisabledReason={group.isLastHumanCreator
        ? m.community_channels_group_leave_last_member()
        : undefined}
      onDissolve={group.onDissolve}
    />
  )
}

export function GroupDmHero({
  group,
}: {
  group: Pick<GroupDmViewController, "displayName" | "memberCount" | "memberPreviews">
}) {
  return (
    <div className="mb-4 flex flex-col items-start gap-2.5">
      <GroupDmAvatar members={group.memberPreviews} size={56} />
      <div>
        <h2 className="font-heading text-2xl font-medium tracking-tight text-foreground">{group.displayName}</h2>
        <p className="mt-1 text-sm tabular-nums text-muted-foreground">
          {community_channels_group_dm_member_count({
            count: group.memberCount,
            max: MAX_GROUP_DM_MEMBERS,
          })}
        </p>
      </div>
    </div>
  )
}

export function GroupDmSidePanel({
  dmId,
  viewerUserId,
  historyAllowed,
  group,
  onOpenThread,
  onOpenProfile,
}: {
  dmId: string
  viewerUserId: string
  historyAllowed: boolean
  group: GroupDmViewController
  onOpenThread: (threadId: string) => void
  onOpenProfile: OpenProfile
}) {
  return (
    <CommunityPanel
      open={group.rightPanel !== null && group.rightPanel !== "pinned"}
      onOpenChange={(open) => { if (!open) group.setRightPanel(null) }}
      kind={group.rightPanel === "pinned" ? null : group.rightPanel}
      members={group.panelMembers}
      hiddenBotIds={group.hiddenBotIds}
      hiddenBotScope="group"
      memberScopeId={`group-dm:${dmId}`}
      membersLoading={group.membersLoading}
      membersKnown={group.membersKnown}
      membersFailed={group.membersFailed}
      onRetryMembers={group.refetchMembers}
      onSearchMembers={group.setMemberSearchQuery}
      onAddMember={historyAllowed && !group.isFull ? () => group.setInviteOpen(true) : undefined}
      manageContext={{
        viewerUserId,
        viewerIsCreator: group.isCreator,
        unitLabel: group.displayName,
        unitKind: "group",
        onLeave: group.leaveGroup,
        onRemove: group.onRemoveMember,
      }}
      threads={group.threads}
      threadsLoading={group.threadsLoading}
      threadsKnown={group.threadsKnown}
      threadsError={group.threadsError}
      onRetryThreads={group.retryThreads}
      onOpenThread={onOpenThread}
      onOpenProfile={onOpenProfile}
    />
  )
}
