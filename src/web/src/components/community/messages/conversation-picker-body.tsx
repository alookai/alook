"use client"

import { common_label_recent } from "#paraglide/messages/common_label_recent"
import { community_messages_forward_dest_servers_aria } from "#paraglide/messages/community_messages_forward_dest_servers_aria"
import { common_label_to } from "#paraglide/messages/common_label_to"
import { common_loading_channels } from "#paraglide/messages/common_loading_channels"
import { community_messages_picker_clear_search } from "#paraglide/messages/community_messages_picker_clear_search"
import { community_messages_picker_direct_messages } from "#paraglide/messages/community_messages_picker_direct_messages"
import {
  community_messages_picker_home_dms_tooltip,
} from "#paraglide/messages/community_messages_picker_home_dms_tooltip"
import { community_messages_picker_select_target } from "#paraglide/messages/community_messages_picker_select_target"
import {
  community_shell_quick_switcher_filter_channels,
} from "#paraglide/messages/community_shell_quick_switcher_filter_channels"
import { Fragment, useMemo } from "react"
import {
  MessageSquareLock,
  MessagesSquare,
  Search,
  X,
} from "@/components/icons/lucide"
import { AnimatedAlookLogo } from "@/components/brand/animated-alook-logo"
import { SidebarThreadBranch } from "@/components/community/channels/sidebar/forum-sidebar-thread-row"
import { ServerIcon } from "@/components/community/server-icon"
import { EmbeddedServerRailShell } from "@/components/community/shell/rail/embedded-server-rail-shell"
import { RailIndicator } from "@/components/community/shell/rail/rail-indicator"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { useBrandCjkFont } from "@/hooks/use-brand-cjk-font"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  buildForwardChannelGroups,
  type ForwardChannelCategoryGroup,
  type ForwardServerOption,
  type ForwardTarget,
} from "@/hooks/community/use-forward-picker"
import {
  ChannelPickerRow,
  DmPickerRow,
  ForumParentRow,
  QuickPickPill,
  QuickPickRow,
  ThreadPickerRow,
} from "./forward-picker-rows"

export interface ConversationPickerViewData {
  readonly loading: boolean
  readonly quickPickTargets: readonly ForwardTarget[]
  readonly dmTargets: readonly ForwardTarget[]
  readonly servers: readonly ForwardServerOption[]
  readonly activeServer: ForwardServerOption | undefined
  readonly activeChannelGroups: readonly ForwardChannelCategoryGroup[]
  readonly searchResults: readonly ForwardTarget[]
  readonly isSearching: boolean
}

export function formatPickerTargetLabel(target: ForwardTarget): string {
  return target.kind === "channel" ? `/${target.label}` : target.label
}

export function selectSinglePickerTarget(
  current: ForwardTarget | null,
  target: ForwardTarget,
): ForwardTarget | null {
  if (!target.canWrite) return current
  return current?.id === target.id ? null : target
}

export function PickerTargetFooterSummary({ target }: { target: ForwardTarget | null }) {
  const detail = target?.kind === "thread" && target.subtitle ? target.subtitle : target?.serverName
  return (
    <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
      {target ? (
        <span>
          <span>{common_label_to()}</span>{" "}
          <span className="font-semibold text-foreground">{formatPickerTargetLabel(target)}</span>
          {detail ? <span>{` · ${detail}`}</span> : null}
        </span>
      ) : (
        <span>{community_messages_picker_select_target()}</span>
      )}
    </div>
  )
}

export interface ConversationPickerPreviewSource {
  readonly quickPickTargets: readonly ForwardTarget[]
  readonly dmTargets: readonly ForwardTarget[]
  readonly servers: readonly ForwardServerOption[]
  readonly channelsByServer: Readonly<Record<string, readonly ForwardTarget[]>>
}

export function buildPreviewConversationPickerData(
  source: ConversationPickerPreviewSource,
  query: string,
  activeScope: "dms" | string,
): ConversationPickerViewData {
  const q = query.trim().toLowerCase()
  const allTargets = [...source.dmTargets, ...Object.values(source.channelsByServer).flat()]
  const searchResults = q
    ? allTargets.filter((target) =>
        target.label.toLowerCase().includes(q)
        || (target.subtitle ?? "").toLowerCase().includes(q)
        || (target.serverName ?? "").toLowerCase().includes(q)
        || (target.parentChannelName ?? "").toLowerCase().includes(q),
      )
    : []
  const isServerScope = activeScope !== "dms"
  return {
    loading: false,
    quickPickTargets: source.quickPickTargets,
    dmTargets: source.dmTargets,
    servers: source.servers,
    activeServer: isServerScope
      ? source.servers.find((server) => server.id === activeScope)
      : undefined,
    activeChannelGroups: isServerScope
      ? buildForwardChannelGroups(source.channelsByServer[activeScope] ?? [])
      : [],
    searchResults,
    isSearching: q.length > 0,
  }
}

