"use client"

import { useMemo, useRef, useState } from "react"
import { Forward } from "lucide-react"
import {
  Check,
  Loader2,
  MessageSquareLock,
  MessagesSquare,
  Pin,
  Search,
  X,
} from "@/components/icons/lucide"
import { AnimatedAlookLogo } from "@/components/brand/animated-alook-logo"
import { Avatar } from "@/components/community/community-avatar"
import { EntityIcon } from "@/components/community/entity-icon"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { PeoplePickerHeader } from "@/components/community/people-picker"
import { ServerIcon } from "@/components/community/server-icon"
import { RailIndicator } from "@/components/community/shell/rail/rail-indicator"
import { RailServerIcon } from "@/components/community/shell/rail/rail-server-icon"
import { AppSurface } from "@/components/ui/app-surface"
import { Badge } from "@/components/ui/badge"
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
  useForwardPicker,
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

interface ChannelCategoryGroup {
  key: string
  name: string | null
  isPrivate: boolean
  channels: ForwardTarget[]
}

const SHELL_SURFACE_CLASS =
  "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden rounded-tl-xl rounded-tr-none rounded-br-none rounded-bl-none bg-sidebar ring-0 border-l border-t border-border/40 shadow-none"

const KIND_LABELS: Record<ForwardTarget["kind"], string> = {
  dm: "DM",
  group_dm: "Group",
  channel: "Channel",
  thread: "Thread",
}

function targetToastLabel(target: ForwardTarget): string {
  if (target.kind === "channel") return `/${target.label}`
  return target.label
}

function summarizeSourceMessages(messages: readonly RenderMsg[]): string {
  if (messages.length === 0) return ""
  if (messages.length === 1) {
    const first = messages[0]!
    const text = (first.content ?? "").replace(/\s+/gu, " ").trim()
    if (text) return `${first.authorName}: ${text}`
    const attCount = first.attachments?.length ?? 0
    if (attCount > 0) return `${first.authorName} · ${attCount} attachment${attCount === 1 ? "" : "s"}`
    return `Message from ${first.authorName}`
  }
  const names = [...new Set(messages.map((m) => m.authorName).filter(Boolean))]
  const authorSummary = names.length <= 2
    ? names.join(", ")
    : `${names.slice(0, 2).join(", ")} +${names.length - 2}`
  return `${messages.length} messages · ${authorSummary}`
}

function groupChannelsByCategory(channels: readonly ForwardTarget[]): ChannelCategoryGroup[] {
  const groups = new Map<string, ChannelCategoryGroup>()
  for (const ch of channels) {
    const hasCategory = Boolean(ch.categoryName)
    const key = hasCategory ? (ch.categoryId ?? `cat:${ch.categoryName}`) : "__uncategorized__"
    const existing = groups.get(key)
    if (existing) {
      existing.channels.push(ch)
    } else {
      groups.set(key, {
        key,
        name: ch.categoryName ?? null,
        isPrivate: Boolean(ch.isPrivate),
        channels: [ch],
      })
    }
  }
  return [...groups.values()]
}

function ForwardRailActiveTab({ geometry }: { geometry: RailActiveTabGeometry }) {
  return (
    <div
      aria-hidden="true"
      data-slot="community-server-rail-active-tab"
      data-animate={geometry.animate ? "true" : undefined}
      data-folder-transition={geometry.folderTransition ? "true" : undefined}
      data-flush-top={geometry.flushTop ? "true" : undefined}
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
      <span className="alook-rail-active-tab-top-bridge" />
    </div>
  )
}

