"use client"

import { common_label_message } from "#paraglide/messages/common_label_message"
import { community_social_profile_member_unavailable } from "#paraglide/messages/community_social_profile_member_unavailable"
import { community_messages_reacted_by } from "#paraglide/messages/community_messages_reacted_by"
import { community_messages_reaction_aria_hover } from "#paraglide/messages/community_messages_reaction_aria_hover"
import { community_messages_reaction_aria_touch } from "#paraglide/messages/community_messages_reaction_aria_touch"
import { community_messages_reaction_count_one } from "#paraglide/messages/community_messages_reaction_count_one"
import { community_messages_reaction_count_other } from "#paraglide/messages/community_messages_reaction_count_other"
import {
  community_messages_reaction_state_not_reacted,
} from "#paraglide/messages/community_messages_reaction_state_not_reacted"
import {
  community_messages_reaction_state_reacted,
} from "#paraglide/messages/community_messages_reaction_state_reacted"
import { community_messages_reaction_types_aria } from "#paraglide/messages/community_messages_reaction_types_aria"
import { community_messages_reactions_empty } from "#paraglide/messages/community_messages_reactions_empty"
import { community_messages_reactions_group_aria } from "#paraglide/messages/community_messages_reactions_group_aria"
import {
  community_messages_reactions_loading_aria,
} from "#paraglide/messages/community_messages_reactions_loading_aria"
import { Smile } from "@/components/icons/lucide"
import { EmptyState } from "../empty-state"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useVirtualizer } from "@tanstack/react-virtual"
import { memo, useEffect, useMemo, useRef } from "react"
import type React from "react"
import { NumberTicker } from "@/components/ui/number-ticker"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { avatarInitial } from "@/lib/community/media/avatar"
import { displayName } from "@/lib/community/social/display-name"
import { formatMessageTime } from "@/lib/community/format-time"
import { selectEmbeddedPreviewIds } from "@/lib/community/media/embedded-preview-attachments"
import type { Attachment, Reaction } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import {
  type ReactionDetailsProfile,
  useReactionDetails,
} from "@/hooks/community/use-reaction-details"
import { COMMUNITY_VIRTUALIZER_REACT_OPTIONS, measureCommunityVirtualizerElement, observeCommunityVirtualizerRect } from "@/hooks/community/virtualizer-react-options"
import {
  useHorizontalOverflowRail,
} from "@/components/layout/horizontal-overflow-rail"
import { Avatar } from "../community-avatar"
import { MemberIdentityRow } from "../members/member-identity-row"
import type { OpenProfile } from "../social/profile-types"
import {
  LazyAttachmentCard as AttachmentCard,
  LazyMessageImageAttachment as MessageImageAttachment,
} from "./message-rich-blocks-lazy"
import { MessageBody } from "./markdown/message-body"
import { MessageBlockActionsContext } from "./markdown/message-block-action-bar"
import type { MessagePerspective } from "./message-presentation-types"

const HOLD_MS = 450
const MOVE_TOLERANCE_PX = 10
const MAX_REACTION_TOOLTIP_NAMES = 10
const REACTION_ROW_ESTIMATE_PX = 44

function formatReactionTooltipNames(
  reaction: Pick<Reaction, "count" | "userIds">,
  resolveUserName?: (userId: string) => string,
): string | undefined {
  const userIds = reaction.userIds ?? []
  const total = Math.max(reaction.count, userIds.length)
  if (total === 0) return undefined
  const sampleIds = userIds.slice(0, MAX_REACTION_TOOLTIP_NAMES)
  const names = sampleIds.map((id) => resolveUserName?.(id) ?? displayName(null))
  const remaining = total - names.length
  if (names.length === 0) {
    return `${total} ${total === 1 ? "person" : "people"}`
  }
  if (remaining > 0) {
    return `${names.join(", ")} and ${remaining} ${remaining === 1 ? "other" : "others"}`
  }
  return names.join(", ")
}

export function reconcileReactionSelection(
  previousEmojis: readonly string[],
  nextEmojis: readonly string[],
  selectedEmoji: string | null,
): string | null {
  if (nextEmojis.length === 0) return null
  if (selectedEmoji && nextEmojis.includes(selectedEmoji)) return selectedEmoji
  const previousIndex = selectedEmoji ? previousEmojis.indexOf(selectedEmoji) : 0
  const neighborIndex = previousIndex < 0 ? 0 : Math.min(previousIndex, nextEmojis.length - 1)
  return nextEmojis[neighborIndex] ?? null
}

