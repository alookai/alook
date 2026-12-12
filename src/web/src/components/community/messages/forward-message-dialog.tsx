"use client"

import { Fragment, useMemo, useRef, useState } from "react"
import { Forward } from "lucide-react"
import {
  Loader2,
  MessageSquareLock,
  MessagesSquare,
  Search,
  X,
} from "@/components/icons/lucide"
import { AnimatedAlookLogo } from "@/components/brand/animated-alook-logo"
import { SidebarThreadBranch } from "@/components/community/channels/sidebar/forum-sidebar-thread-row"
import { PeoplePickerHeader } from "@/components/community/people-picker"
import { ServerIcon } from "@/components/community/server-icon"
import { RailIndicator } from "@/components/community/shell/rail/rail-indicator"
import { RailServerIcon } from "@/components/community/shell/rail/rail-server-icon"
import { AppSurface } from "@/components/ui/app-surface"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
} from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { ScrollArea, ScrollAreaRoot, ScrollAreaViewport } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useForwardMessages } from "@/hooks/community/mutations/forward"
import {
  buildForwardChannelGroups,
  useForwardPicker,
  type ForwardChannelCategoryGroup,
  type ForwardServerOption,
  type ForwardTarget,
} from "@/hooks/community/use-forward-picker"
import {
  useServerRailActiveTab,
  type RailActiveTabGeometry,
} from "@/hooks/community/use-server-rail-active-tab"
import { toastApiError } from "@/lib/api/client"
import type { RenderMsg } from "@/lib/community/models/message"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { toast } from "sonner"
import {
  ChannelPickerRow,
  DmPickerRow,
  ForumParentRow,
  QuickPickPill,
  QuickPickRow,
  ThreadPickerRow,
} from "./forward-picker-rows"

export interface ForwardMessageDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sourceChannelId: string
  messages: readonly RenderMsg[]
  onForwarded?: (target: ForwardTarget) => void
  previewData?: {
    quickPickTargets: ForwardTarget[]
    dmTargets: ForwardTarget[]
    servers: ForwardServerOption[]
    channelsByServer: Record<string, ForwardTarget[]>
  }
}

type ForwardScope = "dms" | string

interface ForwardPickerViewData {
  readonly loading: boolean
  readonly quickPickTargets: readonly ForwardTarget[]
  readonly dmTargets: readonly ForwardTarget[]
  readonly servers: readonly ForwardServerOption[]
  readonly activeServer: ForwardServerOption | undefined
  readonly activeChannelGroups: readonly ForwardChannelCategoryGroup[]
  readonly searchResults: readonly ForwardTarget[]
  readonly isSearching: boolean
}

const SHELL_SURFACE_CLASS =
  "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-tl-xl rounded-tr-none rounded-br-none rounded-bl-none bg-sidebar ring-0 border-l border-t border-border/40 shadow-none"

function targetToastLabel(target: ForwardTarget): string {
  if (target.kind === "channel") return `/${target.label}`
  return target.label
}

function summarizeSourceMessages(messages: readonly RenderMsg[]): string {
  if (messages.length === 0) return ""
  return messages.length === 1
    ? "1 message selected"
    : `${messages.length} messages selected`
}

function ForwardRailActiveTab({ geometry }: { geometry: RailActiveTabGeometry }) {
  return (
    <div
      aria-hidden="true"
      data-slot="community-server-rail-active-tab"
      data-animate={geometry.animate ? "true" : undefined}
      data-folder-transition={geometry.folderTransition ? "true" : undefined}
      data-flush-top={geometry.flushTop && geometry.visible ? "true" : undefined}
      className="alook-rail-active-tab"
      style={{
        left: `${geometry.left}px`,
        height: `${geometry.height}px`,
        transform: `translateY(${geometry.top}px)`,
        opacity: geometry.visible ? 1 : 0,
      }}
    >
      <span className="alook-rail-active-tab-scoop" data-corner="top" />
      <span className="alook-rail-active-tab-scoop" data-corner="bottom" />
    </div>
  )
}

export function ForwardMessageDialog(props: ForwardMessageDialogProps) {
  if (props.previewData) {
    return <PreviewForwardMessageDialog {...props} previewData={props.previewData} />
  }
  return <LiveForwardMessageDialog {...props} />
}