function QuickPickPill({
  target,
  selected,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  onSelect: (target: ForwardTarget) => void
}) {
  const isChannel = target.kind === "channel"
  const pillLabel = isChannel ? `/${target.label}` : target.label

  return (
    <button
      type="button"
      aria-pressed={selected}
      data-testid={`forward-quick-pick-${target.id}`}
      onClick={() => onSelect(target)}
      className={cn(
        "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 text-xs font-medium transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        selected
          ? "border-primary bg-primary/10 text-foreground ring-1 ring-primary/35"
          : "border-border/80 bg-card text-foreground hover:border-foreground/25 hover:bg-accent/50",
      )}
    >
      {target.kind === "dm" ? (
        <Avatar
          label={target.avatar ?? target.label.slice(0, 1).toUpperCase()}
          seed={target.userId ?? target.id}
          size={18}
        />
      ) : target.kind === "group_dm" ? (
        <GroupDmAvatar members={[...(target.memberPreviews ?? [])]} size={24} />
      ) : target.serverId && target.serverName ? (
        <ServerIcon
          id={target.serverId}
          name={target.serverName}
          initial={target.serverInitial ?? target.serverName.slice(0, 1).toUpperCase()}
          icon={target.serverIcon}
          size={16}
          className="shrink-0 rounded-full"
        />
      ) : (
        <EntityIcon
          kind={target.kind === "thread" ? "thread" : "text"}
          className="size-3.5 shrink-0 text-muted-foreground"
        />
      )}
      {target.isPrivate && (
        <MessageSquareLock className="size-3 shrink-0 text-muted-foreground" aria-hidden />
      )}
      <span className="max-w-36 truncate">{pillLabel}</span>
      {selected && <Check className="size-3.5 shrink-0 text-primary" aria-hidden />}
    </button>
  )
}

function QuickPickLeading({ target, active }: { target: ForwardTarget; active: boolean }) {
  if (target.kind === "dm") {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center">
        <Avatar
          label={target.avatar ?? target.label.slice(0, 1).toUpperCase()}
          seed={target.userId ?? target.id}
          size={32}
          ringColor="var(--sidebar)"
        />
      </span>
    )
  }
  if (target.kind === "group_dm") {
    return (
      <span className="flex size-8 shrink-0 items-center justify-center">
        <GroupDmAvatar members={[...(target.memberPreviews ?? [])]} size={32} />
      </span>
    )
  }
  const iconClass = cn(
    "size-4 shrink-0 transition-colors duration-150",
    active ? "text-foreground" : "text-muted-foreground",
  )
  return (
    <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-border/50 bg-background/60">
      {target.isPrivate ? (
        <MessageSquareLock className={iconClass} aria-hidden />
      ) : (
        <EntityIcon kind={target.kind === "thread" ? "thread" : "text"} className={iconClass} />
      )}
    </span>
  )
}

function QuickPickRow({
  target,
  selected,
  testId,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  testId: string
  onSelect: (target: ForwardTarget) => void
}) {
  const disabled = !target.canWrite
  const isServerTarget = target.kind === "channel" || target.kind === "thread"
  const metaLabel = isServerTarget
    ? target.subtitle ?? target.serverName
    : target.kind === "group_dm"
      ? `Group · ${target.subtitle ?? "Group chat"}`
      : target.subtitle ?? "Direct message"

  return (
    <button
      type="button"
      disabled={disabled}
      data-slot="forward-dm-row"
      data-testid={testId}
      data-selected={selected ? "true" : undefined}
      onClick={() => onSelect(target)}
      className={cn(
        "group flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-1.5 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        selected
          ? "bg-sidebar-accent text-foreground"
          : disabled
            ? "cursor-not-allowed text-muted-foreground/60 opacity-60"
            : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
      )}
    >
      <QuickPickLeading target={target} active={selected} />

      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="min-w-0 truncate text-sm leading-tight font-medium text-foreground">
            {target.label}
          </span>
          {target.pinnedAt && (
            <Pin className="size-3 shrink-0 text-primary/80" aria-hidden />
          )}
        </span>
        {metaLabel && (
          <span className="flex min-w-0 items-center gap-1.5 text-xs leading-tight text-muted-foreground">
            {isServerTarget && target.serverId && target.serverName && (
              <ServerIcon
                id={target.serverId}
                name={target.serverName}
                initial={target.serverInitial ?? target.serverName.slice(0, 1).toUpperCase()}
                icon={target.serverIcon}
                size={14}
                className="shrink-0 rounded-sm"
              />
            )}
            <span className="truncate">{metaLabel}</span>
          </span>
        )}
      </span>

      {disabled ? (
        <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-xs font-normal text-muted-foreground">
          {target.readOnlyReason ?? "Read-only"}
        </Badge>
      ) : selected ? (
        <Check className="size-4 shrink-0 text-primary" aria-hidden />
      ) : (
        <span className="shrink-0 rounded-md bg-muted/60 px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
          {KIND_LABELS[target.kind]}
        </span>
      )}
    </button>
  )
}