const ReactionMemberRow = memo(function ReactionMemberRow({
  userId,
  authorizedProfile,
  style,
}: {
  userId: string
  authorizedProfile: ReactionDetailsProfile | null | undefined
  style?: React.CSSProperties
}) {
  const name = authorizedProfile ? authorizedProfile.name : community_social_profile_member_unavailable()
  return (
    <li
      data-testid={tid.reactionMember(userId)}
      style={style}
      className="flex min-h-11 items-center gap-3 py-1.5"
    >
      <MemberIdentityRow
        name={name}
        discriminator={authorizedProfile ? authorizedProfile.discriminator : undefined}
        avatarLabel={name}
        avatarSeed={authorizedProfile ? userId : undefined}
        avatarSrc={authorizedProfile ? authorizedProfile.avatar : undefined}
        ringColor="var(--popover)"
      />
    </li>
  )
})

function ReactionChip({
  messageId,
  reaction,
  hoverCapable,
  tooltipActive,
  tooltipNames,
  onToggle,
  onOpen,
}: {
  messageId: string
  reaction: Reaction
  hoverCapable: boolean
  tooltipActive: boolean
  tooltipNames?: string
  onToggle?: (emoji: string) => void
  onOpen: (emoji: string, button: HTMLButtonElement) => void
}) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const blurCleanupRef = useRef<(() => void) | null>(null)
  const startRef = useRef<{ x: number; y: number } | null>(null)
  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const suppressClickRef = useRef(false)
  const coarsePointer = (pointerType: string) =>
    !hoverCapable && (pointerType === "touch" || pointerType === "pen")

  const clearHold = () => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
    blurCleanupRef.current?.()
    blurCleanupRef.current = null
  }
  useEffect(() => clearHold, [])

  const countLabel = reaction.count === 1
    ? community_messages_reaction_count_one({ count: reaction.count })
    : community_messages_reaction_count_other({ count: reaction.count })
  const stateLabel = reaction.me
    ? community_messages_reaction_state_reacted()
    : community_messages_reaction_state_not_reacted()
  const chipAriaLabel = hoverCapable
    ? community_messages_reaction_aria_hover({ emoji: reaction.emoji, countLabel, stateLabel })
    : community_messages_reaction_aria_touch({ emoji: reaction.emoji, countLabel, stateLabel })

  const chip = (
    <button
      ref={buttonRef}
      type="button"
      data-testid={tid.reactionChip(messageId, reaction.emoji)}
      data-message-reaction={reaction.emoji}
      aria-label={chipAriaLabel}
      aria-pressed={reaction.me}
      aria-haspopup={hoverCapable ? undefined : "dialog"}
      className={[
        "flex h-6 touch-pan-y select-none items-center gap-1 rounded-md px-2 text-sm transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none [-webkit-touch-callout:none]",
        reaction.me ? "border border-primary/50 bg-accent" : "bg-secondary",
      ].join(" ")}
      onPointerDown={(event) => {
        if (!coarsePointer(event.pointerType)) return
        event.stopPropagation()
        clearHold()
        suppressClickRef.current = false
        startRef.current = { x: event.clientX, y: event.clientY }
        if (typeof window !== "undefined" && typeof document !== "undefined") {
          const cancelFromInterruption = () => {
            clearHold()
            startRef.current = null
            suppressClickRef.current = true
          }
          const onVisibilityChange = () => {
            if (document.visibilityState === "hidden") cancelFromInterruption()
          }
          window.addEventListener("blur", cancelFromInterruption)
          document.addEventListener("visibilitychange", onVisibilityChange)
          blurCleanupRef.current = () => {
            window.removeEventListener("blur", cancelFromInterruption)
            document.removeEventListener("visibilitychange", onVisibilityChange)
          }
        }
        timerRef.current = setTimeout(() => {
          clearHold()
          suppressClickRef.current = true
          const button = buttonRef.current
          if (button) onOpen(reaction.emoji, button)
        }, HOLD_MS)
      }}
      onPointerMove={(event) => {
        const start = startRef.current
        if (!start || !coarsePointer(event.pointerType)) return
        event.stopPropagation()
        if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > MOVE_TOLERANCE_PX) {
          clearHold()
          startRef.current = null
          suppressClickRef.current = true
        }
      }}
      onPointerUp={() => {
        clearHold()
        startRef.current = null
      }}
      onPointerLeave={(event) => {
        if (!coarsePointer(event.pointerType) || !startRef.current) return
        clearHold()
        startRef.current = null
        suppressClickRef.current = true
      }}
      onPointerCancel={() => {
        clearHold()
        startRef.current = null
        suppressClickRef.current = true
      }}
      onLostPointerCapture={() => {
        if (!startRef.current) return
        clearHold()
        startRef.current = null
        suppressClickRef.current = true
      }}
      onContextMenu={(event) => {
        if (!hoverCapable) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}
      onKeyDown={(event) => {
        if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
          event.preventDefault()
          onOpen(reaction.emoji, event.currentTarget)
        }
      }}
      onClick={(event) => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false
          event.preventDefault()
          event.stopPropagation()
          return
        }
        onToggle?.(reaction.emoji)
      }}
    >
      <span aria-hidden="true">{reaction.emoji}</span>
      <NumberTicker value={reaction.count} className="text-xs text-muted-foreground" />
    </button>
  )

  if (!hoverCapable || !tooltipActive || !tooltipNames) return chip
  return (
    <Tooltip>
      <TooltipTrigger render={chip} />
      <TooltipContent>{community_messages_reacted_by({ names: tooltipNames })}</TooltipContent>
    </Tooltip>
  )
}

