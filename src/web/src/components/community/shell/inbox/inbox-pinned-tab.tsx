"use client"

import type { ReactNode } from "react"
import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import { community_social_friends_accept } from "#paraglide/messages/community_social_friends_accept"
import { community_social_friends_reject } from "#paraglide/messages/community_social_friends_reject"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_action_unpin } from "#paraglide/messages/common_action_unpin"
import { common_action_unpin_named } from "#paraglide/messages/common_action_unpin_named"
import { common_label_pinned } from "#paraglide/messages/common_label_pinned"
import { common_state_retrying } from "#paraglide/messages/common_state_retrying"
import {
  community_social_friends_accept_aria,
} from "#paraglide/messages/community_social_friends_accept_aria"
import {
  community_shell_inbox_friend_requests_count,
} from "#paraglide/messages/community_shell_inbox_friend_requests_count"
import { community_shell_inbox_no_pinned_chats } from "#paraglide/messages/community_shell_inbox_no_pinned_chats"
import {
  community_shell_inbox_no_pinned_chats_desc,
} from "#paraglide/messages/community_shell_inbox_no_pinned_chats_desc"
import { community_shell_inbox_pinned_load_error } from "#paraglide/messages/community_shell_inbox_pinned_load_error"
import {
  community_social_friends_reject_aria,
} from "#paraglide/messages/community_social_friends_reject_aria"
import { community_shell_unread } from "#paraglide/messages/community_shell_unread"
import { PinOff } from "lucide-react"
import { AlertCircle, Check, type Inbox, LoaderCircle, Pin, X } from "@/components/icons/lucide"
import type { ActionableFriendRequest } from "@/hooks/community/use-friend-request-action-state"
import type { InboxFriendRequest } from "@/lib/community/models/inbox"
import type { CommunityProfile } from "@/lib/community/models/people"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { InboxIconAction } from "./inbox-unread-indicator"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Avatar } from "../../community-avatar"
import { GroupDmAvatar } from "../../group-dm-avatar"
import { useInboxCardScrollMemory } from "@/hooks/community/use-inbox-card-scroll-memory"
import {
  useTrackEmptyStateShown,
  type EmptyStateVariantMap,
} from "@/hooks/community/use-empty-state-telemetry"
import { CommunityNavigationLink } from "../community-navigation-link"
import { dmHref } from "@/lib/community/navigation/community-route"
import type { InboxPinnedDm } from "@/lib/community/models/inbox"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import styles from "./community-inbox-popover.module.css"