function DmPickerRow({
  target,
  selected,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  onSelect: (target: ForwardTarget) => void
}) {
  const isGroup = target.kind === "group_dm"
  const isPinned = Boolean(target.pinnedAt)

  return (
    <button
      type="button"
      data-slot="forward-dm-row"
      data-testid={`forward-target-${target.id}`}
      data-selected={selected ? "true" : undefined}
      onClick={() => onSelect(target)}
      className={cn(
        "flex w-full min-w-0 items-center gap-3 rounded-md px-2 py-2 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        selected
          ? "bg-sidebar-accent text-foreground"
          : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
      )}
    >
      {isGroup ? (
        <GroupDmAvatar members={[...(target.memberPreviews ?? [])]} size={32} />
      ) : (
        <Avatar
          label={target.avatar ?? target.label.slice(0, 1).toUpperCase()}
          seed={target.userId ?? target.id}
          size={32}
          ringColor="var(--sidebar)"
        />
      )}

      <div className="min-w-0 flex-1 text-left">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 truncate text-sm leading-tight text-foreground">
            {target.label}
          </span>
          {isGroup && target.memberCount != null && (
            <Badge variant="secondary" className="h-4.5 px-1.5 py-0 leading-none tabular-nums text-muted-foreground">
              {target.memberCount}
            </Badge>
          )}
          {isPinned && (
            <Pin className="size-3 shrink-0 text-primary/80" aria-hidden />
          )}
        </div>
        {target.subtitle && (
          <div className="truncate text-xs leading-tight text-muted-foreground">
            {target.subtitle}
          </div>
        )}
      </div>

      {selected && <Check className="size-4 shrink-0 text-primary" aria-hidden />}
    </button>
  )
}

function ChannelPickerRow({
  target,
  selected,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  onSelect: (target: ForwardTarget) => void
}) {
  const disabled = !target.canWrite

  return (
    <button
      type="button"
      disabled={disabled}
      data-slot="forward-channel-row"
      data-testid={`forward-target-${target.id}`}
      data-active={selected ? "true" : undefined}
      data-selected={selected ? "true" : undefined}
      onClick={() => onSelect(target)}
      className={cn(
        "group relative flex h-8 w-full min-w-0 items-center gap-2 rounded-md px-2 text-left text-sm transition-colors duration-150 select-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        selected
          ? "bg-sidebar-accent text-foreground"
          : disabled
            ? "cursor-not-allowed text-muted-foreground/60 opacity-60"
            : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground",
      )}
    >
      <span className="pointer-events-none grid size-5 shrink-0 place-items-center opacity-70">
        <EntityIcon kind={target.kind === "thread" ? "thread" : "text"} className="size-4" />
      </span>
      <span className="min-w-0 flex-1 truncate font-semibold">
        {target.label}
      </span>
      {disabled ? (
        <Badge variant="secondary" className="h-5 shrink-0 px-1.5 text-xs font-normal text-muted-foreground">
          {target.readOnlyReason ?? "Read-only"}
        </Badge>
      ) : selected ? (
        <Check className="size-4 shrink-0 text-primary" aria-hidden />
      ) : null}
    </button>
  )
}