function PreviewForwardMessageDialog({
  open,
  onOpenChange,
  messages,
  onForwarded,
  previewData,
}: ForwardMessageDialogProps & {
  previewData: NonNullable<ForwardMessageDialogProps["previewData"]>
}) {
  const [query, setQuery] = useState("")
  const [activeScope, setActiveScope] = useState<ForwardScope>("dms")

  const picker = useMemo<ForwardPickerViewData>(() => {
    const q = query.trim().toLowerCase()
    const allChannels = Object.values(previewData.channelsByServer).flat()
    const allTargets = [...previewData.dmTargets, ...allChannels]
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
      quickPickTargets: previewData.quickPickTargets,
      dmTargets: previewData.dmTargets,
      servers: previewData.servers,
      activeServer: isServerScope
        ? previewData.servers.find((server) => server.id === activeScope)
        : undefined,
      activeChannelGroups: isServerScope
        ? buildForwardChannelGroups(previewData.channelsByServer[activeScope] ?? [])
        : [],
      searchResults,
      isSearching: q.length > 0,
    }
  }, [activeScope, previewData, query])

  return (
    <ForwardMessageDialogView
      open={open}
      onOpenChange={onOpenChange}
      messages={messages}
      picker={picker}
      query={query}
      onQueryChange={setQuery}
      activeScope={activeScope}
      onActiveScopeChange={setActiveScope}
      submitting={false}
      onSubmitTarget={async (target) => {
        toast.success(`Forwarded to ${targetToastLabel(target)}`)
        onForwarded?.(target)
        return true
      }}
    />
  )
}

function LiveForwardMessageDialog({
  open,
  onOpenChange,
  sourceChannelId,
  messages,
  onForwarded,
}: ForwardMessageDialogProps) {
  const [query, setQuery] = useState("")
  const [activeScope, setActiveScope] = useState<ForwardScope>("dms")
  const forwardMutation = useForwardMessages()
  const picker = useForwardPicker({
    open,
    query,
    activeScope,
  })

  return (
    <ForwardMessageDialogView
      open={open}
      onOpenChange={onOpenChange}
      messages={messages}
      picker={picker}
      query={query}
      onQueryChange={setQuery}
      activeScope={activeScope}
      onActiveScopeChange={setActiveScope}
      submitting={forwardMutation.isPending}
      onSubmitTarget={async (target, comment) => {
        try {
          await forwardMutation.mutateAsync({
            sourceChannelId,
            targetChannelId: target.id,
            messageIds: messages.map((m) => m.id),
            comment,
          })
          toast.success(`Forwarded to ${targetToastLabel(target)}`)
          onForwarded?.(target)
          return true
        } catch (error) {
          toastApiError(error, "Failed to forward message")
          return false
        }
      }}
    />
  )
}

