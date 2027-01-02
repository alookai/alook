import * as m from "#paraglide/messages"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_loading_channels } from "#paraglide/messages/common_loading_channels"
import {
  community_messages_composer_loading_members,
} from "#paraglide/messages/community_messages_composer_loading_members"
import {
  community_shell_quick_switcher_filter_channels,
} from "#paraglide/messages/community_shell_quick_switcher_filter_channels"
import { community_messages_composer_loading_more } from "#paraglide/messages/community_messages_composer_loading_more"
import {
  community_messages_composer_skills_heading,
} from "#paraglide/messages/community_messages_composer_skills_heading"
import {
  community_messages_mention_notify_everyone,
} from "#paraglide/messages/community_messages_mention_notify_everyone"
import {
  community_shell_daemon_update_status_offline,
} from "#paraglide/messages/community_shell_daemon_update_status_offline"
import { home_demo_members_title } from "#paraglide/messages/home_demo_members_title"
import { observeVisibilitySentinel } from "@/lib/observe-visibility-sentinel"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { Fragment, memo, useCallback, useEffect, useRef, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { usePortalContainer } from "@/lib/theme/theme-scope"
import { useVirtualizer } from "@tanstack/react-virtual"
import { Blocks, Users } from "@/components/icons/lucide"
import { anchoredPopoverStyle, useAnchoredPopover } from "@/hooks/use-anchored-popover"
import { useFinishAnalyticsTimerOnPaint } from "@/hooks/community/use-analytics-timer"
import type { SkillPickerCandidate } from "@/hooks/community/use-composer-skill-picker"
import {
  COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
  measureCommunityVirtualizerElement,
  observeCommunityVirtualizerRect,
} from "@/hooks/community/virtualizer-react-options"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { Avatar } from "../../community-avatar"
import { ChannelIcon } from "../../channels/channel-icon"
import { nextListScrollTop } from "@/lib/community/popup-scroll"
import { tid } from "@/lib/community/testids"
import {
  toChannelRefCommandProps,
  type ChannelRefCandidate,
  type ChannelRefCandidatePresentation,
  type ChannelRefPopupState,
} from "@/lib/community/messages/channel-ref-extension"
import type {
  MentionCandidatePresentation,
  MentionItem,
  MentionPopupState,
} from "@/lib/community/messages/mention-extension"
import type { MentionCandidateSource } from "./composer-types"

const POPUP_WIDTH = 256
const SKILL_PICKER_POPUP_WIDTH = 288
const POPUP_MAX_HEIGHT = 240
const SKILL_PICKER_MAX_HEIGHT = 320
const SUGGESTION_VIRTUALIZE_THRESHOLD = 250
const MENTION_ROW_ESTIMATE = 40
const MENTION_HEADER_EXTRA_HEIGHT = 28
const CHANNEL_REF_ROW_ESTIMATE = 36
const SKILL_ROW_ESTIMATE = 52

type SlashPickerRowItem =
  | { kind: "skill"; skill: SkillPickerCandidate }
  | { kind: "channel"; channel: ChannelRefCandidate }

function scrollSelectedRowIntoView(
  list: HTMLDivElement | null,
  selectedIndex: number,
  itemCount: number,
  virtualized: boolean,
  virtualizer: {
    measurementsCache: ReadonlyArray<{ start: number; size: number }>
    scrollToIndex: (index: number, options?: { align?: "auto" | "start" | "center" | "end" }) => void
  },
): void {
  if (!list || selectedIndex < 0 || selectedIndex >= itemCount) return
  if (!virtualized) {
    const row = list.querySelector<HTMLElement>('[aria-selected="true"]')
    if (!row) return
    list.scrollTop = nextListScrollTop(list.scrollTop, list.clientHeight, row.offsetTop, row.offsetHeight)
    return
  }
  const measurement = virtualizer.measurementsCache[selectedIndex]
  if (measurement) {
    const nextTop = nextListScrollTop(list.scrollTop, list.clientHeight, measurement.start, measurement.size)
    if (nextTop !== list.scrollTop) list.scrollTop = nextTop
    return
  }
  virtualizer.scrollToIndex(selectedIndex, { align: "auto" })
}

function SuggestionPopupShell<T>({
  visible,
  getRect,
  items,
  selectedIndex,
  estimateSize,
  testId,
  itemKey,
  renderRow,
  loadMoreSentinel,
  footer,
  popupWidth = POPUP_WIDTH,
  popupMaxHeight = POPUP_MAX_HEIGHT,
  widthClassName = "w-64",
}: {
  visible: boolean
  getRect: (() => DOMRect | null) | null
  items: readonly T[]
  selectedIndex: number
  estimateSize: (index: number) => number
  testId: string
  itemKey: (item: T) => string
  renderRow: (item: T, index: number, selected: boolean) => ReactNode
  loadMoreSentinel?: { show: boolean; enabled: boolean; onLoadMore?: () => void }
  footer?: ReactNode
  popupWidth?: number
  popupMaxHeight?: number
  widthClassName?: string
}) {
  const listRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const portalContainer = usePortalContainer()
  const geometry = useAnchoredPopover(getRect, visible)
  useFinishAnalyticsTimerOnPaint("autocomplete.open", visible && Boolean(geometry), testId)
  const virtualized = items.length > SUGGESTION_VIRTUALIZE_THRESHOLD
  const itemCountRef = useLatestRef(items.length)
  const virtualizedRef = useLatestRef(virtualized)
  // eslint-disable-next-line react-hooks/incompatible-library -- supported TanStack Virtual imperative adapter
  const virtualizer = useVirtualizer({
    ...COMMUNITY_VIRTUALIZER_REACT_OPTIONS,
    enabled: Boolean(virtualized && geometry && visible),
    count: virtualized && geometry && visible ? items.length : 0,
    getScrollElement: () => listRef.current,
    estimateSize,
    overscan: 6,
    initialRect: { width: popupWidth, height: popupMaxHeight },
    measureElement: measureCommunityVirtualizerElement,
    observeElementRect: observeCommunityVirtualizerRect,
  })
  const virtualizerRef = useLatestRef(virtualizer)
  useEffect(() => {
    scrollSelectedRowIntoView(
      listRef.current,
      selectedIndex,
      itemCountRef.current,
      virtualizedRef.current,
      virtualizerRef.current,
    )
  }, [selectedIndex, geometry, itemCountRef, virtualizedRef, virtualizerRef])
  const loadMoreEnabled = Boolean(loadMoreSentinel?.enabled)
  const onLoadMore = loadMoreSentinel?.onLoadMore
  useEffect(() => {
    const root = listRef.current
    const sentinel = sentinelRef.current
    if (!geometry || !visible || !root || !sentinel || !loadMoreEnabled || !onLoadMore) return
    return observeVisibilitySentinel(root, sentinel, onLoadMore)
  }, [geometry, visible, items.length, loadMoreEnabled, onLoadMore])
  if (!geometry || !visible) return null

  const virtualItems = virtualized ? virtualizer.getVirtualItems() : []
  return createPortal(
    <div
      data-slot="composer-suggestion-popup"
      data-testid={testId}
      className={[
        "alook-fade-in fixed z-100 overflow-hidden rounded-lg border border-border",
        "bg-popover text-popover-foreground shadow-(--e2)",
        widthClassName,
      ].join(" ")}
      style={anchoredPopoverStyle(geometry.rect, geometry.viewport, popupWidth, popupMaxHeight)}
    >
      <ScrollArea
        viewportRef={listRef}
        viewportClassName="relative overflow-x-hidden overflow-y-auto"
        contentClassName="p-1"
        viewportProps={{ style: { maxHeight: "var(--anchored-popover-max-height)" } }}
      >
        {items.length > 0 && (
          virtualized ? (
            <div ref={virtualizer.containerRef} className="relative w-full shrink-0" style={{ height: virtualizer.getTotalSize() }}>
              {virtualItems.map((virtualItem) => {
                const item = items[virtualItem.index]
                if (!item) return null
                return (
                  <div
                    key={itemKey(item)}
                    data-index={virtualItem.index}
                    ref={virtualizer.measureElement}
                    className="absolute top-0 left-0 w-full"
                    style={{ transform: `translateY(${virtualItem.start}px)` }}
                  >
                    {renderRow(item, virtualItem.index, virtualItem.index === selectedIndex)}
                  </div>
                )
              })}
            </div>
          ) : (
            items.map((item, index) => (
              <Fragment key={itemKey(item)}>
                {renderRow(item, index, index === selectedIndex)}
              </Fragment>
            ))
          )
        )}
        {loadMoreSentinel?.show && <div ref={sentinelRef} aria-hidden="true" className="h-px" />}
        {footer}
      </ScrollArea>
    </div>,
    portalContainer ?? document.body,
  )
}

function SuggestionStatus({
  testId,
  status,
  errorText,
  emptyText,
  loadingLabel,
  widths,
  iconSkeletonClass,
}: {
  testId: string
  status: "error" | "empty" | "loading" | "loading-more"
  errorText: string
  emptyText: string
  loadingLabel: string
  widths: readonly string[]
  iconSkeletonClass: string
}) {
  if (status === "error" || status === "empty") {
    return (
      <div data-testid={testId} data-state={status} className="px-2 py-2 text-xs text-muted-foreground">
        {status === "error" ? errorText : emptyText}
      </div>
    )
  }
  return (
    <div
      data-testid={testId}
      data-state={status}
      role="status"
      aria-label={loadingLabel.replace(/…$/, "")}
      aria-busy="true"
      className="space-y-1 px-1.5 py-1"
    >
      <span className="sr-only">{loadingLabel}</span>
      {widths.map((width, index) => (
        <div key={index} aria-hidden="true" className="flex items-center gap-2 rounded-md px-1.5 py-1.5">
          <Skeleton className={iconSkeletonClass} />
          <Skeleton className={`h-3.5 ${width} rounded`} />
        </div>
      ))}
    </div>
  )
}

export function CommunityMentionList({
  state,
  presentation,
  pagination,
}: {
  state: MentionPopupState
  presentation: MentionCandidatePresentation
  pagination?: MentionCandidateSource
}) {
  const { items, selectedIndex, command, getRect } = state
  const firstMemberIndex = items.findIndex((item) => item.kind === "member")
  const showMembersHeader = items.some((item) => item.kind !== "member") && firstMemberIndex > 0
  const handleSelectItem = useCallback((item: MentionItem) => {
    command?.({ id: item.id, label: item.label })
  }, [command])

  return (
    <SuggestionPopupShell
      visible={command !== null}
      getRect={getRect}
      items={items}
      selectedIndex={selectedIndex}
      estimateSize={(index) =>
        showMembersHeader && index === firstMemberIndex
          ? MENTION_ROW_ESTIMATE + MENTION_HEADER_EXTRA_HEIGHT
          : MENTION_ROW_ESTIMATE
      }
      testId={tid.mentionPopup}
      itemKey={(item) => `${item.kind}:${item.id}`}
      loadMoreSentinel={{
        show: Boolean(pagination?.hasMore),
        enabled: Boolean(
          pagination?.hasMore
          && !pagination.loading
          && !pagination.loadingMore
          && !pagination.failed
          && presentation.status !== "loading",
        ),
        onLoadMore: pagination?.loadMore,
      }}
      renderRow={(item, index, selected) => (
        <MentionRow
          item={item}
          selected={selected}
          showMembersHeader={showMembersHeader && index === firstMemberIndex}
          onSelect={handleSelectItem}
        />
      )}
      footer={(
        <>
          {pagination?.failed && pagination.retry && (
            <Button
              variant="ghost"
              size="lg"
              type="button"
              className="w-full text-sm"
              onMouseDown={(event) => event.preventDefault()}
              onClick={pagination.retry}
            >
              {common_action_retry()}
            </Button>
          )}
          {presentation.status !== "ready" && (
            <SuggestionStatus
              testId={tid.mentionStatus}
              status={presentation.status}
              errorText={m.community_messages_composer_members_load_error()}
              emptyText={m.community_messages_composer_members_empty()}
              loadingLabel={
                presentation.status === "loading-more" && items.length > 0
                  ? community_messages_composer_loading_more()
                  : community_messages_composer_loading_members()
              }
              widths={presentation.status === "loading-more" && items.length > 0 ? ["w-24"] : ["w-28", "w-24", "w-20"]}
              iconSkeletonClass="size-6 shrink-0 rounded-full"
            />
          )}
        </>
      )}
    />
  )
}

export function ChannelRefList({
  state,
  presentation,
  onRetry,
  skills = [],
  onSelectSkill,
}: {
  state: ChannelRefPopupState
  presentation?: ChannelRefCandidatePresentation
  onRetry?: () => void
  skills?: readonly SkillPickerCandidate[]
  onSelectSkill?: (skill: SkillPickerCandidate) => void
}) {
  const { items, selectedIndex, command, getRect } = state
  const hasSkills = skills.length > 0
  const combinedItems: SlashPickerRowItem[] = hasSkills
    ? [
        ...skills.map((skill): SlashPickerRowItem => ({ kind: "skill", skill })),
        ...items.map((channel): SlashPickerRowItem => ({ kind: "channel", channel })),
      ]
    : items.map((channel): SlashPickerRowItem => ({ kind: "channel", channel }))
  const firstChannelIndex = hasSkills ? skills.length : -1
  const visible = command !== null && (combinedItems.length > 0 || presentation !== undefined)
  const handleSelectChannel = useCallback((item: ChannelRefCandidate) => {
    command?.(toChannelRefCommandProps(item))
  }, [command])
  const handleSelectSkill = useCallback((skill: SkillPickerCandidate) => {
    onSelectSkill?.(skill)
  }, [onSelectSkill])
  const showServerPrefix = Boolean(presentation) || items.some(
    (item) => item.serverId !== items[0]?.serverId,
  )

  return (
    <SuggestionPopupShell
      visible={visible}
      getRect={getRect}
      items={combinedItems}
      selectedIndex={selectedIndex}
      popupWidth={hasSkills ? SKILL_PICKER_POPUP_WIDTH : POPUP_WIDTH}
      popupMaxHeight={hasSkills ? SKILL_PICKER_MAX_HEIGHT : POPUP_MAX_HEIGHT}
      widthClassName={hasSkills ? "w-72" : "w-64"}
      estimateSize={(index) => {
        const entry = combinedItems[index]
        if (!entry) return CHANNEL_REF_ROW_ESTIMATE
        if (entry.kind === "skill") {
          return index === 0 ? SKILL_ROW_ESTIMATE + MENTION_HEADER_EXTRA_HEIGHT : SKILL_ROW_ESTIMATE
        }
        return hasSkills && index === firstChannelIndex
          ? CHANNEL_REF_ROW_ESTIMATE + MENTION_HEADER_EXTRA_HEIGHT
          : CHANNEL_REF_ROW_ESTIMATE
      }}
      testId={tid.channelRefPopup}
      itemKey={(entry) => (entry.kind === "skill" ? `skill:${entry.skill.id}` : `channel:${entry.channel.id}`)}
      renderRow={(entry, index, selected) =>
        entry.kind === "skill" ? (
          <SkillPickerRow
            skill={entry.skill}
            selected={selected}
            showSkillsHeader={index === 0}
            onSelect={handleSelectSkill}
          />
        ) : (
          <>
            {hasSkills && index === firstChannelIndex && (
              <div className="mt-2 px-2 pt-1.5 pb-1 text-xs font-semibold leading-snug text-muted-foreground">
                {community_shell_quick_switcher_filter_channels()}
              </div>
            )}
            <ChannelRefRow
              item={entry.channel}
              selected={selected}
              showServerPrefix={showServerPrefix}
              onSelect={handleSelectChannel}
            />
          </>
        )
      }
      footer={(
        <>
          {presentation?.status === "error" && onRetry && (
            <Button
              variant="ghost"
              size="lg"
              type="button"
              className="w-full text-sm"
              onMouseDown={(event) => event.preventDefault()}
              onClick={onRetry}
            >
              {common_action_retry()}
            </Button>
          )}
          {presentation && presentation.status !== "ready" && (
            <SuggestionStatus
              testId={tid.channelRefStatus}
              status={presentation.status}
              errorText={m.community_messages_composer_channels_load_error()}
              emptyText={m.community_messages_composer_channels_empty()}
              loadingLabel={common_loading_channels()}
              widths={["w-28", "w-24", "w-20"]}
              iconSkeletonClass="size-4 shrink-0 rounded"
            />
          )}
        </>
      )}
    />
  )
}

const SkillPickerRow = memo(function SkillPickerRow({
  skill,
  selected,
  showSkillsHeader,
  onSelect,
}: {
  skill: SkillPickerCandidate
  selected: boolean
  showSkillsHeader: boolean
  onSelect: (skill: SkillPickerCandidate) => void
}) {
  return (
    <>
      {showSkillsHeader && (
        <div className="px-2 pt-1.5 pb-1 text-xs font-semibold leading-snug text-muted-foreground">
          {community_messages_composer_skills_heading()}
        </div>
      )}
      <button
        type="button"
        role="option"
        data-slot="composer-skill-option"
        aria-selected={selected}
        title={skill.excerpt ? `${skill.title} — ${skill.excerpt}` : skill.title}
        className={[
          "flex w-full min-w-0 items-start gap-2.5 rounded-md px-2 py-2 text-left outline-none",
          "transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected ? "bg-accent" : "hover:bg-accent/50",
        ].join(" ")}
        onMouseDown={(event) => {
          event.preventDefault()
        }}
        onClick={() => onSelect(skill)}
      >
        <span
          data-suggestion-icon
          className="mt-0.5 grid size-6 shrink-0 place-items-center rounded-md bg-muted text-foreground/80"
        >
          <Blocks className="size-3.5" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1">
          <span
            data-suggestion-label
            className="block truncate text-sm font-medium leading-snug text-foreground"
          >
            {skill.title}
          </span>
          {skill.excerpt && (
            <span className="block truncate text-xs leading-snug text-muted-foreground">
              {skill.excerpt}
            </span>
          )}
        </span>
      </button>
    </>
  )
})

const ChannelRefRow = memo(function ChannelRefRow({
  item,
  selected,
  showServerPrefix,
  onSelect,
}: {
  item: ChannelRefCandidate
  selected: boolean
  showServerPrefix: boolean
  onSelect: (item: ChannelRefCandidate) => void
}) {
  return (
    <button
      type="button"
      role="option"
      data-testid={tid.channelRefOption(item.id)}
      aria-selected={selected}
      title={showServerPrefix ? `${item.serverName} / ${item.name}` : item.name}
      className={[
        "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        selected ? "bg-accent" : "hover:bg-accent/50",
      ].join(" ")}
      onMouseDown={(event) => {
        event.preventDefault()
      }}
      onClick={() => onSelect(item)}
    >
      <span data-suggestion-icon className="inline-flex shrink-0">
        <ChannelIcon className="size-3.5 text-muted-foreground" />
      </span>
      <span data-suggestion-label className="min-w-0 flex-1 truncate font-medium leading-snug">
        {showServerPrefix && <span className="text-muted-foreground">{item.serverName} / </span>}
        {item.name}
      </span>
    </button>
  )
})

export const MentionRow = memo(function MentionRow({
  item,
  selected,
  showMembersHeader,
  onSelect,
}: {
  item: MentionItem
  selected: boolean
  showMembersHeader: boolean
  onSelect: (item: MentionItem) => void
}) {
  const isOfflineMember = item.kind === "member" && item.status === "offline"
  return (
    <>
      {showMembersHeader && (
        <div className="mt-2 px-2 pt-1.5 pb-1 text-xs font-semibold text-muted-foreground">
          {home_demo_members_title()}
        </div>
      )}
      <button
        type="button"
        role="option"
        data-testid={tid.mentionOption(item.id)}
        aria-selected={selected}
        title={item.kind === "member" ? `${item.name}#${item.discriminator}` : `@${item.label}`}
        className={[
          "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          selected ? "bg-accent" : "hover:bg-accent/50",
        ].join(" ")}
        onMouseDown={(event) => {
          event.preventDefault()
        }}
        onClick={() => onSelect(item)}
      >
        {item.kind === "member" ? (
          <span data-suggestion-icon className="shrink-0">
            <Avatar
              label={item.avatar}
              seed={item.userId}
              size={24}
              dim={isOfflineMember}
              presence={item.status}
              ringColor="var(--popover)"
            />
          </span>
        ) : (
          <span data-suggestion-icon className="grid size-6 shrink-0 place-items-center rounded-full bg-primary/15 text-primary">
            <Users className="size-3.5" />
          </span>
        )}
        {item.kind === "member" ? (
          <span className={["flex min-w-0 flex-1 items-baseline font-medium", isOfflineMember ? "text-muted-foreground" : ""].join(" ")}>
            <span data-suggestion-label className="min-w-0 truncate">{item.name}</span>
            <span data-suggestion-discriminator className="ml-1 shrink-0 text-xs font-normal tracking-wide text-muted-foreground">
              #{item.discriminator}
            </span>
          </span>
        ) : (
          <span data-suggestion-label className="min-w-0 flex-1 truncate font-medium">@{item.label}</span>
        )}
        {isOfflineMember && (
          <span
            data-testid={tid.mentionOptionOffline(item.id)}
            data-suggestion-offline=""
            className="ml-auto shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs font-medium leading-none text-muted-foreground"
          >
            {community_shell_daemon_update_status_offline()}
          </span>
        )}
        {item.kind !== "member" && (
          <span className="ml-auto shrink-0 text-xs text-muted-foreground">{community_messages_mention_notify_everyone()}</span>
        )}
      </button>
    </>
  )
})