export function ReactionDetailsDialog({
  open,
  messageId,
  authorId,
  authorName,
  authorAvatar,
  createdAt,
  messagePreview,
  attachments,
  onOpenProfile,
  perspective = "neutral",
  reactions,
  selectedEmoji,
  onSelectedEmojiChange,
}: {
  open: boolean
  messageId: string
  authorId?: string
  authorName: string
  authorAvatar?: string
  createdAt?: string
  messagePreview: string
  attachments?: readonly Attachment[]
  onOpenProfile?: OpenProfile
  perspective?: MessagePerspective
  reactions: readonly Reaction[]
  selectedEmoji: string | null
  onSelectedEmojiChange: (emoji: string) => void
}) {
  const userIds = useMemo(
    () => reactions.flatMap((reaction) => reaction.userIds ?? []),
    [reactions],
  )
  const details = useReactionDetails({ messageId, open, userIds })
  const selectedReaction = reactions.find((reaction) => reaction.emoji === selectedEmoji)
  const reactorIds = useMemo(() => selectedReaction?.userIds ?? [], [selectedReaction?.userIds])
  const actors = useMemo(
    () => new Map(details.data?.actors.map((actor) => [actor.userId, actor])),
    [details.data?.actors],
  )
  const hasVisibleContent = messagePreview.trim().length > 0
  const visibleContent = hasVisibleContent ? messagePreview : ""
  const embeddedPreviewIds = useMemo(
    () => selectEmbeddedPreviewIds(visibleContent, attachments),
    [visibleContent, attachments],
  )
  const visibleAttachments = useMemo(
    () => (attachments ?? []).filter((attachment) => !(attachment.id && embeddedPreviewIds.has(attachment.id))),
    [attachments, embeddedPreviewIds],
  )
  const listViewportRef = useRef<HTMLDivElement>(null)
  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const reactorVirtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    measureElement: measureCommunityVirtualizerElement,
    observeElementRect: observeCommunityVirtualizerRect,
    count: reactorIds.length,
    getScrollElement: () => listViewportRef.current,
    estimateSize: () => REACTION_ROW_ESTIMATE_PX,
    overscan: 6,
    initialRect: { width: 320, height: 320 },
  })
  const reactionRailKey = reactions.map((reaction) => `${reaction.emoji}\0${reaction.count}`).join("\0")
  const {
    onKeyDown: onReactionRailKeyDown,
    scrollerRef: reactionScrollerRef,
    selectedRef: selectedReactionRef,
  } = useHorizontalOverflowRail<HTMLDivElement, HTMLButtonElement>({
    contentKey: reactionRailKey,
    selectedKey: selectedEmoji,
    preserveChildKeyboard: true,
  })

  return (
    <DialogContent
      data-testid={tid.reactionDialog(messageId)}
      finalFocus={false}
      className="flex max-h-[calc(100%-2rem)] flex-col gap-3 overflow-hidden transition-none sm:max-w-sm **:data-[slot=dialog-close]:transition-none"
    >
      <DialogHeader className="min-w-0 shrink-0 gap-0 text-left">
        <div
          data-reaction-message-preview=""
          className="flex min-w-0 items-start gap-3"
        >
          <div className="shrink-0 pt-0.5">
            <Avatar
              label={authorAvatar ?? avatarInitial(authorName)}
              seed={authorId}
              size={32}
              ringColor="var(--popover)"
            />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex min-w-0 items-baseline gap-2 pr-10">
              <DialogTitle className="truncate text-sm leading-5 font-semibold">
                {authorName}
              </DialogTitle>
              {createdAt ? (
                <time
                  dateTime={createdAt}
                  className="shrink-0 whitespace-nowrap text-xs text-muted-foreground"
                  suppressHydrationWarning
                >
                  {formatMessageTime(createdAt)}
                </time>
              ) : null}
            </div>
            <DialogDescription render={<div />} className="min-w-0 text-foreground">
              <ScrollArea
                className="flex max-h-40 flex-col"
                viewportClassName="max-h-40 overscroll-contain"
                contentClassName="flex flex-col gap-2"
              >
                {hasVisibleContent ? (
                  <MessageBlockActionsContext value={false}>
                    <MessageBody
                      messageId={messageId}
                      authorId={authorId}
                      text={visibleContent}
                      attachments={attachments}
                      onOpenProfile={onOpenProfile}
                      perspective={perspective}
                    />
                  </MessageBlockActionsContext>
                ) : visibleAttachments.length === 0 ? (
                  <p className="text-sm italic text-muted-foreground">{common_label_message()}</p>
                ) : null}
                {visibleAttachments.length > 0 ? (
                  <div className="flex flex-col gap-2">
                    {visibleAttachments.map((attachment, index) => (
                      attachment.kind === "image" ? (
                        <MessageImageAttachment
                          key={`${messageId}:${index}`}
                          testId={`${tid.reactionDialog(messageId)}-image-${index}`}
                          attachment={attachment}
                          contextMenuDisabled
                        />
                      ) : (
                        <AttachmentCard
                          key={`${messageId}:${index}`}
                          attachment={attachment}
                          contextMenuDisabled
                        />
                      )
                    ))}
                  </div>
                ) : null}
              </ScrollArea>
            </DialogDescription>
          </div>
        </div>
      </DialogHeader>

      {reactions.length > 0 && selectedEmoji && (
        <Tabs className="shrink-0" value={selectedEmoji} onValueChange={onSelectedEmojiChange}>
          <div
            ref={reactionScrollerRef}
            data-testid={tid.reactionScroller(messageId)}
            className="max-w-full overflow-x-auto overscroll-x-contain snap-x snap-proximity scrollbar-none py-2 -my-2"
          >
            <TabsList
              aria-label={community_messages_reaction_types_aria()}
              onKeyDown={onReactionRailKeyDown}
              className="w-max max-w-none flex-nowrap"
            >
              {reactions.map((reaction) => (
                <TabsTrigger
                  key={reaction.emoji}
                  ref={selectedEmoji === reaction.emoji ? selectedReactionRef : undefined}
                  value={reaction.emoji}
                  id={tid.reactionTab(reaction.emoji)}
                  data-testid={tid.reactionTab(reaction.emoji)}
                  aria-label={`${reaction.emoji}, ${reaction.count}`}
                  aria-controls={`${tid.reactionDialog(messageId)}-panel`}
                  className="gap-1.5"
                >
                  <span aria-hidden="true" className="text-sm leading-none">{reaction.emoji}</span>
                  <span className="text-xs font-semibold tabular-nums leading-none">{reaction.count}</span>
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
        </Tabs>
      )}

      <ScrollArea
        viewportRef={listViewportRef}
        className="flex min-h-20 max-h-80 flex-auto flex-col rounded-none"
        viewportClassName="min-h-0 flex-1"
        contentClassName="min-h-full"
        viewportProps={{
          id: `${tid.reactionDialog(messageId)}-panel`,
          role: "tabpanel",
          "aria-labelledby": selectedEmoji ? tid.reactionTab(selectedEmoji) : undefined,
          "aria-live": "polite",
        }}
      >
        {details.isLoading ? (
          <div className="space-y-2 py-1" aria-label={community_messages_reactions_loading_aria()} role="status">
            {[0, 1, 2].map((index) => <Skeleton key={index} className="h-11 w-full rounded-lg" />)}
          </div>
        ) : reactorIds.length > 0 ? (
          <ul
            ref={reactorVirtualizer.containerRef}
            className="relative w-full shrink-0"
            style={{ height: reactorVirtualizer.getTotalSize() }}
          >
            {reactorVirtualizer.getVirtualItems().map((virtualRow) => {
              const userId = reactorIds[virtualRow.index]!
              return (
                <ReactionMemberRow
                  key={userId}
                  userId={userId}
                  authorizedProfile={actors.get(userId)?.profile}
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                />
              )
            })}
          </ul>
        ) : (
          <div data-testid={tid.reactionEmpty(messageId)} className="flex min-h-full flex-col">
            <EmptyState icon={Smile} label={community_messages_reactions_empty()} />
          </div>
        )}
      </ScrollArea>
    </DialogContent>
  )
}

export function resolveReactionFinalFocus(
  initiatingChip: HTMLButtonElement | null,
  reactionGroup: HTMLDivElement | null,
): HTMLElement | null {
  return initiatingChip?.isConnected ? initiatingChip : reactionGroup
}

export function restoreReactionFocus(
  initiatingChip: HTMLButtonElement | null,
  reactionGroup: HTMLDivElement | null,
): HTMLElement | null {
  const target = resolveReactionFinalFocus(initiatingChip, reactionGroup)
  target?.focus({ preventScroll: true })
  return target
}

export function MessageReactions({
  messageId,
  authorId,
  authorName,
  authorAvatar,
  createdAt,
  messagePreview,
  attachments,
  onOpenProfile,
  perspective,
  reactions,
  hoverCapable,
  tooltipActive,
  onToggleReaction,
  resolveUserName,
  trailingControl,
}: {
  messageId: string
  authorId?: string
  authorName: string
  authorAvatar?: string
  createdAt?: string
  messagePreview: string
  attachments?: readonly Attachment[]
  onOpenProfile?: OpenProfile
  perspective?: MessagePerspective
  reactions: readonly Reaction[]
  hoverCapable: boolean
  tooltipActive: boolean
  onToggleReaction?: (emoji: string) => void
  resolveUserName?: (userId: string) => string
  trailingControl?: React.ReactNode
}) {
  const emojis = useMemo(() => reactions.map((reaction) => reaction.emoji), [reactions])
  const previousEmojisRef = useRef(emojis)
  const initiatingChipRef = useRef<HTMLButtonElement | null>(null)
  const reactionGroupRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useAtom(useCreateAtom(false))
  const [dialogMounted, setDialogMounted] = useAtom(useCreateAtom(false))
  const [selectedEmoji, setSelectedEmoji] = useAtom(useCreateAtom<string | null>(null))

  useEffect(() => {
    const previous = previousEmojisRef.current
    setSelectedEmoji((selected) => reconcileReactionSelection(previous, emojis, selected))
    previousEmojisRef.current = emojis
  }, [emojis, setSelectedEmoji])

  return (
    <>
      <div
        ref={reactionGroupRef}
        data-testid={tid.reactionGroup(messageId)}
        data-message-reaction-strip=""
        className="flex flex-wrap gap-1 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        tabIndex={-1}
        aria-label={community_messages_reactions_group_aria()}
      >
        {reactions.map((reaction) => {
          const tooltipNames = hoverCapable && tooltipActive
            ? formatReactionTooltipNames(reaction, resolveUserName)
            : undefined
          return (
            <ReactionChip
              key={reaction.emoji}
              messageId={messageId}
              reaction={reaction}
              hoverCapable={hoverCapable}
              tooltipActive={tooltipActive}
              tooltipNames={tooltipNames}
              onToggle={onToggleReaction}
              onOpen={(emoji, button) => {
                initiatingChipRef.current = button
                setSelectedEmoji(emoji)
                setDialogMounted(true)
                setOpen(true)
              }}
            />
          )
        })}
        {trailingControl}
      </div>

      <Dialog
        open={open}
        onOpenChange={setOpen}
        onOpenChangeComplete={(nextOpen) => {
          if (!nextOpen) {
            setDialogMounted(false)
            restoreReactionFocus(initiatingChipRef.current, reactionGroupRef.current)
          }
        }}
      >
        {(open || dialogMounted) && (
          <ReactionDetailsDialog
            open={open}
            messageId={messageId}
            authorId={authorId}
            authorName={authorName}
            authorAvatar={authorAvatar}
            createdAt={createdAt}
            messagePreview={messagePreview}
            attachments={attachments}
            onOpenProfile={onOpenProfile}
            perspective={perspective}
            reactions={reactions}
            selectedEmoji={selectedEmoji}
            onSelectedEmojiChange={setSelectedEmoji}
          />
        )}
      </Dialog>
    </>
  )
}
