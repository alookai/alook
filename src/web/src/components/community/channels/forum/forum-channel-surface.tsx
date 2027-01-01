"use client"

import * as m from "#paraglide/messages"
import {
  community_shell_err_thread_pin_limit,
} from "#paraglide/messages/community_shell_err_thread_pin_limit"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { useCallback, useEffect, type CSSProperties, type ReactNode } from "react"
import { failAnalyticsTimer, startAnalyticsTimer } from "@/lib/analytics-foundation"
import { toastApiError } from "@/lib/api/client"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { canManageServer, FORUM_ARCHIVE_TAG, type CommunityRole as Role, type NotifLevel } from "@alook/shared"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { RightPanel } from "@/components/community/shell/panel-types"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useThemePackDecorations } from "@/lib/theme/pack-decorations"
import { useThemeScope } from "@/lib/theme/theme-scope"

const DESKTOP_MAIN_BACKDROP_STYLE = { "--alook-main-backdrop-top": "0px" } as CSSProperties
import { ChannelHeader, type ChannelNotifLevel } from "@/components/community/channels/channel-header"
import type { ChannelMemberPanelProps } from "@/components/community/members/channel-member-view-model"
import { CommunityPanel } from "@/components/community/shell/community-panel"
import type { NewForumThread } from "@/components/community/channels/forum/create-forum-thread"
import type { ComposerProps } from "@/components/community/messages/composer/composer"
import { ForumSurface } from "@/components/community/channels/forum/forum-surface"
import {
  ChannelReadOnlyWriterNotice,
  getPrivateChannelLeaveDescription,
} from "../channel-read-only"
import type { Member } from "@/lib/community/models/people"
import type { MessageHeaderTitleState } from "../message-header"
import {
  useCreateForumThread,
  useDeleteForumThread,
  usePinThread,
  useUpdatePostTags,
} from "@/hooks/community/mutations"

