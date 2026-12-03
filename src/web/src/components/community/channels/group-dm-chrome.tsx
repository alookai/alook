"use client"

import { UserPlus } from "@/components/icons/lucide"
import { MAX_GROUP_DM_MEMBERS, USE_SERVER_DEFAULT, type NotifLevel } from "@alook/shared"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { CommunityPanel } from "@/components/community/shell/community-panel"
import { IconButton } from "@/components/ui/icon-button"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { tid } from "@/lib/community/testids"
import type { GroupDmViewController } from "./use-group-dm-view"

const ignoreGroupDmThread = () => {}

export function GroupDmHeader({
  group,
  historyAllowed,
  notifLevel,
  onSetNotifLevel,
  onBack,
}: {
  group: GroupDmViewController
  historyAllowed: boolean
  notifLevel: NotifLevel
  onSetNotifLevel: (level: NotifLevel) => void
  onBack: () => void
}) {
  return (
    <ChannelHeader
      channel={group.displayName}
      kind="text"
      leadingIcon={<GroupDmAvatar members={group.memberPreviews} size={24} />}
      badge={(
        <span
          data-testid={tid.groupDmHeaderCount}
          className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-xs font-medium tabular-nums text-muted-foreground"
        >
          {group.memberCount} / {MAX_GROUP_DM_MEMBERS}
        </span>
      )}
      rightPanel={group.rightPanel}
      onToggle={group.toggleRightPanel}
      tools={{ threads: false, pinned: false, members: true }}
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
      extraActions={historyAllowed ? (
        <IconButton
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid={tid.groupDmHeaderInvite}
          tooltip={group.isFull ? `Group is full (${MAX_GROUP_DM_MEMBERS} / ${MAX_GROUP_DM_MEMBERS})` : "Invite members"}
          disabled={group.isFull}
          className="text-muted-foreground hover:text-foreground"
          onClick={() => group.setInviteOpen(true)}
        >
          <UserPlus className="size-4" />
        </IconButton>
      ) : undefined}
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
  onOpenProfile,
}: {
  dmId: string
  viewerUserId: string
  historyAllowed: boolean
  group: GroupDmViewController
  onOpenProfile: OpenProfile
}) {
  return (
    <CommunityPanel
      open={group.rightPanel !== null}
      onOpenChange={(open) => { if (!open) group.setRightPanel(null) }}
      kind={group.rightPanel}
      members={group.composerMembers}
      memberScopeId={`group-dm:${dmId}`}
      membersLoading={group.membersLoading}
      membersKnown={group.membersKnown}
      membersFailed={group.membersFailed}
      onRetryMembers={group.refetchMembers}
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
      threads={[]}
      onOpenThread={ignoreGroupDmThread}
      onOpenProfile={onOpenProfile}
    />
  )
}
