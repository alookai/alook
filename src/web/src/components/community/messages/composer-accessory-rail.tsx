"use client"

import { memo, useMemo } from "react"
import { useSelector } from "@tanstack/react-store"
import { ArrowDown, ArrowUp, LoaderCircle, ImageIcon, X } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { NumberTicker } from "@/components/ui/number-ticker"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { COMPOSER_ACCESSORY_ROW_HEIGHT_PX } from "@/lib/community/conversation-layout"
import type { ScrollIndicatorStore } from "@/hooks/community/use-conversation-scroll"
import { useTypingNamesForScope, useTypingUsersForScope } from "@/stores/community"
import { allocateComposerAccessoryRail } from "./composer-accessory-rail-layout"
import { TypingIndicator } from "./typing-indicator"

const EMPTY_TYPING_NAMES: string[] = []

type ComposerAccessoryRailProps = {
  typingNames?: string[]
  typingScope?: string
  runningBotNames?: readonly string[]
  onOpenRunningBots?: () => void
  resolveUserName?: (userId: string) => string
  scrollIndicatorStore?: ScrollIndicatorStore
  scrollCount: number | undefined
  scrollMode: "scroll" | "jump"
  onScroll: () => void
  scrollError?: boolean
  newEligible?: boolean
  newVisible?: boolean
  newPending?: boolean
  onNew?: () => void
}

export function formatRunningBotsLabel(names: readonly string[]): string {
  if (names.length === 0) return ""
  if (names.length === 1) return `${names[0]} is working…`
  if (names.length === 2) return `${names[0]} & ${names[1]} are working…`
  return `${names[0]} + ${names.length - 1} bots working…`
}

