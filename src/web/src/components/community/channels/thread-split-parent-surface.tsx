"use client"

import { useConversationActivity } from "@/contexts/view-activity"
import { useCallback, useLayoutEffect, useMemo, useState, type ComponentProps } from "react"
import { canManageServer, isForum, USE_SERVER_DEFAULT, type ChannelBotDefaultPermission, type ChannelPostingPolicy } from "@alook/shared"
import { resolveChannelInheritedNotification } from "@/lib/community/channels/default-notification-options"
import { toastApiError } from "@/lib/api/client"
import type { NavigationChannel } from "@/lib/community/models/navigation"
import type { ServerDetail } from "@/hooks/community/use-servers"
import { useNotificationSettings } from "@/hooks/community/use-notification-settings"
import { useRenameChannel, useSetChannelNotif } from "@/hooks/community/mutations"
import { useChannelMemberViewModel } from "@/components/community/members/channel-member-view-model"
import { useReadOnlyChannelPosters } from "@/hooks/community/use-channel-posters"
import type { ComposerProps } from "@/components/community/messages/composer/composer"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { ForumChannelSurface } from "@/components/community/channels/forum/forum-channel-surface"
import { TextChannelSurface } from "@/components/community/channels/text-channel-surface"
import type { ChannelNotifLevel } from "@/components/community/channels/channel-header"
import { ConversationResolutionErrorFrame } from "@/components/community/channels/conversation-resolution-error-frame"
import {
  ConversationResolutionPendingFrame,
  PendingSkeletonHost,
} from "@/components/community/channels/conversation-resolution-pending-frame"
import { useChannelMetadata } from "@/hooks/community/use-channel-metadata"
import { ConversationResourceProvider } from "@/hooks/community/conversation-resource-context"
import { useCommunityRuntime } from "@/stores/community/runtime"
import { communityWsClaimSecondaryChannel, communityWsReleaseSecondaryChannel } from "@/hooks/community/use-community-ws"
import { useNativeSystemNotificationConversationDismissal } from "@/hooks/community/use-native-system-notifications"

