"use client"

import { community_channels_add_members } from "#paraglide/messages/community_channels_add_members"
import {
  community_channels_readonly_private_empty_hint,
} from "#paraglide/messages/community_channels_readonly_private_empty_hint"
import { useMemo } from "react"
import { useBreakpoint, type Breakpoint } from "@/hooks/use-mobile"
import { ChannelHeader } from "@/components/community/channels/channel-header"
import { UserPlus } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { EntityIcon } from "@/components/community/entity-icon"
import { trackEmptyStateCtaClick } from "@/hooks/community/use-empty-state-telemetry"
import { getPrivateChannelLeaveDescription } from "./channel-read-only"
import {
  ChannelMessageSurfaceShell,
  useChannelRightPanel,
  useChannelSurfaceFeed,
  type SharedChannelSurfaceProps,
} from "./channel-message-surface"

function isSoloPrivateChannelViewer({
  isPrivateChannel,
  known,
  loading,
  failed,
  hasMore,
  query,
  members,
  currentUserId,
}: {
  isPrivateChannel: boolean
  known: boolean
  loading: boolean
  failed: boolean
  hasMore: boolean
  query: string
  members: ReadonlyArray<{ userId: string }>
  currentUserId?: string
}): boolean {
  return (
    isPrivateChannel
    && known
    && !loading
    && !failed
    && !hasMore
    && !query.trim()
    && Boolean(currentUserId)
    && members.length === 1
    && members[0]?.userId === currentUserId
  )
}

export function TextChannelSurface(props: SharedChannelSurfaceProps & {
  serverId: string
  serverParam: string
  onNavigateParent?: () => void
  onOpenThread: (threadId: string) => void
  breakpoint?: Breakpoint
  secondary?: boolean
}) {
  const {
    channelId,
    serverId,
    channelName,
    channelTitleState = "ready",
    viewer,
    anchorMessageId = null,
    anchorSeq = null,
    onNavigateParent,
    isPrivate,
    isReadOnly = false,
    canPost = true,
    canShowLeaveChannel,
    onLeaveChannel,
    notificationLevel,
    inheritedNotificationLevel,
    defaultNotificationHint,
    onSetNotificationLevel,
    composerMembers,
    memberPanelProps,
    onOpenThread,
    breakpoint: breakpointProp,
    embedded = false,
    secondary = false,
  } = props
  const detectedBreakpoint = useBreakpoint()
  const breakpoint = breakpointProp ?? detectedBreakpoint
  const { rightPanel, setRightPanel, togglePanel, openPinned } = useChannelRightPanel(channelId)
  const surfaceFeed = useChannelSurfaceFeed({
    channelId,
    serverId,
    viewerUserId: viewer.id,
    anchorMessageId,
    anchorSeq,
    rightPanel,
    composerMembers,
    canPost,
  })
  const handleLeaveChannel = useMemo(() => (
    onLeaveChannel
      ? async () => {
          await onLeaveChannel()
          onNavigateParent?.()
        }
      : undefined
  ), [onLeaveChannel, onNavigateParent])
  const isSoloPrivateChannel = isSoloPrivateChannelViewer({
    isPrivateChannel: Boolean(isPrivate),
    known: Boolean(memberPanelProps.membersKnown),
    loading: Boolean(memberPanelProps.membersLoading),
    failed: Boolean(memberPanelProps.membersFailed),
    hasMore: Boolean(memberPanelProps.membersHasMore),
    query: "",
    members: memberPanelProps.members,
    currentUserId: viewer.id,
  })
  const canAddSoloPrivateMembers = Boolean(memberPanelProps.onAddMember) && memberPanelProps.memberActionsEnabled !== false
  const soloPrivateHero = isSoloPrivateChannel ? (
    <>
      <div data-slot="message-list-hero-icon" className="mt-4 mb-2 grid size-12 place-items-center rounded-full bg-muted/60">
        <EntityIcon kind="text" className="text-xl text-muted-foreground" />
      </div>
      <h2 className="text-2xl font-semibold leading-tight">{channelName}</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        {community_channels_readonly_private_empty_hint()}
      </p>
      {canAddSoloPrivateMembers && memberPanelProps.onAddMember ? (
        <div className="mt-4">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 gap-1.5 sm:min-h-9"
            onClick={() => {
              trackEmptyStateCtaClick("text_channel", "solo_private", "add_members", {
                preview: embedded,
              })
              memberPanelProps.onAddMember?.()
            }}
          >
            <UserPlus aria-hidden="true" className="size-4" />
            {community_channels_add_members()}
          </Button>
        </div>
      ) : null}
    </>
  ) : undefined

  const headerElement = useMemo(() => (
    <ChannelHeader
      channel={channelName}
      titleState={channelTitleState}
      kind="text"
      rightPanel={rightPanel}
      onToggle={togglePanel}
      notifLevel={notificationLevel}
      inheritedNotifLevel={inheritedNotificationLevel}
      defaultNotifHint={defaultNotificationHint}
      onSetNotifLevel={onSetNotificationLevel}
      mobileBack={onNavigateParent}
      isPrivate={isPrivate}
      isReadOnly={isReadOnly}
      leaveDescription={isPrivate ? getPrivateChannelLeaveDescription() : undefined}
      showLeave={canShowLeaveChannel}
      onLeave={handleLeaveChannel}
    />
  ), [
    canShowLeaveChannel,
    channelName,
    channelTitleState,
    defaultNotificationHint,
    handleLeaveChannel,
    inheritedNotificationLevel,
    isPrivate,
    isReadOnly,
    notificationLevel,
    onNavigateParent,
    onSetNotificationLevel,
    rightPanel,
    togglePanel,
  ])

  return (
    <ChannelMessageSurfaceShell
      {...props}
      {...surfaceFeed}
      subtype="text"
      embedded={embedded}
      secondary={secondary}
      rightPanel={rightPanel}
      setRightPanel={setRightPanel}
      openPinned={openPinned}
      onOpenThread={onOpenThread}
      onOpenPanelThread={onOpenThread}
      header={headerElement}
      hero={soloPrivateHero}
      emptyStateTelemetry={{
        surface: "text_channel",
        variant: isSoloPrivateChannel ? "solo_private" : "default",
      }}
      autoFocusComposer={breakpoint === "desktop" && !embedded && !secondary}
      deferEditorMount={breakpoint !== "unknown" || embedded || secondary}
      deferEditorDelayMs={250}
      draftKey={`${serverId}/${channelId}`}
    />
  )
}