function ScopedComposerAccessoryRail(props: ComposerAccessoryRailProps & { typingScope: string }) {
  const { typingScope, resolveUserName, ...rest } = props
  const subscribedIds = useTypingUsersForScope(typingScope)
  const subscribedNames = useTypingNamesForScope(typingScope)
  const resolvedTypingNames = useMemo(() => {
    if (subscribedIds.length === 0) return EMPTY_TYPING_NAMES
    return subscribedIds.map((id) => subscribedNames[id] ?? resolveUserName?.(id) ?? id)
  }, [resolveUserName, subscribedIds, subscribedNames])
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
  const { scrollIndicatorStore, newEligible = false, scrollMode, scrollCount, newPending = false, ...rest } = props
  const belowCount = useSelector(scrollIndicatorStore, (state) => (scrollMode === "scroll" ? state.belowCount : 0))
  const dividerAbove = useSelector(scrollIndicatorStore, (state) => (newEligible ? state.newDividerVisibility === "above" : false))
  const resolvedScrollCount = scrollMode === "jump" ? scrollCount : belowCount
  const resolvedNewVisible = newPending || (newEligible && dividerAbove)
  return (
    <ComposerAccessoryRailInner
      {...rest}
      scrollMode={scrollMode}
      scrollCount={resolvedScrollCount}
      newVisible={resolvedNewVisible}
      newPending={newPending}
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
  runningBotNames,
  onOpenRunningBots,
  scrollCount,
  scrollMode,
  onScroll,
  scrollError = false,
  newVisible = false,
  newPending = false,
  onNew,
}: ComposerAccessoryRailProps & { resolvedTypingNames: string[] }) {
  const hasTyping = resolvedTypingNames.length > 0
  const hasRunningBots = !hasTyping && (runningBotNames?.length ?? 0) > 0
  const hasLeft = hasTyping || hasRunningBots
  const hasScroll = scrollError || scrollMode === "jump" || (scrollCount ?? 0) > 0
  const hasNew = newVisible && !!onNew
  const layout = allocateComposerAccessoryRail({
    left: hasLeft,
    center: hasScroll,
    right: hasNew,
  })

  if (layout === "empty") return null

  const runningBotsLabel = hasRunningBots && runningBotNames ? formatRunningBotsLabel(runningBotNames) : ""

  return (
    <div
      data-testid={tid.composerAccessoryRail}
      data-layout={layout}
      className="pointer-events-none w-full"
      style={{ height: COMPOSER_ACCESSORY_ROW_HEIGHT_PX }}
    >
      <div
        className={cn(
          "grid h-full w-full items-center gap-1 sm:gap-2",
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
        {hasRunningBots && (
          <div className="alook-fade-in col-start-1 flex h-full min-w-0 max-w-full items-center">
            {onOpenRunningBots ? (
              <button
                type="button"
                data-slot="composer-running-bots-strip"
                onClick={onOpenRunningBots}
                className="pointer-events-auto inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/60 bg-card/90 px-2.5 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-(--status-online)" />
                <span className="min-w-0 truncate">{runningBotsLabel}</span>
              </button>
            ) : (
              <span
                data-slot="composer-running-bots-strip"
                className="inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-full border border-border/60 bg-card/90 px-2.5 text-xs text-muted-foreground"
              >
                <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-(--status-online)" />
                <span className="min-w-0 truncate">{runningBotsLabel}</span>
              </span>
            )}
          </div>
        )}
        {hasScroll && (
          <div className="alook-fade-in col-start-2 h-full min-w-0 max-w-full justify-self-center">
            <ScrollControl count={scrollCount} mode={scrollMode} onClick={onScroll} error={scrollError} />
          </div>
        )}
        {hasNew && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={tid.scrollToNew}
            aria-label="Jump to New"
            aria-busy={newPending}
            disabled={newPending}
            onClick={onNew}
            className={cn(
              "alook-fade-in pointer-events-auto h-full min-w-11 max-w-full gap-1.5 justify-self-end rounded-full border-destructive px-2 text-xs font-medium text-destructive hover:text-destructive",
              layout === "centered" ? "col-start-3" : "col-start-2",
            )}
          >
            {newPending ? <LoaderCircle aria-hidden="true" className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none" />
              : <ArrowUp aria-hidden="true" className="size-3.5 shrink-0" />}
            <span>New</span>
          </Button>
        )}
      </div>
    </div>
  )
}

export function MessageSelectionFooter({
  selectedCount,
  onCancel,
  onShare,
}: {
  selectedCount: number
  onCancel: () => void
  onShare: () => void
}) {
  return (
    <div
      data-selection="active"
      className="pointer-events-auto absolute inset-0 flex items-center justify-center bg-(--app-bg) px-2 sm:px-4"
    >
      <SelectionToolbar selectedCount={selectedCount} onCancel={onCancel} onShare={onShare} />
    </div>
  )
}

function SelectionToolbar({
  selectedCount,
  onCancel,
  onShare,
}: {
  selectedCount: number
  onCancel: () => void
  onShare: () => void
}) {
  return (
    <div
      data-testid={tid.messageSelectionToolbar}
      className="alook-float-up-enter pointer-events-auto flex h-10 w-fit min-w-0 max-w-full items-center gap-1 rounded-full border border-border/60 bg-card p-1 shadow-(--e2) sm:h-auto"
    >
      <span className="min-w-0 flex-1 truncate px-1 text-xs text-muted-foreground sm:px-2 sm:text-sm">
        {selectedCount} selected
      </span>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="sm"
              variant="ghost"
              onClick={onCancel}
              aria-label="Cancel message selection"
              className="relative h-8 w-11 shrink-0 rounded-lg px-0 text-foreground after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-[''] sm:h-7 sm:w-auto sm:px-2 sm:after:hidden"
            />
          }
        >
          <X className="text-foreground" /> <span className="hidden text-foreground sm:inline">Cancel</span>
        </TooltipTrigger>
        <TooltipContent>Cancel selection</TooltipContent>
      </Tooltip>
      <Button
        size="sm"
        disabled={selectedCount === 0}
        onClick={onShare}
        aria-label={`Share ${selectedCount} selected messages as image`}
        className="relative h-8 shrink-0 rounded-lg px-2 after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-[''] sm:h-7 sm:after:hidden"
      >
        <ImageIcon />
        <span className="sm:hidden">Share</span>
        <span className="hidden sm:inline">Share image</span>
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
    ? knownCount ? `Jump to present, ${count} unread below` : "Jump to present"
    : `Scroll to bottom, ${count} more below`
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      data-testid={tid.scrollToPresent}
      onClick={onClick}
      aria-label={error ? "Could not load recent messages. Retry" : aria}
      className={cn("pointer-events-auto h-full min-w-11 gap-1.5 justify-self-center rounded-full text-xs font-medium",
        mode === "jump" && !error ? "px-2" : "pl-2 pr-3")}
    >
      <ArrowDown aria-hidden="true" className="size-3.5 text-muted-foreground" />
      {error ? <span>Could not load. Retry</span>
        : mode === "scroll" && knownCount ? <NumberTicker value={count} /> : null}
    </Button>
  )
}