export function ForwardMessageDialog({
  open,
  onOpenChange,
  sourceChannelId,
  messages,
  onForwarded,
  previewData,
}: ForwardMessageDialogProps) {
  const [query, setQuery] = useState("")
  const [activeScope, setActiveScope] = useState<ForwardScope>("dms")
  const [selectedTarget, setSelectedTarget] = useState<ForwardTarget | null>(null)
  const [note, setNote] = useState("")
  const [railNavNode, setRailNavNode] = useState<HTMLElement | null>(null)
  const navRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const forwardMutation = useForwardMessages()

  const attachNavRef = (node: HTMLElement | null) => {
    navRef.current = node
    setRailNavNode((prev) => (prev === node ? prev : node))
  }

  const livePicker = useForwardPicker({
    open: open && !previewData,
    query,
    activeScope,
  })

  const picker = useMemo(() => {
    if (!previewData) return livePicker
    const q = query.trim().toLowerCase()
    const allChannels = Object.values(previewData.channelsByServer).flat()
    const allTargets = [...previewData.dmTargets, ...allChannels]
    const searchResults = q
      ? allTargets.filter((target) =>
          target.label.toLowerCase().includes(q)
          || (target.subtitle ?? "").toLowerCase().includes(q)
          || (target.serverName ?? "").toLowerCase().includes(q),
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
      activeChannels: isServerScope
        ? (previewData.channelsByServer[activeScope] ?? [])
        : [],
      searchResults,
      isSearching: q.length > 0,
    }
  }, [activeScope, livePicker, previewData, query])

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
      if (forwardMutation.isPending) return
      setQuery("")
      setNote("")
      setSelectedTarget(null)
      setActiveScope("dms")
    }
    onOpenChange(nextOpen)
  }

  const titleText = messages.length > 1
    ? `Forward ${messages.length} messages`
    : "Forward message"
  const summaryText = summarizeSourceMessages(messages)

  const handleSubmit = async () => {
    if (!selectedTarget || !selectedTarget.canWrite || messages.length === 0) return
    if (previewData) {
      toast.success(`Forwarded to ${targetToastLabel(selectedTarget)}`)
      onForwarded?.(selectedTarget)
      handleOpenChange(false)
      return
    }
    try {
      await forwardMutation.mutateAsync({
        sourceChannelId,
        targetChannelId: selectedTarget.id,
        messageIds: messages.map((m) => m.id),
        comment: note.trim() || undefined,
      })
      toast.success(`Forwarded to ${targetToastLabel(selectedTarget)}`)
      onForwarded?.(selectedTarget)
      handleOpenChange(false)
    } catch (error) {
      toastApiError(error, "Failed to forward message")
    }
  }

  const pinnedDms = picker.dmTargets.filter((dm) => Boolean(dm.pinnedAt))
  const regularDms = picker.dmTargets.filter((dm) => !dm.pinnedAt)
  const channelGroups = useMemo(
    () => groupChannelsByCategory(picker.activeChannels),
    [picker.activeChannels],
  )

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
              onChange={(event) => setQuery(event.target.value)}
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
                onClick={() => setQuery("")}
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
                            onClick={() => setActiveScope("dms")}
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
                                      onClick={() => setActiveScope(server.id)}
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
                      {pinnedDms.map((target) => (
                        <DmPickerRow
                          key={target.id}
                          target={target}
                          selected={selectedTarget?.id === target.id}
                          onSelect={setSelectedTarget}
                        />
                      ))}
                      {pinnedDms.length > 0 && regularDms.length > 0 && (
                        <Separator className="my-1.5" />
                      )}
                      {regularDms.map((target) => (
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
                ) : picker.activeChannels.length === 0 ? (
                  <div className="py-10 text-center text-sm text-muted-foreground">
                    No channels available in {picker.activeServer?.name ?? "this server"}.
                  </div>
                ) : (
                  <div className="flex flex-col gap-3">
                    {channelGroups.map((group) => (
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
                        {group.channels.map((target) => (
                          <ChannelPickerRow
                            key={target.id}
                            target={target}
                            selected={selectedTarget?.id === target.id}
                            onSelect={setSelectedTarget}
                          />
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
                  {selectedTarget.serverName ? ` · ${selectedTarget.serverName}` : ""}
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
                disabled={forwardMutation.isPending}
              >
                Cancel
              </Button>
              <Button
                type="button"
                data-testid={tid.forwardSubmitButton}
                disabled={!selectedTarget || !selectedTarget.canWrite || forwardMutation.isPending}
                onClick={() => { void handleSubmit() }}
                className="gap-1.5"
              >
                {forwardMutation.isPending ? (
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
