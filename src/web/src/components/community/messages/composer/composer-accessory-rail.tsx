"use client"

import * as m from "#paraglide/messages"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { community_messages_action_forward } from "#paraglide/messages/community_messages_action_forward"
import { community_messages_cancel_selection } from "#paraglide/messages/community_messages_cancel_selection"
import { community_messages_jump_my_last } from "#paraglide/messages/community_messages_jump_my_last"
import { community_messages_jump_my_last_tooltip } from "#paraglide/messages/community_messages_jump_my_last_tooltip"
import { community_messages_scroll_load_error } from "#paraglide/messages/community_messages_scroll_load_error"
import {
  community_messages_scroll_load_error_aria,
} from "#paraglide/messages/community_messages_scroll_load_error_aria"
import { community_messages_selection_cancel_aria } from "#paraglide/messages/community_messages_selection_cancel_aria"
import { community_messages_selection_copy_aria } from "#paraglide/messages/community_messages_selection_copy_aria"
import {
  community_messages_selection_forward_aria,
} from "#paraglide/messages/community_messages_selection_forward_aria"
import {
  community_messages_selection_forward_limit_aria,
} from "#paraglide/messages/community_messages_selection_forward_limit_aria"
import { community_messages_selection_share_aria } from "#paraglide/messages/community_messages_selection_share_aria"
import { community_messages_share_image } from "#paraglide/messages/community_messages_share_image"
import { community_messages_share_image_short } from "#paraglide/messages/community_messages_share_image_short"
import { memo, useMemo, type ReactNode } from "react"
import { useSelector } from "@tanstack/react-store"
import { Forward } from "lucide-react"
import { MAX_FORWARDED_MESSAGES } from "@alook/shared"
import { ArrowDown, ArrowUp, Copy, ImageIcon, X } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { NumberTicker } from "@/components/ui/number-ticker"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { COMPOSER_ACCESSORY_ROW_HEIGHT_PX } from "@/lib/community/navigation/conversation-layout"
import type { ScrollIndicatorStore } from "@/hooks/community/use-conversation-scroll"
import { useTypingNamesForScope, useTypingUsersForScope } from "@/stores/community"
import { useFollowedWorkingBotsInChannel } from "@/hooks/community/use-channel-following-bots"
import { allocateComposerAccessoryRail } from "./composer-accessory-rail-layout"
import { TypingIndicator } from "../typing-indicator"

const EMPTY_TYPING_NAMES: string[] = []

type ComposerAccessoryRailProps = {
  typingNames?: string[]
  typingScope?: string
  resolveUserName?: (userId: string) => string
  scrollIndicatorStore?: ScrollIndicatorStore
  scrollCount: number | undefined
  scrollMode: "scroll" | "jump"
  onScroll: () => void
  scrollError?: boolean
  myLastMessageDirection?: "above" | "below" | null
  onJumpToMyLastMessage?: () => void
  trailingAccessory?: ReactNode
}

function ScopedComposerAccessoryRail(props: ComposerAccessoryRailProps & { typingScope: string }) {
  const { typingScope, resolveUserName, ...rest } = props
  const subscribedIds = useTypingUsersForScope(typingScope)
  const subscribedNames = useTypingNamesForScope(typingScope)
  const channelId = typingScope.startsWith("ch:") || typingScope.startsWith("dm:") ? typingScope.slice(3) || null : null
  const followedWorkingBots = useFollowedWorkingBotsInChannel(channelId)
  const resolvedTypingNames = useMemo(() => {
    if (subscribedIds.length === 0 && followedWorkingBots.length === 0) return EMPTY_TYPING_NAMES
    const seen = new Set(subscribedIds)
    const names = subscribedIds.map((id) => subscribedNames[id] ?? resolveUserName?.(id) ?? id)
    for (const bot of followedWorkingBots) {
      if (!seen.has(bot.id)) names.push(bot.name || resolveUserName?.(bot.id) || bot.id)
    }
    return names.length > 0 ? names : EMPTY_TYPING_NAMES
  }, [followedWorkingBots, resolveUserName, subscribedIds, subscribedNames])
  return <ComposerAccessoryRailView {...rest} resolvedTypingNames={resolvedTypingNames} />
}

function ComposerAccessoryRailInner(props: ComposerAccessoryRailProps) {
  if (props.typingScope) {
    return <ScopedComposerAccessoryRail {...props} typingScope={props.typingScope} />
  }
  return <ComposerAccessoryRailView {...props} resolvedTypingNames={props.typingNames ?? EMPTY_TYPING_NAMES} />
}

