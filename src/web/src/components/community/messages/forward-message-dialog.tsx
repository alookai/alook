"use client"

import { useMemo, useState } from "react"
import { Forward } from "lucide-react"
import {
  Check,
  Loader2,
  Lock,
  MessageSquare,
  MessagesSquare,
  Pin,
  Search,
} from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { ChannelIcon } from "@/components/community/channels/channel-icon"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { PeoplePickerHeader } from "@/components/community/people-picker"
import { RailIndicator } from "@/components/community/shell/rail/rail-indicator"
import { RailServerIcon } from "@/components/community/shell/rail/rail-server-icon"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogFooter,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useForwardMessages } from "@/hooks/community/mutations/forward"
import {
  useForwardPicker,
  type ForwardServerOption,
  type ForwardTarget,
} from "@/hooks/community/use-forward-picker"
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

function targetDisplayLabel(target: ForwardTarget): string {
  return target.label
}

function targetToastLabel(target: ForwardTarget): string {
  if (target.kind === "channel") return `/${target.label}`
  return target.label
}

function TargetLeadingGlyph({
  target,
  compact = false,
}: {
  target: ForwardTarget
  compact?: boolean
}) {
  if (target.kind === "group_dm") {
    return <GroupDmAvatar members={[...(target.memberPreviews ?? [])]} size={24} />
  }
  if (target.kind === "dm") {
    return (
      <Avatar
        label={target.avatar ?? target.label.slice(0, 1).toUpperCase()}
        seed={target.userId ?? target.id}
        size={compact ? 20 : 28}
      />
    )
  }
  if (target.kind === "thread") {
    return (
      <span className="grid size-5 shrink-0 place-items-center text-muted-foreground">
        <MessageSquare className="size-3.5" aria-hidden />
      </span>
    )
  }
  if (target.isPrivate) {
    return (
      <span className="grid size-5 shrink-0 place-items-center text-muted-foreground">
        <Lock className="size-3.5" aria-hidden />
      </span>
    )
  }
  return (
    <span className="grid size-5 shrink-0 place-items-center text-muted-foreground">
      <ChannelIcon className="size-3.5" />
    </span>
  )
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

function DestinationRow({
  target,
  selected,
  onSelect,
  showServerSubtitle = false,
}: {
  target: ForwardTarget
  selected: boolean
  onSelect: (target: ForwardTarget) => void
  showServerSubtitle?: boolean
}) {
  const disabled = !target.canWrite
  const isChannel = target.kind === "channel" || target.kind === "thread"
  const secondaryText = isChannel
    ? (showServerSubtitle ? target.subtitle : undefined)
    : target.subtitle

  return (
    <button
      type="button"
      disabled={disabled}
      data-testid={`forward-target-${target.id}`}
      data-selected={selected ? "true" : undefined}
      onClick={() => onSelect(target)}
      className={cn(
        "group flex w-full items-center gap-2.5 rounded-lg px-2.5 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        isChannel ? "h-9" : "min-h-10 py-1.5",
        selected
          ? "bg-sidebar-accent text-foreground"
          : disabled
            ? "cursor-not-allowed text-muted-foreground/60 opacity-60"
            : "text-foreground/90 hover:bg-sidebar-accent/60 hover:text-foreground",
      )}
    >
      <TargetLeadingGlyph target={target} />

      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span
            className={cn(
              "truncate text-sm",
              selected ? "font-semibold text-foreground" : "font-medium",
            )}
          >
            {targetDisplayLabel(target)}
          </span>
          {target.pinnedAt && (
            <Pin className="size-3 shrink-0 text-primary/70" aria-hidden />
          )}
          {target.kind === "group_dm" && target.memberCount && (
            <Badge variant="secondary" className="h-4 px-1 text-xs font-normal tabular-nums">
              {target.memberCount}
            </Badge>
          )}
        </div>
        {secondaryText && (
          <div className="truncate text-xs text-muted-foreground">
            {secondaryText}
          </div>
        )}
      </div>

      {disabled ? (
        <Badge variant="secondary" className="shrink-0 text-xs font-normal text-muted-foreground">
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
  const [activeScope, setActiveScope] = useState<"dms" | string>("dms")
  const [selectedTarget, setSelectedTarget] = useState<ForwardTarget | null>(null)
  const [note, setNote] = useState("")
  const forwardMutation = useForwardMessages()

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
          || (target.subtitle ?? "").toLowerCase().includes(q),
        )
      : []
    return {
      loading: false,
      quickPickTargets: previewData.quickPickTargets,
      dmTargets: previewData.dmTargets,
      servers: previewData.servers,
      activeServer: activeScope === "dms"
        ? undefined
        : previewData.servers.find((server) => server.id === activeScope),
      activeChannels: activeScope === "dms"
        ? []
        : (previewData.channelsByServer[activeScope] ?? []),
      searchResults,
      isSearching: q.length > 0,
    }
  }, [activeScope, livePicker, previewData, query])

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

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-testid={tid.forwardDialog}
        data-own-padding=""
        className="flex h-140 max-h-dvh w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-132"
      >
        <PeoplePickerHeader title={titleText} subtitle={summaryText} />

        <div className="flex shrink-0 flex-col gap-2.5 px-5 pt-2.5 pb-3">
          <label className="relative block">
            <Search
              aria-hidden
              className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              data-testid={tid.forwardSearchInput}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search DMs, groups, or channels"
              className="h-10 rounded-xl pl-9.5 text-sm"
              aria-label="Search destinations"
            />
          </label>

          {!picker.isSearching && picker.quickPickTargets.length > 0 && (
            <div data-slot="forward-quick-pick" className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">
                Recent
              </div>
              <ScrollArea
                orientation="horizontal"
                className="w-full"
                contentClassName="flex w-max items-center gap-1.5 pb-1"
              >
                {picker.quickPickTargets.map((target) => {
                  const selected = selectedTarget?.id === target.id
                  return (
                    <button
                      key={target.id}
                      type="button"
                      aria-pressed={selected}
                      data-testid={`forward-quick-pick-${target.id}`}
                      onClick={() => setSelectedTarget(target)}
                      className={cn(
                        "inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        selected
                          ? "bg-sidebar-accent text-foreground ring-1 ring-primary/50"
                          : "bg-muted/50 text-foreground/90 hover:bg-sidebar-accent/70 hover:text-foreground",
                      )}
                    >
                      <TargetLeadingGlyph target={target} compact />
                      <span className="max-w-28 truncate">{targetDisplayLabel(target)}</span>
                      {target.serverName && (
                        <span className="max-w-18 truncate text-muted-foreground">
                          · {target.serverName}
                        </span>
                      )}
                    </button>
                  )
                })}
              </ScrollArea>
            </div>
          )}
        </div>

        <div className="flex min-h-0 flex-1 overflow-hidden border-t border-border">
          {!picker.isSearching && (
            <nav
              aria-label="Destination servers"
              data-slot="forward-server-rail"
              className="flex w-14 shrink-0 flex-col items-center border-r border-border bg-sidebar py-2.5"
            >
              <Tooltip>
                <TooltipTrigger
                  render={(
                    <div className="group relative flex w-full justify-center">
                      <RailIndicator active={activeScope === "dms"} />
                      <button
                        type="button"
                        aria-label="Direct Messages"
                        aria-pressed={activeScope === "dms"}
                        data-testid="forward-rail-dms"
                        onClick={() => setActiveScope("dms")}
                        className={cn(
                          "grid size-9 place-items-center transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                          activeScope === "dms"
                            ? "rounded-xl bg-primary text-primary-foreground"
                            : "rounded-2xl bg-card text-muted-foreground hover:rounded-xl hover:bg-accent hover:text-foreground",
                        )}
                      >
                        <MessagesSquare className="size-4" />
                      </button>
                    </div>
                  )}
                />
                <TooltipContent side="right">Direct Messages</TooltipContent>
              </Tooltip>

              {picker.servers.length > 0 && (
                <Separator className="my-2 w-6 bg-border/60" />
              )}

              <ScrollArea
                className="min-h-0 w-full flex-1"
                contentClassName="flex flex-col items-center gap-2 py-0.5"
              >
                {picker.servers.map((server) => {
                  const isActive = activeScope === server.id
                  return (
                    <Tooltip key={server.id}>
                      <TooltipTrigger
                        render={(
                          <div className="group relative flex w-full justify-center">
                            <RailIndicator active={isActive} />
                            <button
                              type="button"
                              aria-label={server.name}
                              aria-pressed={isActive}
                              data-testid={`forward-rail-server-${server.id}`}
                              onClick={() => setActiveScope(server.id)}
                              className="group/server relative grid size-10 place-items-center rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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
                        )}
                      />
                      <TooltipContent side="right">{server.name}</TooltipContent>
                    </Tooltip>
                  )
                })}
              </ScrollArea>
            </nav>
          )}

          <div
            data-slot="forward-target-list"
            className="flex min-h-0 min-w-0 flex-1 flex-col"
          >
            <ScrollArea
              className="min-h-0 flex-1"
              contentClassName="flex flex-col gap-0.5 px-2.5 py-2"
            >
              {picker.isSearching ? (
                picker.searchResults.length === 0 ? (
                  <div className="py-10 text-center text-sm text-muted-foreground">
                    No matching DMs or channels.
                  </div>
                ) : (
                  picker.searchResults.map((target) => (
                    <DestinationRow
                      key={target.id}
                      target={target}
                      selected={selectedTarget?.id === target.id}
                      onSelect={setSelectedTarget}
                      showServerSubtitle
                    />
                  ))
                )
              ) : activeScope === "dms" ? (
                picker.dmTargets.length === 0 ? (
                  <div className="py-10 text-center text-sm text-muted-foreground">
                    No direct messages yet.
                  </div>
                ) : (
                  <>
                    {pinnedDms.length > 0 && (
                      <>
                        <div className="px-2.5 pt-0.5 pb-1 text-xs font-medium text-muted-foreground">
                          Pinned
                        </div>
                        {pinnedDms.map((target) => (
                          <DestinationRow
                            key={target.id}
                            target={target}
                            selected={selectedTarget?.id === target.id}
                            onSelect={setSelectedTarget}
                          />
                        ))}
                        {regularDms.length > 0 && <Separator className="my-1.5" />}
                      </>
                    )}
                    {regularDms.length > 0 && (
                      <>
                        <div className="px-2.5 pt-0.5 pb-1 text-xs font-medium text-muted-foreground">
                          Direct Messages
                        </div>
                        {regularDms.map((target) => (
                          <DestinationRow
                            key={target.id}
                            target={target}
                            selected={selectedTarget?.id === target.id}
                            onSelect={setSelectedTarget}
                          />
                        ))}
                      </>
                    )}
                  </>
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
                <>
                  <div className="px-2.5 pt-0.5 pb-1 text-xs font-medium text-muted-foreground">
                    {picker.activeServer?.name ?? "Channels"}
                  </div>
                  {picker.activeChannels.map((target) => (
                    <DestinationRow
                      key={target.id}
                      target={target}
                      selected={selectedTarget?.id === target.id}
                      onSelect={setSelectedTarget}
                    />
                  ))}
                </>
              )}
            </ScrollArea>
          </div>
        </div>

        <div className="shrink-0 space-y-2.5 border-t border-border px-5 py-3">
          <Input
            data-testid={tid.forwardNoteInput}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="Add a note (optional)"
            maxLength={500}
            aria-label="Optional note"
            className="h-9 rounded-lg text-sm"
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
                  <span className="font-medium text-foreground">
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
