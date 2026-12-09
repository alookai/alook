"use client"

import type { ReactNode } from "react"
import { PinOff } from "lucide-react"
import { MAX_GROUP_DM_MEMBERS, USE_SERVER_DEFAULT, type NotifLevel } from "@alook/shared"
import { Pin } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { IconButton } from "@/components/ui/icon-button"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { CommunityPanel } from "@/components/community/shell/community-panel"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { tid } from "@/lib/community/testids"
import type { GroupDmViewController } from "./use-group-dm-view"

export function GroupDmHeader({
  group,
  pinned,
  onTogglePin,
  notifLevel,
  onSetNotifLevel,
  onBack,
  extraActions,
}: {
  group: GroupDmViewController
  pinned?: boolean
  onTogglePin?: () => void
  notifLevel: NotifLevel
  onSetNotifLevel: (level: NotifLevel) => void
  onBack: () => void
  extraActions?: ReactNode
}) {
  const combinedExtraActions = (extraActions || onTogglePin) ? (
    <>
      {extraActions}
      {onTogglePin && (
        <IconButton
          variant="ghost"
          size="icon-sm"
          data-testid={tid.dmHeaderPinToggle}
          aria-pressed={Boolean(pinned)}
          tooltip={pinned ? "Unpin group chat" : "Pin group chat to top"}
          className={pinned ? "text-primary hover:text-primary" : "text-muted-foreground hover:text-foreground"}
          onClick={onTogglePin}
        >
          {pinned ? <PinOff className="size-4" /> : <Pin className="size-4" />}
        </IconButton>
      )}
    </>
  ) : undefined
  return (
    <ChannelHeader
      channel={group.displayName}
      kind="text"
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
      extraActions={combinedExtraActions}
      tools={{ threads: true, pinned: false, members: true }}
      mobileBack={onBack}
      noServerDefaultNotif
      notifLevel={notifLevel}
      onSetNotifLevel={(level) => {
        if (level === USE_SERVER_DEFAULT) return
        onSetNotifLevel(level)
      }}
      allowFreeformRename
      renameValue={group.rawName ?? ""}
      renameTitle="Rename Group"
      onRename={group.onRename}
      onLeave={group.onLeave}
      leaveDescription={group.isCreator
        ? "Ownership will automatically transfer to the earliest active human member. You'll lose access until invited back."
        : "You'll lose access until invited back."}
      leaveDisabledReason={group.isLastHumanCreator
        ? "You're the last human member — dissolve the group instead."
        : undefined}
      onDissolve={group.onDissolve}
    />
  )
}

export function GroupDmHero({ group }: { group: GroupDmViewController }) {
  return (
    <div className="mb-4 flex flex-col items-start gap-2.5">
      <GroupDmAvatar members={group.memberPreviews} size={56} />
      <div>
        <h2 className="font-heading text-2xl font-medium tracking-tight text-foreground">{group.displayName}</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Temporary group chat · {group.memberCount} / {MAX_GROUP_DM_MEMBERS} members.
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
      open={group.rightPanel !== null}
      onOpenChange={(open) => { if (!open) group.setRightPanel(null) }}
      kind={group.rightPanel}
      members={group.panelMembers}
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
        unitKind: "channel",
        onLeave: group.leaveGroup,
        onRemove: group.onRemoveMember,
      }}
      pinned={[]}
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