function ScrollSubscribedComposerAccessoryRail(
  props: ComposerAccessoryRailProps & { scrollIndicatorStore: ScrollIndicatorStore },
) {
  const { scrollIndicatorStore, scrollMode, scrollCount, onJumpToMyLastMessage, ...rest } = props
  const belowCount = useSelector(scrollIndicatorStore, (state) => (scrollMode === "scroll" ? state.belowCount : 0))
  const myLastMessageDirection = useSelector(scrollIndicatorStore, (state) => {
    if (!onJumpToMyLastMessage) return null
    if (state.trackedMessageVisibility === "above" || state.trackedMessageVisibility === "below") {
      return state.trackedMessageVisibility
    }
    return null
  })
  const resolvedScrollCount = scrollMode === "jump" ? scrollCount : belowCount
  return (
    <ComposerAccessoryRailInner
      {...rest}
      scrollMode={scrollMode}
      scrollCount={resolvedScrollCount}
      myLastMessageDirection={myLastMessageDirection}
      onJumpToMyLastMessage={onJumpToMyLastMessage}
    />
  )
}

export const ComposerAccessoryRail = memo(function ComposerAccessoryRail(props: ComposerAccessoryRailProps) {
  if (props.scrollIndicatorStore) {
    return <ScrollSubscribedComposerAccessoryRail {...props} scrollIndicatorStore={props.scrollIndicatorStore} />
  }
  return <ComposerAccessoryRailInner {...props} />
})