export function ConversationPickerBody({
  open,
  picker,
  query,
  onQueryChange,
  activeScope,
  onActiveScopeChange,
  isSelected,
  onSelect,
  disabled = false,
  slotPrefix,
  searchTestId,
  searchPlaceholder,
  searchAriaLabel,
  targetTestId = (id) => `${slotPrefix}-target-${id}`,
  emptySearchText,
  emptyDmsText,
  emptyChannelsText,
}: {
  open: boolean
  picker: ConversationPickerViewData
  query: string
  onQueryChange: (value: string) => void
  activeScope: "dms" | string
  onActiveScopeChange: (scope: "dms" | string) => void
  isSelected: (targetId: string) => boolean
  onSelect: (target: ForwardTarget) => void
  disabled?: boolean
  slotPrefix: "forward" | "share-in" | "page-share"
  searchTestId: string
  searchPlaceholder: string
  searchAriaLabel: string
  targetTestId?: (id: string) => string
  emptySearchText: string
  emptyDmsText: string
  emptyChannelsText: string | ((activeServerName: string | undefined) => string)
}) {
  const activeTabKey = activeScope === "dms" ? "home" : activeScope
  const resolvedEmptyChannelsText = typeof emptyChannelsText === "function"
    ? emptyChannelsText(picker.activeServer?.name)
    : emptyChannelsText
  useBrandCjkFont(picker.activeChannelGroups.map((group) => group.name))
  const orderedDms = useMemo(() => {
    const pinned = picker.dmTargets.filter((dm) => Boolean(dm.pinnedAt))
    const regular = picker.dmTargets.filter((dm) => !dm.pinnedAt)
    return [...pinned, ...regular]
  }, [picker.dmTargets])

  return (
    <>
      <div className="flex shrink-0 flex-col gap-2.5 px-5 pt-2.5 pb-3">
        <div className="relative flex items-center">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-3.5 size-4 text-muted-foreground"
          />
          <Input
            data-testid={searchTestId}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder={searchPlaceholder}
            aria-label={searchAriaLabel}
            disabled={disabled}
            className="h-10 rounded-xl pr-9 pl-9.5 text-sm"
          />
          {query && (
            <IconButton
              type="button"
              variant="ghost"
              size="icon-xs"
              tooltip={community_messages_picker_clear_search()}
              disabled={disabled}
              onClick={() => onQueryChange("")}
              className="absolute right-2 size-6 rounded-md text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" aria-hidden />
            </IconButton>
          )}
        </div>

        {!picker.isSearching && picker.quickPickTargets.length > 0 && (
          <div data-slot={`${slotPrefix}-quick-pick`} className="flex flex-col gap-1">
            <div className="text-xs font-medium text-muted-foreground">
              {common_label_recent()}
            </div>
            <div
              data-slot={`${slotPrefix}-quick-pick-rail`}
              className={
                "-mx-1 flex flex-nowrap items-start gap-1.5 overflow-x-auto "
                + "overscroll-x-contain px-1 pt-1.5 pb-0.5 scrollbar-none"
              }
            >
              {picker.quickPickTargets.map((target) => (
                <QuickPickPill
                  key={`quick-${target.id}`}
                  target={target}
                  selected={isSelected(target.id)}
                  disabled={disabled}
                  testId={`${slotPrefix}-quick-pick-${target.id}`}
                  onSelect={onSelect}
                />
              ))}
            </div>
          </div>
        )}
      </div>

      <EmbeddedServerRailShell
        servers={picker.servers}
        activeKey={activeTabKey}
        onSelectServer={onActiveScopeChange}
        railHidden={picker.isSearching}
        railLabel={community_messages_forward_dest_servers_aria()}
        railSlot={`${slotPrefix}-server-rail`}
        serverSlot={`${slotPrefix}-rail-server`}
        serverTestId={(id) => `${slotPrefix}-rail-server-${id}`}
        layoutSeed={`${open ? "1" : "0"}:${picker.isSearching ? "s" : "b"}`}
        className="mx-4"
        topSlot={(
          <>
            <Tooltip>
              <TooltipTrigger
                render={(
                  <div
                    data-rail-active-tab-target={activeScope === "dms" ? "home" : undefined}
                    className="group relative flex w-full justify-center"
                  >
                    <RailIndicator active={activeScope === "dms"} />
                    <button
                      type="button"
                      aria-label={community_messages_picker_direct_messages()}
                      aria-pressed={activeScope === "dms"}
                      data-testid={`${slotPrefix}-rail-dms`}
                      onClick={() => onActiveScopeChange("dms")}
                      className={[
                        "group/alook grid size-10 shrink-0 cursor-pointer place-items-center rounded-xl",
                        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                      ].join(" ")}
                    >
                      <AnimatedAlookLogo className="size-10" characterOnly />
                    </button>
                    <span
                      aria-hidden="true"
                      data-rail-active-tab-box=""
                      className="pointer-events-none absolute inset-y-0 left-1/2 w-10 -translate-x-1/2"
                    />
                  </div>
                )}
              />
              <TooltipContent side="right" sideOffset={8}>
                {community_messages_picker_home_dms_tooltip()}
              </TooltipContent>
            </Tooltip>
          </>
        )}
      >
        {!picker.isSearching && activeScope !== "dms" && (
          <div className="flex h-10 shrink-0 items-center gap-2 px-3 pt-1">
            {picker.activeServer && (
              <ServerIcon
                id={picker.activeServer.id}
                name={picker.activeServer.name}
                initial={picker.activeServer.initial}
                icon={picker.activeServer.icon}
                size={20}
                className="shrink-0 rounded-md"
              />
            )}
            <span className="truncate text-sm font-semibold text-foreground">
              {picker.activeServer?.name ?? community_shell_quick_switcher_filter_channels()}
            </span>
          </div>
        )}

        <ScrollArea
          data-slot={`${slotPrefix}-target-list`}
          className="min-h-0 flex-1"
          contentClassName="flex flex-col gap-0.5 px-2 py-2.5"
        >
          {picker.isSearching ? (
            picker.searchResults.length === 0 ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                <span>{emptySearchText}</span>
              </div>
            ) : (
              picker.searchResults.map((target) => (
                <QuickPickRow
                  key={target.id}
                  target={target}
                  selected={isSelected(target.id)}
                  disabled={disabled}
                  testId={targetTestId(target.id)}
                  onSelect={onSelect}
                />
              ))
            )
          ) : activeScope === "dms" ? (
            picker.dmTargets.length === 0 ? (
              <div className="py-10 text-center text-sm text-muted-foreground">
                <span>{emptyDmsText}</span>
              </div>
            ) : (
              <div className="flex flex-col gap-0.5">
                <div
                  data-slot="forward-category-header"
                  className="flex items-center px-2 py-1 text-xs font-semibold text-muted-foreground select-none"
                >
                  {community_messages_picker_direct_messages()}
                </div>
                {orderedDms.map((target) => (
                  <DmPickerRow
                    key={target.id}
                    target={target}
                    selected={isSelected(target.id)}
                    disabled={disabled}
                    testId={targetTestId(target.id)}
                    onSelect={onSelect}
                  />
                ))}
              </div>
            )
          ) : picker.loading ? (
            <SkeletonGroup
              role="status"
              aria-busy="true"
              aria-label={common_loading_channels()}
              data-slot="conversation-picker-skeleton"
              className="flex flex-col gap-1 px-1 py-1.5"
            >
              <span className="sr-only">{common_loading_channels()}</span>
              <Skeleton className="mb-1 h-3 w-20 rounded" />
              {["w-36", "w-28", "w-44", "w-32", "w-40"].map((widthClass, idx) => (
                <div key={idx} className="flex items-center gap-2.5 rounded-md px-2 py-2">
                  <Skeleton className="size-4 shrink-0 rounded" />
                  <Skeleton className={`h-3.5 ${widthClass} rounded`} />
                </div>
              ))}
            </SkeletonGroup>
          ) : picker.activeChannelGroups.length === 0 ? (
            <div className="py-10 text-center text-sm text-muted-foreground">
              <span>{resolvedEmptyChannelsText}</span>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              {picker.activeChannelGroups.map((group) => (
                <div key={group.key} className="flex flex-col gap-0.5">
                  {group.name && (
                    <div
                      data-slot="forward-category-header"
                      className="flex items-center gap-1 px-1 py-1 text-xs font-semibold text-muted-foreground/80 select-none"
                    >
                      {group.isPrivate ? (
                        <MessageSquareLock className="size-3 shrink-0" aria-hidden />
                      ) : (
                        <MessagesSquare className="size-3 shrink-0" aria-hidden />
                      )}
                      <span className="truncate">{group.name}</span>
                    </div>
                  )}
                  {group.channels.map((node) => (
                    <Fragment key={node.id}>
                      {node.kind === "forum" || !node.target ? (
                        <ForumParentRow id={node.id} label={node.label} />
                      ) : (
                        <ChannelPickerRow
                          target={node.target}
                          selected={isSelected(node.target.id)}
                          disabled={disabled}
                          testId={targetTestId(node.target.id)}
                          onSelect={onSelect}
                        />
                      )}
                      {node.threads.length > 0 && (
                        <SidebarThreadBranch count={node.threads.length}>
                          {node.threads.map((thread) => (
                            <ThreadPickerRow
                              key={thread.id}
                              target={thread}
                              selected={isSelected(thread.id)}
                              disabled={disabled}
                              testId={targetTestId(thread.id)}
                              onSelect={onSelect}
                            />
                          ))}
                        </SidebarThreadBranch>
                      )}
                    </Fragment>
                  ))}
                </div>
              ))}
            </div>
          )}
        </ScrollArea>
      </EmbeddedServerRailShell>
    </>
  )
}