export function ForumChannelSurface({
  serverId,
  channelId,
  channelName,
  channelTitleState = "ready",
  viewer,
  viewerRole,
  onNavigateParent,
  isPrivate,
  isReadOnly = false,
  canPost = true,
  canManagePosters = false,
  canShowLeaveChannel,
  onLeaveChannel,
  notificationLevel,
  inheritedNotificationLevel,
  defaultNotificationHint,
  onSetNotificationLevel,
  composerMembers,
  composerMentionCandidates,
  channelRefCandidates,
  channelRefCandidateSource,
  memberPanelProps,
  manageMembersDialog,
  onOpenPost,
  onOpenProfile,
  embedded = false,
  routeTag,
  onSelectTag,
}: {
  serverId: string
  channelId: string
  channelName: string
  channelTitleState?: MessageHeaderTitleState
  viewer: { id: string }
  viewerRole: Role | undefined
  onNavigateParent?: () => void
  isPrivate?: boolean
  isReadOnly?: boolean
  canPost?: boolean
  canManagePosters?: boolean
  canShowLeaveChannel?: boolean
  onLeaveChannel?: () => Promise<void>
  notificationLevel: ChannelNotifLevel
  inheritedNotificationLevel?: NotifLevel
  defaultNotificationHint?: string
  onSetNotificationLevel: (level: ChannelNotifLevel) => void
  composerMembers: Member[]
  composerMentionCandidates?: ComposerProps["mentionCandidates"]
  channelRefCandidates?: ComposerProps["channelRefCandidates"]
  channelRefCandidateSource?: ComposerProps["channelRefCandidateSource"]
  memberPanelProps: ChannelMemberPanelProps
  manageMembersDialog: ReactNode
  onOpenPost: (postId: string) => void
  onOpenProfile: OpenProfile
  embedded?: boolean
  routeTag?: string | null
  onSelectTag?: (tag: string) => void
}) {
  const source = useCommunityViewSource(`forum-surface:${serverId}:${channelId}`)
  const [panelState, setPanelState] = useAtom(useCreateAtom<{ channelId: string; panel: RightPanel }>({
    channelId,
    panel: null,
  }))
  const rightPanel = panelState.channelId === channelId ? panelState.panel : null
  const createForumThreadMut = useCreateForumThread()
  const updatePostTagsMut = useUpdatePostTags()
  const deleteForumThreadMut = useDeleteForumThread()
  const pinThreadMut = usePinThread()

  useEffect(() => {
    setPanelState((current) =>
      current.channelId === channelId && current.panel === null
        ? current
        : { channelId, panel: null },
    )
  }, [channelId, setPanelState])

  const togglePanel = useCallback((panel: Exclude<RightPanel, null>) => {
    setPanelState((current) => ({
      channelId,
      panel: current.channelId === channelId && current.panel === panel ? null : panel,
    }))
  }, [channelId, setPanelState])
  const createForumThread = useCallback(async (post: NewForumThread) => {
    post.assertActive?.()
    const timerToken = startAnalyticsTimer("nav", "thread.open", { surface: "create" })
    try {
      const data = await createForumThreadMut.mutateAsync({
        nonce: post.nonce,
        assertActive: post.assertActive,
        channelId,
        name: post.name,
        content: post.content,
        attachments: post.attachments,
        mentionType: post.mentionType,
      })
      post.assertActive?.()
      post.onCreated?.()
      onOpenPost(data.threadId)
    } catch (error) {
      failAnalyticsTimer("nav", error, timerToken)
      throw error
    }
  }, [channelId, createForumThreadMut, onOpenPost])
  const canManage = canManageServer(viewerRole)
  const Body = embedded ? "div" : "main"
  const breakpoint = useBreakpoint()
  const themeScope = useThemeScope()
  const decorations = useThemePackDecorations(themeScope.packId)
  const MainBackdrop = breakpoint !== "mobile" ? decorations?.mainBackdrop : undefined

  return (
    <>
{(
        <ChannelHeader
          channel={channelName}
          titleState={channelTitleState}
          kind="forum"
          rightPanel={rightPanel}
          onToggle={togglePanel}
          notifLevel={notificationLevel}
          inheritedNotifLevel={inheritedNotificationLevel}
          defaultNotifHint={defaultNotificationHint}
          onSetNotifLevel={onSetNotificationLevel}
          mobileBack={onNavigateParent}
          tools={{ threads: false, pinned: false }}
          isPrivate={isPrivate}
          isReadOnly={isReadOnly}
          leaveDescription={isPrivate ? getPrivateChannelLeaveDescription() : undefined}
          showLeave={canShowLeaveChannel}
          onLeave={onLeaveChannel ? async () => { await onLeaveChannel(); onNavigateParent?.() } : undefined}
        />
      )}
{(
        <Body className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col">
          {MainBackdrop && (
            <div
              aria-hidden
              data-slot="community-main-backdrop"
              data-pane-main-backdrop=""
              style={DESKTOP_MAIN_BACKDROP_STYLE}
              className="pointer-events-none absolute inset-0 z-10 overflow-hidden max-sm:hidden"
            >
              <MainBackdrop mode={themeScope.mode} />
            </div>
          )}
          {isReadOnly && canPost && (
            <div className="bg-muted/20">
              <ChannelReadOnlyWriterNotice
                canManagePosters={canManagePosters}
                onManagePosters={canManagePosters ? () => setPanelState({ channelId, panel: "members" }) : undefined}
              />
            </div>
          )}
          <ForumSurface
            serverId={serverId}
            forumChannelId={channelId}
            routeTag={routeTag}
            onSelectTag={onSelectTag}
            members={composerMembers}
            mentionCandidates={composerMentionCandidates}
            channelRefCandidates={channelRefCandidates}
            channelRefCandidateSource={channelRefCandidateSource}
            onOpenPost={onOpenPost}
            readOnly={!canPost}
            onCreatePost={createForumThread}
            canEditPostTags={(post) => !canPost ? false : post.authorId === viewer.id ? true : viewerRole === undefined ? undefined : canManage}
            savingTagsFor={updatePostTagsMut.isPending ? updatePostTagsMut.variables?.threadId ?? null : null}
            onEditPostTags={async (post, tags) => {
              const assertActive = source.capture()
              await updatePostTagsMut.mutateAsync(
                {
                  assertActive,
                  serverId,
                  forumChannelId: channelId,
                  threadId: post.id,
                  openerMessageId: post.openerMessageId,
                  previousTags: post.tags ?? [],
                  tags,
                },
                {
                  onError: (error) =>
                    toastApiError(error, m.community_channels_forum_update_tags_failed(), {
                      assertActive,
                      map: CHANNEL_ERROR_MAP,
                    }),
                },
              )
            }}
            canDeletePost={(post) => post.authorId === viewer.id ? true : viewerRole === undefined ? undefined : canManage}
            deletingPost={deleteForumThreadMut.isPending ? deleteForumThreadMut.variables?.threadId ?? null : null}
            onDeletePost={(post) => {
              const assertActive = source.capture()
              deleteForumThreadMut.mutate(
                {
                  assertActive,
                  serverId,
                  forumChannelId: channelId,
                  threadId: post.id,
                  openerMessageId: post.openerMessageId,
                },
                {
                  onError: (error) =>
                    toastApiError(error, m.community_channels_forum_delete_post_failed(), {
                      assertActive,
                      map: CHANNEL_ERROR_MAP,
                    }),
                },
              )
            }}
            onTogglePinPost={(post) => {
              if (post.tags.includes(FORUM_ARCHIVE_TAG)) return
              const assertActive = source.capture()
              const nextPinned = !post.pinnedAt
              pinThreadMut.mutate(
                {
                  assertActive,
                  channelId: post.id,
                  serverId,
                  parentChannelId: channelId,
                  pinned: nextPinned,
                },
                {
                  onError: (error) => toastApiError(
                    error,
                    nextPinned
                      ? m.community_channels_forum_pin_post_failed()
                      : m.community_channels_forum_unpin_post_failed(),
                    {
                      assertActive,
                      map: {
                        ...CHANNEL_ERROR_MAP,
                        thread_pin_limit_reached: (p) =>
                          community_shell_err_thread_pin_limit({
                            limit: typeof p?.limit === "number" ? p.limit : 5,
                          }),
                      },
                    },
                  ),
                },
              )
            }}
          />
        </Body>
      )}
{(
        <CommunityPanel
          open={rightPanel !== null && rightPanel !== "pinned"}
          onOpenChange={(open) => { if (!open) setPanelState({ channelId, panel: null }) }}
          kind={rightPanel === "pinned" ? null : rightPanel}
          {...memberPanelProps}
          threads={[]}
          onOpenThread={onOpenPost}
          onOpenProfile={onOpenProfile}
        />
      )}
{manageMembersDialog}
</>
  )
}