function formatPinnedRelativeTime(iso: string | undefined): string {
  if (!iso) return ""
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ""
  const diffMs = Math.max(0, Date.now() - date.getTime())
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return "now"
  if (mins < 60) return `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  return date.toLocaleDateString(getLocale(), { month: "short", day: "numeric" })
}

function InboxSingleDeckFrame({
  role,
  ariaLabel,
  children,
}: {
  role?: "status"
  ariaLabel?: string
  children: ReactNode
}) {
  return (
    <div
      role={role}
      aria-label={ariaLabel}
      data-fanned="false"
      className={cn(styles.deckRoot, "pointer-events-none relative flex min-h-0 flex-col overflow-visible")}
    >
      <div className={cn("pointer-events-none relative flex min-h-0 flex-col overflow-visible", styles.deckContainer)}>
        <div className={cn(styles.deckViewport, "pointer-events-none min-h-0 w-full shrink")}>
          {children}
        </div>
      </div>
      <div className={cn("pointer-events-none flex min-h-7 shrink-0 items-center justify-center gap-2 pt-1.5 pb-0.5", styles.deckDotsRow)} />
    </div>
  )
}

export function InboxEmptyCard({
  icon: Icon,
  label,
  description,
  telemetryVariant,
}: {
  icon: typeof Inbox
  label: string
  description: string
  telemetryVariant?: EmptyStateVariantMap["inbox"]
}) {
  useTrackEmptyStateShown("inbox", telemetryVariant, telemetryVariant !== undefined)
  return (
    <InboxSingleDeckFrame>
      <div
        data-slot="inbox-empty-card"
        className={cn(
          "pointer-events-auto relative flex h-full w-full flex-col rounded-3xl text-left",
          styles.deckTailCard,
          styles.emptyPillReveal,
        )}
      >
        <span className={cn("flex w-full items-center gap-2.5 px-4 pt-3.5 pb-2", styles.deckTailHeader)}>
          <span className={cn("font-brand shrink-0 text-xl font-semibold leading-none tracking-tight whitespace-nowrap", styles.deckTailScript)}>
            {label}
          </span>
        </span>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 pb-6 text-center">
          <Icon aria-hidden="true" strokeWidth={1.5} className="size-10 shrink-0 opacity-60" />
          <p className="max-w-56 text-sm leading-relaxed text-balance opacity-80">{description}</p>
        </div>
      </div>
    </InboxSingleDeckFrame>
  )
}

export function AttentionLoadError({
  title = m.community_shell_inbox_load_error_title(),
  onRetry,
  retrying = false,
}: {
  title?: string
  onRetry?: () => void
  retrying?: boolean
}) {
  return (
    <InboxSingleDeckFrame>
      <div role="alert" className={cn("pointer-events-auto flex h-full w-full flex-col rounded-3xl text-left", styles.deckTailCard)}>
        <span className={cn("flex w-full items-center gap-2.5 px-4 pt-3.5 pb-2", styles.deckTailHeader)}>
          <span className="font-brand shrink-0 text-xl font-semibold leading-none tracking-tight text-destructive whitespace-nowrap">
            {title}
          </span>
        </span>
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 pb-6 text-center">
          <AlertCircle aria-hidden="true" strokeWidth={1.5} className="size-10 shrink-0 text-destructive/80" />
          {onRetry && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={retrying}
              aria-label={retrying ? common_state_retrying() : undefined}
              onClick={onRetry}
              className="h-8 rounded-full px-3 text-xs font-semibold text-destructive hover:bg-destructive/10 hover:text-destructive"
            >
              {retrying
                ? <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" />
                : <span>{common_action_retry()}</span>}
            </Button>
          )}
        </div>
      </div>
    </InboxSingleDeckFrame>
  )
}

function InboxPinnedSkeleton() {
  return (
    <InboxSingleDeckFrame role="status" ariaLabel={m.community_shell_inbox_loading_pinned_chats()}>
      <div
        data-slot="inbox-pinned-skeleton"
        className={cn(
          "pointer-events-auto relative flex h-full w-full min-h-0 flex-col overflow-hidden rounded-3xl text-left",
          styles.deckCard,
        )}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3.5 pb-2">
          <div className="flex min-w-0 items-center gap-2">
            <Pin aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate text-sm font-semibold leading-snug tracking-tight text-foreground">
              {common_label_pinned()}
            </span>
          </div>
          <Skeleton className="h-3 w-12 rounded" />
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-1 overflow-hidden p-2">
          {[0, 1, 2].map((index) => (
            <div
              key={index}
              className={cn(
                "flex items-center gap-3 rounded-2xl px-2 py-2",
                index === 1 && "opacity-75",
                index === 2 && "opacity-45",
              )}
            >
              <Skeleton className="size-9 shrink-0 rounded-full" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Skeleton className={cn("h-3.5 rounded", index === 0 ? "w-28" : index === 1 ? "w-24" : "w-20")} />
                <Skeleton className={cn("h-3 rounded opacity-70", index === 0 ? "w-3/4" : index === 1 ? "w-3/5" : "w-1/2")} />
              </div>
              <Skeleton className="h-2.5 w-7 shrink-0 rounded opacity-65" />
            </div>
          ))}
        </div>
      </div>
    </InboxSingleDeckFrame>
  )
}

export function InboxPinnedTab({
  pinnedDms,
  loading = false,
  error = false,
  retrying = false,
  onRetry,
  onOpenPinnedDm,
  onUnpinDm,
  getScrollOffset,
  onScrollOffsetChange,
}: {
  pinnedDms: InboxPinnedDm[]
  loading?: boolean
  error?: boolean
  retrying?: boolean
  onRetry?: () => void
  onOpenPinnedDm?: (dm: InboxPinnedDm) => void
  onUnpinDm?: (channelId: string) => void
  getScrollOffset?: () => number
  onScrollOffsetChange?: (scrollTop: number) => void
}) {
  const { viewportRef, handleScroll } = useInboxCardScrollMemory({
    active: pinnedDms.length > 0,
    getSavedOffset: getScrollOffset,
    onSaveOffset: onScrollOffsetChange,
  })

  return (
    <div data-testid={tid.inboxTabScroll("pinned")} className="pointer-events-none relative flex min-h-0 flex-col justify-end overflow-visible">
      {pinnedDms.length === 0 ? (
        loading ? (
          <InboxPinnedSkeleton />
        ) : error ? (
          <AttentionLoadError
            title={community_shell_inbox_pinned_load_error()}
            onRetry={onRetry}
            retrying={retrying}
          />
        ) : (
          <InboxEmptyCard
            icon={Pin}
            label={community_shell_inbox_no_pinned_chats()}
            description={community_shell_inbox_no_pinned_chats_desc()}
            telemetryVariant="pinned_empty"
          />
        )
      ) : (
        <InboxSingleDeckFrame>
          <div
            data-slot="inbox-pinned-card"
            className={cn(
              "pointer-events-auto relative flex h-full w-full min-h-0 flex-col overflow-hidden rounded-3xl text-left",
              styles.deckCard,
            )}
          >
            <div className="flex shrink-0 items-center justify-between gap-2 px-4 pt-3.5 pb-2">
              <div className="flex min-w-0 items-center gap-2">
                <Pin aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate text-sm font-semibold leading-snug tracking-tight text-foreground">
                  {common_label_pinned()}
                </span>
              </div>
              <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
                {pinnedDms.length === 1
                  ? m.community_shell_inbox_pinned_chat_one()
                  : m.community_shell_inbox_pinned_chat_many({ count: pinnedDms.length })}
              </span>
            </div>
            <ScrollAreaRoot className="min-h-0 flex-1">
              <ScrollAreaViewport ref={viewportRef} onScroll={handleScroll} className="h-full">
                <ScrollAreaContent className="space-y-0.5 p-2">
                  {pinnedDms.map((item) => {
                    const timeLabel = formatPinnedRelativeTime(item.activityAt)
                    const previewText = item.preview?.trim()
                      || (item.kind === "group_dm"
                        ? item.memberCount
                          ? m.community_shell_quick_switcher_group_members({ count: item.memberCount })
                          : m.community_shell_inbox_group_chat()
                        : m.community_shell_quick_switcher_dm())
                    return (
                      <div
                        key={item.channelId}
                        data-testid={tid.inboxPinnedRow(item.channelId)}
                        className="group/pinned-row relative flex items-center gap-2 rounded-2xl px-2 py-2 transition-colors duration-150 hover:bg-foreground/5 focus-within:bg-foreground/5 dark:hover:bg-white/6 dark:focus-within:bg-white/6"
                      >
                        <CommunityNavigationLink
                          href={dmHref(item.channelId)}
                          onActivate={() => onOpenPinnedDm?.(item)}
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-xl text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        >
                          <span className="grid size-9 shrink-0 place-items-center">
                            {item.kind === "group_dm" && item.memberPreviews ? (
                              <GroupDmAvatar members={item.memberPreviews} size={32} />
                            ) : (
                              <Avatar
                                label={item.avatar}
                                seed={item.userId}
                                size={36}
                                presence={item.presence}
                                ringColor="var(--popover)"
                              />
                            )}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span
                                className={cn(
                                  "min-w-0 truncate text-sm leading-snug",
                                  item.unread ? "font-semibold text-foreground" : "font-medium text-foreground/90",
                                )}
                              >
                                {item.name}
                                {item.kind === "dm" && item.discriminator && (
                                  <span className="ml-1 text-xs font-normal text-muted-foreground/70">
                                    #{item.discriminator}
                                  </span>
                                )}
                              </span>
                              {item.unread && (
                                item.unreadCount && item.unreadCount > 0 ? (
                                  <span
                                    data-slot="inbox-pinned-unread-count"
                                    className={cn(
                                      styles.pinnedUnreadBadge,
                                      "grid h-4 min-w-4 shrink-0 place-items-center rounded-full bg-primary px-1 font-bold tabular-nums text-primary-foreground",
                                    )}
                                  >
                                    {item.unreadCount > 99 ? "99+" : item.unreadCount}
                                  </span>
                                ) : (
                                  <span
                                    data-slot="inbox-pinned-unread-dot"
                                    aria-label={community_shell_unread()}
                                    className="size-2 shrink-0 rounded-full bg-primary"
                                  />
                                )
                              )}
                            </div>
                            <p
                              className={cn(
                                "mt-0.5 truncate text-xs leading-snug",
                                item.unread ? "text-foreground/75" : "text-muted-foreground",
                              )}
                            >
                              {previewText}
                            </p>
                          </div>
                          {(timeLabel || onUnpinDm) && (
                            <span
                              data-slot={timeLabel ? "inbox-pinned-time" : undefined}
                              className={cn(
                                "shrink-0 text-right text-xs leading-tight tabular-nums text-muted-foreground/75 transition-opacity duration-150",
                                !timeLabel && "hidden sm:block sm:w-8",
                                timeLabel && onUnpinDm && "sm:min-w-8 sm:group-hover/pinned-row:opacity-0 sm:group-focus-within/pinned-row:opacity-0",
                              )}
                            >
                              {timeLabel}
                            </span>
                          )}
                        </CommunityNavigationLink>
                        {onUnpinDm && (
                          <IconButton
                            variant="ghost"
                            size="icon-sm"
                            tooltip={common_action_unpin()}
                            aria-label={common_action_unpin_named({ name: item.name })}
                            data-testid={tid.inboxPinnedUnpin(item.channelId)}
                            onClick={(event) => {
                              event.stopPropagation()
                              onUnpinDm(item.channelId)
                            }}
                            className="size-8 shrink-0 rounded-full text-muted-foreground transition-opacity duration-150 hover:bg-foreground/8 hover:text-foreground dark:hover:bg-white/10 sm:pointer-events-none sm:absolute sm:top-1/2 sm:right-2 sm:-translate-y-1/2 sm:opacity-0 sm:group-hover/pinned-row:pointer-events-auto sm:group-hover/pinned-row:opacity-100 sm:group-focus-within/pinned-row:pointer-events-auto sm:group-focus-within/pinned-row:opacity-100"
                          >
                            <PinOff aria-hidden="true" className="size-3.5" />
                          </IconButton>
                        )}
                      </div>
                    )
                  })}
                </ScrollAreaContent>
              </ScrollAreaViewport>
              <ScrollBar orientation="vertical" />
            </ScrollAreaRoot>
          </div>
        </InboxSingleDeckFrame>
      )}
    </div>
  )
}

export function InboxFriendRequestsSection({
  friendRequests,
  profilesByUserId,
  onOpenFriendRequests,
  onAcceptFriendRequest,
  onRejectFriendRequest,
  onRetryFriendRequest,
}: {
  friendRequests: ActionableFriendRequest<InboxFriendRequest>[]
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  onOpenFriendRequests?: () => void
  onAcceptFriendRequest?: (item: ActionableFriendRequest<InboxFriendRequest>) => void
  onRejectFriendRequest?: (item: ActionableFriendRequest<InboxFriendRequest>) => void
  onRetryFriendRequest?: (item: ActionableFriendRequest<InboxFriendRequest>) => void
}) {
  return (
    <ScrollAreaRoot className="pointer-events-auto mb-1 max-h-36 shrink-0 overflow-hidden">
      <ScrollAreaViewport className="max-h-36 overflow-x-hidden overflow-y-auto overscroll-contain">
        <ScrollAreaContent className="flex flex-col gap-1.5 px-4 py-1 sm:px-24">
          <div
            className={cn(
              "w-fit rounded-full px-2.5 py-0.5 text-xs font-medium text-muted-foreground",
              styles.floatingPill,
            )}
          >
            {community_shell_inbox_friend_requests_count({ count: friendRequests.length })}
          </div>
          {friendRequests.map((item) => {
            const request = item.row
            if (request.pendingIdentity) {
              return (
                <div
                  key={request.id}
                  data-testid={tid.inboxFriendRequest(request.id)}
                  className={cn("flex items-center gap-2 rounded-2xl px-3 py-2 sm:px-3.5", styles.floatingPill)}
                >
                  <Skeleton className="size-8 shrink-0 rounded-full" />
                  <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <Skeleton className="h-3.5 w-28 rounded" />
                  </div>
                </div>
              )
            }
            const profile = readCommunityProfile(profilesByUserId.get(request.userId), request.userId)
            const pending = item.status === "pending"
            return (
              <div
                key={request.id}
                data-testid={tid.inboxFriendRequest(request.id)}
                aria-busy={pending || undefined}
                className={cn(
                  "rounded-2xl px-3 py-1.5 transition-colors duration-150 motion-reduce:transition-none",
                  "sm:px-3.5 sm:py-2",
                  styles.floatingPill,
                )}
              >
                <div className="flex items-center gap-2">
                  <button
                    data-testid={tid.inboxFriendRequestOpen(request.id)}
                    onClick={onOpenFriendRequests}
                    className={cn(
                      "flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg text-left text-sm",
                      "outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8",
                    )}
                  >
                    <Avatar label={profile.avatar} seed={request.userId} size={32} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">
                        {profile.name}
                        {profile.discriminator && (
                          <span className="ml-1 text-xs font-normal tracking-wide text-muted-foreground">
                            #{profile.discriminator}
                          </span>
                        )}
                      </span>
                    </span>
                  </button>
                  <div className="-me-1.5 flex shrink-0 gap-0.5 sm:-me-1">
                    <InboxIconAction
                      compact
                      data-testid={tid.inboxFriendRequestAccept(request.id)}
                      disabled={pending}
                      onClick={() => onAcceptFriendRequest?.(item)}
                      tooltip={community_social_friends_accept()}
                      aria-label={community_social_friends_accept_aria({ name: profile.name })}
                      className="text-muted-foreground"
                    >
                      {pending && item.action === "accept"
                        ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
                        : <Check className={pending ? "size-4" : "size-4 text-status-online"} />}
                    </InboxIconAction>
                    <InboxIconAction
                      compact
                      data-testid={tid.inboxFriendRequestReject(request.id)}
                      disabled={pending}
                      onClick={() => onRejectFriendRequest?.(item)}
                      tooltip={community_social_friends_reject()}
                      aria-label={community_social_friends_reject_aria({ name: profile.name })}
                      className="text-muted-foreground"
                    >
                      {pending && item.action === "reject"
                        ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
                        : <X className="size-4 text-destructive" />}
                    </InboxIconAction>
                  </div>
                </div>
                {item.error && (
                  <div
                    role="status"
                    aria-live="polite"
                    className="mt-1 flex items-center justify-end gap-2 text-xs text-destructive"
                  >
                    <span>{item.error}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="min-h-11 min-w-11 font-medium underline sm:min-h-0 sm:min-w-0"
                      onClick={() => onRetryFriendRequest?.(item)}
                    >
                      {common_action_retry()}
                    </Button>
                  </div>
                )}
              </div>
            )
          })}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollBar orientation="vertical" className="right-0.5" />
    </ScrollAreaRoot>
  )
}