export function ThreadSplitParentSurface({
  serverId,
  serverParam,
  server,
  channel: hint,
  viewer,
  onNavigateParent,
  channelRefCandidates,
  uiHandlers,
  onOpenChild,
  onOpenProfile,
  onIdentity,
}: {
  serverId: string
  serverParam: string
  server: ServerDetail | null | undefined
  channel: NavigationChannel
  viewer: { id: string; name: string; discriminator?: string; avatar: string }
  onNavigateParent?: () => void
  channelRefCandidates: ComposerProps["channelRefCandidates"]
  uiHandlers: ComponentProps<typeof TextChannelSurface>["uiHandlers"]
  onOpenChild: (childId: string) => void
  onOpenProfile: OpenProfile
  onIdentity: (parentId: string, confirmed: boolean) => void
}) {
  const active = useConversationActivity()
  const metadata = useChannelMetadata(serverId, hint.id)
  const channel = metadata.data ? { ...hint, ...metadata.data } : hint
  const runtime = useCommunityRuntime()
  const [subscriptionOwner] = useState(() => Symbol("thread-split-secondary"))
  useLayoutEffect(() => {
    onIdentity(channel.id, metadata.identityKnown)
    return () => onIdentity(channel.id, false)
  }, [channel.id, metadata.identityKnown, onIdentity])
  useLayoutEffect(() => {
    if (active && metadata.canRead) communityWsClaimSecondaryChannel(runtime, subscriptionOwner, channel.id)
    else communityWsReleaseSecondaryChannel(runtime, subscriptionOwner)
    return () => {
      communityWsReleaseSecondaryChannel(runtime, subscriptionOwner)
    }
  }, [active, channel.id, metadata.canRead, runtime, subscriptionOwner])
  useNativeSystemNotificationConversationDismissal(
    viewer.id,
    { kind: "server", serverId, channelId: channel.id },
    active && metadata.canRead,
    { embedded: true },
  )
  const members = useChannelMemberViewModel({
    serverId,
    channelId: channel.id,
    channelName: channel.name,
    currentServer: server,
    channelInServer: channel,
    currentChannelMeta: null,
    isChildChannel: false,
    isNotifyUnit: false,
    currentUser: viewer,
    accessAllowed: active && metadata.canRead,
    roleDisplayAllowed: metadata.canRead,
  })
  const notifs = useNotificationSettings(false)
  const { mutate: setChannelNotif } = useSetChannelNotif()
  const notificationLevel = (notifs.channel[channel.id] as ChannelNotifLevel) ?? USE_SERVER_DEFAULT
  const inheritedNotification = resolveChannelInheritedNotification({ userServerLevel: notifs.server?.[serverId], channelDefaultLevel: channel.defaultNotificationLevel ?? metadata.canonical?.defaultNotificationLevel ?? null, serverDefaultLevel: server?.defaultNotificationLevel ?? null })
  const setNotificationLevel = (level: ChannelNotifLevel) => {
    setChannelNotif({ channelId: channel.id, level }, {
      onError: (error) => toastApiError(error, "Failed to update notification level"),
    })
  }

  const effectivePostingPolicy: ChannelPostingPolicy = channel.postingPolicy ?? "everyone"
  const effectiveBotDefaultPermission: ChannelBotDefaultPermission = channel.botDefaultPermission ?? "write"
  const renameChannel = useRenameChannel()
  const handleSetBotDefaultPermission = useCallback((permission: ChannelBotDefaultPermission) => {
    void renameChannel
      .mutateAsync({ serverId, channelId: channel.id, botDefaultPermission: permission })
      .catch((error) => toastApiError(error, "Failed to update bot permissions"))
  }, [channel.id, renameChannel, serverId])
  const {
    isReadOnlyChannel,
    canPost: canPostInChannel,
    canManagePosters,
    noAccessUserIds,
    readOnlyPosters,
  } = useReadOnlyChannelPosters({
    anchorChannelId: channel.id,
    postingPolicy: effectivePostingPolicy,
    botDefaultPermission: effectiveBotDefaultPermission,
    isChildChannel: false,
    isPrivate: members.isPrivate,
    viewerUserId: viewer.id,
    viewerRole: members.myRole,
    entryCanSend: metadata.data?.canSend,
    enabled: active && metadata.canRead,
    onSetBotDefaultPermission: handleSetBotDefaultPermission,
    botDefaultPermissionPending: Boolean(renameChannel.isPending),
  })
  const composerMembers = useMemo(
    () => (noAccessUserIds.size === 0
      ? members.composerMembers
      : members.composerMembers.filter((member) => !noAccessUserIds.has(member.userId))),
    [members.composerMembers, noAccessUserIds],
  )
  const resolvedMemberPanelProps = useMemo(
    () => (readOnlyPosters ? { ...members.memberPanelProps, readOnlyPosters } : members.memberPanelProps),
    [members.memberPanelProps, readOnlyPosters],
  )

  if (!metadata.canRead && metadata.status === "retryable-error") {
    return <ConversationResolutionErrorFrame
      retrying={metadata.retrying} onRetry={() => { void metadata.retry() }} />
  }

  const splitSubtype = isForum(channel.type) ? "forum" : "text"

  return (
    <PendingSkeletonHost
      scopeKey={`split-parent-surface:${serverId}:${channel.id}:${splitSubtype}`}
      hydrated={metadata.canRead}
      pendingFallback={<ConversationResolutionPendingFrame subtype={splitSubtype} embedded />}
    >
      {({ wrapHydrated }) => wrapHydrated(
        isForum(channel.type) ? (
          <ConversationResourceProvider value={metadata.sharedResource}>
            <ForumChannelSurface
              serverId={serverId}
              channelId={channel.id}
              channelName={channel.name}
              channelTitleState={!metadata.canonical ? "pending" : metadata.canonical.name === null ? "unavailable" : "ready"}
              viewer={viewer}
              viewerRole={members.myRole}
              onNavigateParent={onNavigateParent}
              isPrivate={members.isPrivate}
              isReadOnly={isReadOnlyChannel}
              canPost={canPostInChannel}
              canManagePosters={canManagePosters}
              canShowLeaveChannel={members.canShowLeaveChannel}
              onLeaveChannel={members.onLeaveChannel}
              notificationLevel={notificationLevel}
              inheritedNotificationLevel={inheritedNotification.level}
              defaultNotificationHint={inheritedNotification.defaultHint}
              onSetNotificationLevel={setNotificationLevel}
              composerMembers={composerMembers}
              composerMentionCandidates={members.composerMentionCandidates}
              memberPanelProps={resolvedMemberPanelProps}
              manageMembersDialog={members.manageMembersDialog}
              onOpenPost={onOpenChild}
              onOpenProfile={onOpenProfile}
              embedded
            />
          </ConversationResourceProvider>
        ) : (
          <ConversationResourceProvider value={metadata.sharedResource}>
            <TextChannelSurface
              channelId={channel.id}
              serverId={serverId}
              serverParam={serverParam}
              channelName={channel.name}
              channelTitleState={!metadata.canonical ? "pending" : metadata.canonical.name === null ? "unavailable" : "ready"}
              viewer={viewer}
              canManagePins={canManageServer(members.myRole)}
              anchorSeq={null}
              onNavigateParent={onNavigateParent}
              isPrivate={members.isPrivate}
              isReadOnly={isReadOnlyChannel}
              canPost={canPostInChannel}
              canManagePosters={canManagePosters}
              canShowLeaveChannel={members.canShowLeaveChannel}
              onLeaveChannel={members.onLeaveChannel}
              notificationLevel={notificationLevel}
              inheritedNotificationLevel={inheritedNotification.level}
              defaultNotificationHint={inheritedNotification.defaultHint}
              onSetNotificationLevel={setNotificationLevel}
              composerMembers={members.composerMembers}
              composerMentionCandidates={members.composerMentionCandidates}
              channelRefCandidates={channelRefCandidates}
              memberPanelProps={resolvedMemberPanelProps}
              manageMembersDialog={members.manageMembersDialog}
              uiHandlers={uiHandlers}
              onOpenThread={onOpenChild}
              onOpenProfile={onOpenProfile}
              resolveUserName={members.resolveUserName}
              embedded
            />
          </ConversationResourceProvider>
        ),
      )}
    </PendingSkeletonHost>
  )
}