function ForwardMessageDialogView({
  open,
  onOpenChange,
  messages,
  picker,
  query,
  onQueryChange,
  activeScope,
  onActiveScopeChange,
  submitting,
  onSubmitTarget,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  messages: readonly RenderMsg[]
  picker: ForwardPickerViewData
  query: string
  onQueryChange: (value: string) => void
  activeScope: ForwardScope
  onActiveScopeChange: (scope: ForwardScope) => void
  submitting: boolean
  onSubmitTarget: (target: ForwardTarget, comment?: string) => Promise<boolean>
}) {
  const [selectedTarget, setSelectedTarget] = useState<ForwardTarget | null>(null)
  const [note, setNote] = useState("")
  const [railNavNode, setRailNavNode] = useState<HTMLElement | null>(null)
  const navRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const attachNavRef = (node: HTMLElement | null) => {
    navRef.current = node
    setRailNavNode((prev) => (prev === node ? prev : node))
  }

  const activeTabKey = activeScope === "dms" ? "home" : activeScope
  const activeTab = useServerRailActiveTab({
    navRef,
    scrollRef,
    activeKey: activeTabKey,
    layoutKey: `${open ? "1" : "0"}:${railNavNode ? "m" : "u"}:${picker.servers.length}:${picker.isSearching ? "s" : "b"}`,
    hidden: !open || picker.isSearching,
  })

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      if (submitting) return
      onQueryChange("")
      setNote("")
      setSelectedTarget(null)
      onActiveScopeChange("dms")
    }
    onOpenChange(nextOpen)
  }

  const titleText = messages.length > 1
    ? "Forward messages"
    : "Forward message"
  const summaryText = summarizeSourceMessages(messages)

  const handleSubmit = async () => {
    if (!selectedTarget || !selectedTarget.canWrite || messages.length === 0 || submitting) return
    const ok = await onSubmitTarget(selectedTarget, note.trim() || undefined)
    if (ok) {
      handleOpenChange(false)
    }
  }

  const orderedDms = useMemo(() => {
    const pinned = picker.dmTargets.filter((dm) => Boolean(dm.pinnedAt))
    const regular = picker.dmTargets.filter((dm) => !dm.pinnedAt)
    return [...pinned, ...regular]
  }, [picker.dmTargets])

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-testid={tid.forwardDialog}
        data-own-padding=""
        className="flex h-[calc(var(--app-overlay-safe-height,100dvh)*0.9)] max-h-[calc(var(--app-overlay-safe-height,100dvh)-2rem)] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-132"
      >
        <PeoplePickerHeader title={titleText} subtitle={summaryText} />

        <div className="flex shrink-0 flex-col gap-2.5 px-5 pt-2.5 pb-3">
          <div className="relative flex items-center">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-3.5 size-4 text-muted-foreground"
            />
            <Input
              data-testid={tid.forwardSearchInput}
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              placeholder="Search DMs, groups, or channels"
              className="h-10 rounded-xl pr-9 pl-9.5 text-sm"
              aria-label="Search destinations"
            />
            {query && (
              <IconButton
                type="button"
                variant="ghost"
                size="icon-xs"
                tooltip="Clear search"
                onClick={() => onQueryChange("")}
                className="absolute right-2 size-6 rounded-md text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" aria-hidden />
              </IconButton>
            )}
          </div>

          {!picker.isSearching && picker.quickPickTargets.length > 0 && (
            <div data-slot="forward-quick-pick" className="flex flex-col gap-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                Recent
              </div>
              <div
                data-slot="forward-quick-pick-rail"
                className="flex flex-nowrap items-center gap-1.5 overflow-x-auto overscroll-x-contain py-0.5 scrollbar-none"
              >
                {picker.quickPickTargets.map((target) => (
                  <QuickPickPill
                    key={`quick-${target.id}`}
                    target={target}
                    selected={selectedTarget?.id === target.id}
                    onSelect={setSelectedTarget}
                  />
                ))}
              </div>
            </div>
          )}
        </div>

        <div
          data-slot="community-shell-root"
          className="mx-4 flex min-h-0 flex-1 overflow-hidden rounded-2xl border border-border/60 bg-(--app-frame)"
        >
          {!picker.isSearching && (
            <div data-community-rail="" className="flex min-h-0">
              <nav
                ref={attachNavRef}
                data-alook="server-rail"
                aria-label="Destination servers"
                data-slot="forward-server-rail"
                className="group/rail isolate relative flex min-h-0 w-14 shrink-0 flex-col items-center overflow-visible pt-3"
              >
                {activeTab && <ForwardRailActiveTab geometry={activeTab} />}

                <div className="relative z-1 flex w-full shrink-0 flex-col items-center gap-2">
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
                            aria-label="Direct Messages"
                            aria-pressed={activeScope === "dms"}
                            data-testid="forward-rail-dms"
                            onClick={() => onActiveScopeChange("dms")}
                            className="group/alook grid size-10 shrink-0 cursor-pointer place-items-center rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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
                    <TooltipContent side="right" sideOffset={8}>Home · Direct Messages</TooltipContent>
                  </Tooltip>

                  {picker.servers.length > 0 && (
                    <Separator className="my-1 bg-border/50 data-horizontal:w-6" />
                  )}
                </div>

                <ScrollAreaRoot
                  data-slot="community-server-rail-viewport"
                  className="relative z-1 flex min-h-0 w-full flex-1 flex-col items-center"
                >
                  <ScrollAreaViewport
                    ref={scrollRef}
                    className="h-auto min-h-0 w-full shrink overflow-y-auto overflow-x-clip overscroll-contain scroll-fade-y scroll-fade-4 pt-2 pb-2 thin-scrollbar"
                  >
                    <div className="flex w-full flex-col items-center gap-2.5">
                      {picker.servers.map((server) => {
                        const isActive = activeScope === server.id
                        return (
                          <Tooltip key={server.id}>
                            <TooltipTrigger
                              render={(
                                <div
                                  data-rail-active-tab-target={isActive ? "server" : undefined}
                                  className="group relative flex w-full justify-center"
                                >
                                  <RailIndicator active={isActive} />
                                  <div
                                    data-rail-active-tab-box=""
                                    className="relative size-10"
                                  >
                                    <button
                                      type="button"
                                      aria-label={server.name}
                                      aria-pressed={isActive}
                                      data-slot="forward-rail-server"
                                      data-testid={`forward-rail-server-${server.id}`}
                                      onClick={() => onActiveScopeChange(server.id)}
                                      className="group/server absolute top-1/2 left-1/2 z-1 grid size-11 -translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                                    >
                                      <RailServerIcon
                                        server={{
                                          id: server.id,
                                          name: server.name,
                                          initial: server.initial,
                                          icon: server.icon ?? undefined,
                                          active: isActive,
                                          unread: false,
                                          mentions: 0,
                                        }}
                                        active={isActive}
                                      />
                                    </button>
                                  </div>
                                </div>
                              )}
                            />
                            <TooltipContent side="right" sideOffset={8}>{server.name}</TooltipContent>
                          </Tooltip>
                        )
                      })}
                    </div>
                  </ScrollAreaViewport>
                </ScrollAreaRoot>
              </nav>
            </div>
          )}

          <div className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col", !picker.isSearching && "pt-2")}>
            <AppSurface
              data-slot="community-app-surface"
              data-alook="app-surface"
              className={cn(
                SHELL_SURFACE_CLASS,
                picker.isSearching && "rounded-tl-none border-t-0 border-l-0",
              )}
            >
              {!picker.isSearching && activeScope !== "dms" && (
                <div className="flex h-11 shrink-0 items-center gap-2 border-b border-border/50 px-3">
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
                    {picker.activeServer?.name ?? "Channels"}
                  </span>
                </div>
              )}

              <ScrollArea
                data-slot="forward-target-list"
                className="min-h-0 flex-1"
                contentClassName="flex flex-col gap-0.5 px-2 py-2.5"
              >
                {picker.isSearching ? (
                  picker.searchResults.length === 0 ? (
                    <div className="py-10 text-center text-sm text-muted-foreground">
                      No matching DMs or channels.
                    </div>
                  ) : (
                    picker.searchResults.map((target) => (
                      <QuickPickRow
                        key={target.id}
                        target={target}
                        selected={selectedTarget?.id === target.id}
                        testId={`forward-target-${target.id}`}
                        onSelect={setSelectedTarget}
                      />
                    ))
                  )
                ) : activeScope === "dms" ? (
                  picker.dmTargets.length === 0 ? (
                    <div className="py-10 text-center text-sm text-muted-foreground">
                      No direct messages yet.
                    </div>
                  ) : (
                    <div className="flex flex-col gap-0.5">
                      <div
                        data-slot="forward-category-header"
                        className="flex items-center px-2 py-1 text-xs font-semibold text-muted-foreground select-none"
                      >
                        Direct Messages
                      </div>
                      {orderedDms.map((target) => (
                        <DmPickerRow
                          key={target.id}
                          target={target}
                          selected={selectedTarget?.id === target.id}
                          onSelect={setSelectedTarget}
                        />
                      ))}
                    </div>
                  )
                ) : picker.loading ? (
                  <div className="flex items-center justify-center gap-2 py-10 text-sm text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" />
                    <span>Loading channels…</span>
                  </div>
                ) : picker.activeChannelGroups.length === 0 ? (
                  <div className="py-10 text-center text-sm text-muted-foreground">
                    No channels available in {picker.activeServer?.name ?? "this server"}.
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
                                selected={selectedTarget?.id === node.target.id}
                                onSelect={setSelectedTarget}
                              />
                            )}
                            {node.threads.length > 0 && (
                              <SidebarThreadBranch count={node.threads.length}>
                                {node.threads.map((thread) => (
                                  <ThreadPickerRow
                                    key={thread.id}
                                    target={thread}
                                    selected={selectedTarget?.id === thread.id}
                                    onSelect={setSelectedTarget}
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
            </AppSurface>
          </div>
        </div>

        <div className="shrink-0 space-y-2.5 px-5 pt-3 pb-4">
          <Input
            data-testid={tid.forwardNoteInput}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Add a note (optional)"
            maxLength={500}
            aria-label="Optional note"
            className="h-9 rounded-xl text-sm"
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && selectedTarget?.canWrite) {
                event.preventDefault()
                void handleSubmit()
              }
            }}
          />

          <DialogFooter className="flex-row items-center justify-between gap-2 p-0 sm:justify-between">
            <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {selectedTarget ? (
                <span>
                  To{" "}
                  <span className="font-semibold text-foreground">
                    {targetToastLabel(selectedTarget)}
                  </span>
                  {selectedTarget.kind === "thread" && selectedTarget.subtitle
                    ? ` · ${selectedTarget.subtitle}`
                    : selectedTarget.serverName
                      ? ` · ${selectedTarget.serverName}`
                      : ""}
                </span>
              ) : (
                <span>Select a DM or channel</span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                onClick={() => handleOpenChange(false)}
                disabled={submitting}
              >
                Cancel
              </Button>
              <Button
                type="button"
                data-testid={tid.forwardSubmitButton}
                disabled={!selectedTarget || !selectedTarget.canWrite || submitting}
                onClick={() => { void handleSubmit() }}
                className="gap-1.5"
              >
                {submitting ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Forward className="size-4" />
                )}
                <span>Forward</span>
              </Button>
            </div>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  )
}
