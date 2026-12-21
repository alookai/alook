"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { Bookmark, X } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { CommunityNavigationLink } from "../community-navigation-link"
import { channelHref, dmHref } from "@/lib/community/navigation/community-route"
import { useInboxCardExit } from "@/hooks/community/use-inbox-card-exit"
import { useInboxCardScrollMemory } from "@/hooks/community/use-inbox-card-scroll-memory"
import type { warmInboxJumpTarget } from "@/hooks/community/use-inbox-warmup"
import type { InboxReplyJumpTarget, Marked } from "@/lib/community/models/inbox"
import type { FileAttachment, ImagePreview } from "@/lib/community/models/message"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import { avatarInitial } from "@/lib/community/media/avatar"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { InboxMessagePreview } from "./inbox-message-preview"
import { InboxUnreadCardDeck } from "./inbox-unread-card-deck"
import { AttentionLoadError, InboxEmptyCard } from "./inbox-pinned-tab"
import { InboxUnreadsSkeleton } from "./inbox-deck-placeholders"
import {
  INBOX_IDENTITY_ACTION_CLASS_NAME,
  INBOX_IDENTITY_STICKER_STYLE,
  InboxDmCardIdentity,
  InboxServerCardIdentity,
} from "./inbox-unread-indicator"
import type { useCanonicalCategoriesById, useCanonicalServersById, useChannelsByIds, useDmProjection } from "@/lib/community-db/projections"
import styles from "./community-inbox-popover.module.css"

type InboxCardDirectory = {
  channels: ReturnType<typeof useChannelsByIds>
  categories: ReturnType<typeof useCanonicalCategoriesById>
  servers: ReturnType<typeof useCanonicalServersById>
  dms: ReturnType<typeof useDmProjection>
}

function resolveMarkedChannelLocation(directory: InboxCardDirectory, channelId: string, parentChannelId?: string | null) {
  const channel = directory.channels.get(channelId)
  const parent = channel?.parentChannelId ?? parentChannelId
  if (parent) return directory.channels.get(parent)?.name
  return channel?.categoryId ? directory.categories.get(channel.categoryId)?.name : undefined
}