function ComposerAccessoryRailView({
  resolvedTypingNames,
  scrollCount,
  scrollMode,
  onScroll,
  scrollError = false,
  myLastMessageDirection = null,
  onJumpToMyLastMessage,
  trailingAccessory,
}: ComposerAccessoryRailProps & { resolvedTypingNames: string[] }) {
  const hasTyping = resolvedTypingNames.length > 0
  const hasScroll = scrollError || scrollMode === "jump" || (scrollCount ?? 0) > 0
  const hasMyLastMessage = Boolean(myLastMessageDirection && onJumpToMyLastMessage)
  const hasTrailing = Boolean(trailingAccessory)
  const shouldStackTrailingWhenSqueezed = hasTrailing && (hasMyLastMessage || scrollError)
  const layout = allocateComposerAccessoryRail({
    left: hasTyping,
    center: hasScroll,
    right: hasMyLastMessage || hasTrailing,
  })

  if (layout === "empty") return null

  return (
    <div
      data-testid={tid.composerAccessoryRail}
      data-layout={layout}
      className="pointer-events-none w-full"
      style={{ height: COMPOSER_ACCESSORY_ROW_HEIGHT_PX }}
    >
      <div
        className={cn(
          "relative grid h-full w-full items-center gap-1 sm:gap-2",
          layout === "centered" && "grid-cols-[minmax(0,1fr)_minmax(0,max-content)_minmax(0,1fr)]",
          layout === "left-only" && "grid-cols-[minmax(0,1fr)]",
          layout === "edges" && "grid-cols-[minmax(0,1fr)_max-content]",
        )}
      >
        {hasTyping && (
          <div className="alook-fade-in col-start-1 h-full min-w-0 max-w-full">
            <TypingIndicator names={resolvedTypingNames} className="h-full w-fit max-w-full" />
          </div>
        )}
        {hasScroll && (
          <div className="alook-fade-in col-start-2 h-full min-w-0 max-w-full justify-self-center">
            <ScrollControl count={scrollCount} mode={scrollMode} onClick={onScroll} error={scrollError} />
          </div>
        )}
        {(hasMyLastMessage || hasTrailing) && (
          <div
            className={cn(
              "flex h-full min-w-0 max-w-full items-center gap-1.5 justify-self-end",
              layout === "centered" ? "col-start-3" : "col-start-2",
            )}
          >
            {hasTrailing && (
              <div
                data-slot="composer-accessory-trailing"
                data-stack-when-squeezed={shouldStackTrailingWhenSqueezed ? "true" : undefined}
                className="alook-fade-in pointer-events-auto flex h-full shrink-0 items-center"
              >
                {trailingAccessory}
              </div>
            )}
            {hasMyLastMessage && myLastMessageDirection && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      data-testid={tid.scrollToMyLastMessage}
                      data-direction={myLastMessageDirection}
                      aria-label={community_messages_jump_my_last_tooltip()}
                      onClick={onJumpToMyLastMessage}
                      className="alook-fade-in pointer-events-auto h-full min-w-11 max-w-full gap-1.5 rounded-full bg-popover px-2.5 text-xs font-medium text-foreground shadow-(--e2) hover:bg-muted"
                    />
                  }
                >
                  {myLastMessageDirection === "above"
                    ? <ArrowUp aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />
                    : <ArrowDown aria-hidden="true" className="size-3.5 shrink-0 opacity-75" />}
                  <span className="truncate">{community_messages_jump_my_last()}</span>
                </TooltipTrigger>
                <TooltipContent>{community_messages_jump_my_last_tooltip()}</TooltipContent>
              </Tooltip>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

export function MessageSelectionFooter({
  selectedCount,
  onCancel,
  onCopy,
  onForward,
  onShare,
}: {
  selectedCount: number
  onCancel: () => void
  onCopy?: () => void
  onForward?: () => void
  onShare: () => void
}) {
  return (
    <div
      data-selection="active"
      className="pointer-events-auto absolute inset-0 flex items-center justify-center bg-(--app-bg) px-2 sm:px-4"
    >
      <SelectionToolbar
        selectedCount={selectedCount}
        onCancel={onCancel}
        onCopy={onCopy}
        onForward={onForward}
        onShare={onShare}
      />
    </div>
  )
}

function SelectionToolbar({
  selectedCount,
  onCancel,
  onCopy,
  onForward,
  onShare,
}: {
  selectedCount: number
  onCancel: () => void
  onCopy?: () => void
  onForward?: () => void
  onShare: () => void
}) {
  const forwardDisabled = selectedCount === 0 || selectedCount > MAX_FORWARDED_MESSAGES
  return (
    <div
      data-testid={tid.messageSelectionToolbar}
      className="alook-float-up-enter pointer-events-auto flex min-h-11 w-fit min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/60 bg-card py-1.5 pl-3 pr-1.5 shadow-(--e2) dark:border-white/15 dark:bg-popover"
    >
      <span className="min-w-0 flex-1 truncate pr-1 text-xs text-muted-foreground sm:text-sm">
        {m.community_messages_composer_selected_count({ count: String(selectedCount) })}
      </span>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="sm"
              variant="ghost"
              onClick={onCancel}
              aria-label={community_messages_selection_cancel_aria()}
              className="h-8 w-11 shrink-0 rounded-full px-0 text-foreground sm:w-auto sm:px-2.5"
            />
          }
        >
          <X className="text-foreground" />{" "}
          <span className="hidden text-foreground sm:inline">
            {common_action_cancel()}
          </span>
        </TooltipTrigger>
        <TooltipContent>{community_messages_cancel_selection()}</TooltipContent>
      </Tooltip>
      {onCopy && (
        <Button
          size="sm"
          variant="secondary"
          disabled={selectedCount === 0}
          onClick={onCopy}
          aria-label={community_messages_selection_copy_aria({ count: selectedCount })}
          className="h-8 shrink-0 rounded-full px-3"
        >
          <Copy />
          <span className="hidden sm:inline">{common_action_copy()}</span>
        </Button>
      )}
      {onForward && (
        <Button
          size="sm"
          variant="secondary"
          data-testid={tid.messageSelectionForward}
          disabled={forwardDisabled}
          onClick={onForward}
          aria-label={
            selectedCount > MAX_FORWARDED_MESSAGES
              ? community_messages_selection_forward_limit_aria({ count: MAX_FORWARDED_MESSAGES })
              : community_messages_selection_forward_aria({ count: selectedCount })
          }
          className="h-8 shrink-0 rounded-full px-3"
        >
          <Forward className="size-4" />
          <span>{community_messages_action_forward()}</span>
        </Button>
      )}
      <Button
        size="sm"
        disabled={selectedCount === 0}
        onClick={onShare}
        aria-label={community_messages_selection_share_aria({ count: selectedCount })}
        className="h-8 shrink-0 rounded-full px-3"
      >
        <ImageIcon />
        <span className="sm:hidden">{community_messages_share_image_short()}</span>
        <span className="hidden sm:inline">{community_messages_share_image()}</span>
      </Button>
    </div>
  )
}

function ScrollControl({
  count,
  mode,
  onClick,
  error,
}: {
  count: number | undefined
  mode: "scroll" | "jump"
  onClick: () => void
  error: boolean
}) {
  const knownCount = count !== undefined && count > 0
  const aria = mode === "jump"
    ? knownCount
      ? m.community_messages_composer_jump_present_unread({ count: String(count) })
      : m.community_messages_composer_jump_present()
    : m.community_messages_composer_scroll_bottom_more({ count: String(count ?? 0) })
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid={tid.scrollToPresent}
      onClick={onClick}
      aria-label={error ? community_messages_scroll_load_error_aria() : aria}
      className={cn(
        "pointer-events-auto h-full min-w-11 gap-1.5 justify-self-center rounded-full bg-popover text-xs font-medium shadow-(--e2) hover:bg-muted",
        mode === "jump" && !error ? "px-2" : "pl-2 pr-3",
      )}
    >
      <ArrowDown aria-hidden="true" className="size-3.5 text-muted-foreground" />
      {error ? <span>{community_messages_scroll_load_error()}</span>
        : mode === "scroll" && knownCount ? <NumberTicker value={count} /> : null}
    </Button>
  )
}