function MarkedDeckCard({
  mk,
  meta,
  directory,
  peer,
  onOpenMarked,
  onWarmTarget,
  onOpenReplyTarget,
  onUnmark,
  viewerUserId,
  onSubmitDecisionCard,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  getScrollOffset,
  onScrollOffsetChange,
}: {
  mk: Marked
  meta: { isActive: boolean; isPreviewOnly: boolean }
  directory: InboxCardDirectory
  peer: InboxCardDirectory["dms"] extends Array<infer T> | undefined ? T | undefined : undefined
  onOpenMarked?: (m: Marked) => void
  onWarmTarget?: (target: Parameters<typeof warmInboxJumpTarget>[1]) => void
  onOpenReplyTarget?: (target: InboxReplyJumpTarget) => void
  onUnmark?: (messageId: string) => void
  viewerUserId?: string | null
  onSubmitDecisionCard?: (channelId: string, messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null }>
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  getScrollOffset?: () => number
  onScrollOffsetChange?: (scrollTop: number) => void
}) {
  const { viewportRef, handleScroll } = useInboxCardScrollMemory({
    active: meta.isActive && !meta.isPreviewOnly,
    getSavedOffset: getScrollOffset,
    onSaveOffset: onScrollOffsetChange,
  })
  const channel = directory.channels.get(mk.channelId)
  const server = mk.serverId ? directory.servers.get(mk.serverId) : undefined
  const isGroupDmThread = !mk.serverId && Boolean(mk.parentChannelId || channel?.type === "thread")
  const isGroupDm = !mk.serverId && (isGroupDmThread || peer?.kind === "group_dm" || channel?.type === "group_dm")
  const name = isGroupDmThread
    ? `${peer?.name ?? (mk.server || "Group chat")} · ${channel?.name ?? mk.channel}`
    : (peer?.name ?? channel?.name ?? mk.channel)
  const open = onOpenMarked ? () => onOpenMarked(mk) : undefined
  const isOtherAuthorInDm = !mk.serverId && Boolean(peer?.userId && mk.m.authorId && mk.m.authorId !== peer.userId)
  const continuation = !mk.serverId && !isGroupDm && !isOtherAuthorInDm
  const markedSeqQuery = mk.m.seq != null ? `?seq=${mk.m.seq}` : ""
  const markedHref = mk.serverId
    ? `${channelHref(mk.serverId, mk.channelId)}${markedSeqQuery}`
    : `${dmHref(mk.channelId)}${markedSeqQuery}`
  const warmMarked = () => onWarmTarget?.({
    href: markedHref,
    channelId: mk.channelId,
    serverId: mk.serverId,
    channelType: channel?.type,
    ...(mk.m.seq != null ? { anchorSeq: mk.m.seq } : {}),
  })
  return (
    <article
      data-testid={tid.inboxMarkedCard(mk.id)}
      data-slot="inbox-deck-card"
      className={cn(
        "flex h-full min-h-0 flex-col overflow-hidden rounded-3xl text-card-foreground",
        styles.deckCard,
      )}
    >
      <header
        data-slot="inbox-card-header"
        data-expanded="true"
        className="flex min-w-0 shrink-0 items-center justify-between gap-2 px-3.5 pt-3 pb-2.5"
      >
        <div className="min-w-0 flex-1">
          <Badge
            variant={open ? "outline" : "ghost"}
            style={open ? INBOX_IDENTITY_STICKER_STYLE : undefined}
            className={cn(INBOX_IDENTITY_ACTION_CLASS_NAME, !open && "cursor-default px-0")}
            render={open ? (
              <CommunityNavigationLink
                href={markedHref}
                tabIndex={meta.isActive ? undefined : -1}
                onPointerEnter={warmMarked}
                onFocus={warmMarked}
                onPointerDown={(event) => { if (event.pointerType === "touch") warmMarked() }}
                onActivate={open}
              />
            ) : (
              <button type="button" tabIndex={meta.isActive ? undefined : -1} disabled />
            )}
          >
            {mk.serverId
              ? <InboxServerCardIdentity name={name} kind={channel?.type === "dm" || channel?.type === "group_dm" || channel?.type === "work_thread" ? undefined : channel?.type}
                  location={resolveMarkedChannelLocation(directory, mk.channelId, mk.parentChannelId)}
                  server={{ serverId: mk.serverId, serverName: server?.name ?? mk.server, serverIcon: server?.icon }}
                  showJumpCue={Boolean(open)} />
              : <InboxDmCardIdentity name={name} avatar={peer?.avatar ?? avatarInitial(name)}
                  userId={peer?.userId ?? mk.channelId} discriminator={peer?.discriminator}
                  groupMembers={isGroupDm ? (peer?.memberPreviews ?? []) : undefined}
                  showJumpCue={Boolean(open)} />}
          </Badge>
        </div>
        {onUnmark && (
          <IconButton
            variant="secondary"
            size="icon"
            tabIndex={meta.isActive ? undefined : -1}
            tooltip="Unmark"
            data-testid={tid.inboxUnmark(mk.m.id)}
            className="relative size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground focus-visible:ring-inset"
            onClick={() => onUnmark(mk.m.id)}
          >
            <X className="size-4" />
          </IconButton>
        )}
      </header>
      <ScrollAreaRoot
        data-slot="inbox-card-preview"
        className="min-h-0 flex-1 overflow-hidden"
      >
        <ScrollAreaViewport
          ref={viewportRef}
          onScroll={handleScroll}
          className={cn(
            "h-full overflow-x-hidden overflow-y-auto",
            styles.deckCardScroll,
          )}
        >
          <ScrollAreaContent className="px-3.5 pt-0.5 pb-2">
            {!meta.isPreviewOnly && (
              <div data-slot="inbox-card-messages" className="min-w-0">
                <InboxMessagePreview
                  message={{ ...mk.m, grouped: false }}
                  continuation={continuation}
                  first
                  onOpen={open}
                  onJumpReply={onOpenReplyTarget && mk.m.replyTo && !mk.m.replyTo.deleted
                    ? () => onOpenReplyTarget({ channelId: mk.channelId, serverId: mk.serverId, messageId: mk.m.replyTo!.id })
                    : undefined}
                  viewerUserId={viewerUserId}
                  onSubmitDecisionCard={onSubmitDecisionCard
                    ? (messageId, content, nonce) => onSubmitDecisionCard(mk.channelId, messageId, content, nonce)
                    : undefined}
                  onPreviewImage={onPreviewImage}
                  onPreviewAttachment={onPreviewAttachment}
                  onOpenPage={onOpenPage}
                />
              </div>
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        {meta.isActive && <ScrollBar orientation="vertical" className="right-1 py-2" />}
      </ScrollAreaRoot>
    </article>
  )
}

export function InboxMarkedTab({
  marked,
  loading,
  error,
  retrying,
  onRetry,
  onOpenMarked,
  onWarmTarget,
  onOpenReplyTarget,
  onUnmark,
  viewerUserId,
  onSubmitDecisionCard,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  directory,
  getScrollOffset,
  onScrollOffsetChange,
}: {
  marked: Marked[]
  loading?: boolean
  error?: boolean
  retrying?: boolean
  onRetry?: () => void
  onOpenMarked?: (m: Marked) => void
  onWarmTarget?: (target: Parameters<typeof warmInboxJumpTarget>[1]) => void
  onOpenReplyTarget?: (target: InboxReplyJumpTarget) => void
  onUnmark?: (messageId: string) => void
  viewerUserId?: string | null
  onSubmitDecisionCard?: (channelId: string, messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null }>
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  directory: InboxCardDirectory
  getScrollOffset?: (cardKey?: string) => number
  onScrollOffsetChange?: (scrollTop: number, cardKey?: string) => void
}) {
  const [selection, setSelection] = useState<{
    key: string | null
    fallbackIndex: number
    promotedKey: string | null
  }>({
    key: null,
    fallbackIndex: 0,
    promotedKey: null,
  })
  const peersByChannel = useMemo(() => new Map(directory.dms?.map(dm => [dm.id, dm])), [directory.dms])
  const matchedIndex = selection.key
    ? marked.findIndex((item) => item.id === selection.key)
    : -1
  const activeIndex = marked.length === 0
    ? 0
    : matchedIndex !== -1
      ? matchedIndex
      : Math.max(0, Math.min(selection.fallbackIndex, marked.length - 1))
  const activeEntry = marked[activeIndex] ?? null
  if (marked.length === 0) {
    if (selection.key !== null || selection.fallbackIndex !== 0 || selection.promotedKey !== null) {
      setSelection({ key: null, fallbackIndex: 0, promotedKey: null })
    }
  } else if (activeEntry) {
    if (selection.key === null) {
      setSelection({ key: activeEntry.id, fallbackIndex: activeIndex, promotedKey: null })
    } else if (matchedIndex === -1) {
      setSelection({ key: activeEntry.id, fallbackIndex: activeIndex, promotedKey: activeEntry.id })
    } else if (selection.fallbackIndex !== matchedIndex) {
      setSelection({ key: activeEntry.id, fallbackIndex: matchedIndex, promotedKey: selection.promotedKey })
    }
  }
  const promotedKey = activeEntry && selection.promotedKey === activeEntry.id ? activeEntry.id : null
  const markedHostRef = useRef<HTMLDivElement>(null)
  const suppressExitRef = useRef(false)
  const getMarkedKey = useCallback((item: Marked) => item.id, [])
  const bindActiveMarkedSlot = useInboxCardExit({
    hostRef: markedHostRef,
    items: marked,
    getKey: getMarkedKey,
    activeKey: activeEntry?.id ?? null,
    suppressExitRef,
  })

  const handleActiveIndexChange = useCallback((nextIndex: number) => {
    const clamped = Math.max(0, Math.min(nextIndex, Math.max(0, marked.length - 1)))
    const nextEntry = marked[clamped]
    setSelection({
      key: nextEntry?.id ?? null,
      fallbackIndex: clamped,
      promotedKey: null,
    })
  }, [marked])

  const openMarked = onOpenMarked
    ? (item: Marked) => { suppressExitRef.current = true; onOpenMarked(item) }
    : undefined

  const renderMarkedCard = (mk: Marked, meta: { isActive: boolean; isPreviewOnly: boolean }) => (
    <MarkedDeckCard
      mk={mk}
      meta={meta}
      directory={directory}
      peer={peersByChannel.get(mk.parentChannelId ?? mk.channelId)}
      onOpenMarked={openMarked}
      onWarmTarget={onWarmTarget}
      onOpenReplyTarget={onOpenReplyTarget}
      onUnmark={onUnmark}
      viewerUserId={viewerUserId}
      onSubmitDecisionCard={onSubmitDecisionCard}
      onPreviewImage={onPreviewImage}
      onPreviewAttachment={onPreviewAttachment}
      onOpenPage={onOpenPage}
      getScrollOffset={getScrollOffset ? () => getScrollOffset(mk.id) : undefined}
      onScrollOffsetChange={onScrollOffsetChange ? (scrollTop) => onScrollOffsetChange(scrollTop, mk.id) : undefined}
    />
  )

  return (
    <div ref={markedHostRef} data-testid={tid.inboxTabScroll("marked")} className="pointer-events-none relative flex min-h-0 flex-col justify-end overflow-visible">
      {loading && marked.length === 0 && <InboxUnreadsSkeleton showComposer={false} />}
      {error && marked.length === 0 && (
        <AttentionLoadError onRetry={onRetry} retrying={retrying} />
      )}
      {!loading && !error && marked.length === 0 && (
        <InboxEmptyCard
          icon={Bookmark}
          label="No marked messages"
          description="Mark any message to keep it handy."
        />
      )}
      {marked.length > 0 && (
        <InboxUnreadCardDeck
          items={marked}
          getKey={getMarkedKey}
          activeIndex={activeIndex}
          onActiveIndexChange={handleActiveIndexChange}
          promotedKey={promotedKey}
          activeSlotRef={bindActiveMarkedSlot}
          itemLabel="marked message"
          renderCard={(mk, meta) => renderMarkedCard(mk, {
            isActive: meta.isActive,
            isPreviewOnly: meta.isPreviewOnly,
          })}
        />
      )}
    </div>
  )
}
