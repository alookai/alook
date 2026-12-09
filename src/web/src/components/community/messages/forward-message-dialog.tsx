"use client"

import { useState } from "react"
import { CornerUpRight, Forward } from "lucide-react"
import {
  Check,
  Hash,
  Lock,
  MessageSquare,
  MessagesSquare,
  Pin,
  Search,
} from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Avatar } from "@/components/community/community-avatar"
import { GroupDmAvatar } from "@/components/community/group-dm-avatar"
import { useForwardMessages } from "@/hooks/community/mutations/forward"
import {
  useForwardPicker,
  type ForwardServerOption,
  type ForwardTarget,
} from "@/hooks/community/use-forward-picker"
import { toastApiError } from "@/lib/api/client"
import { messagePreviewText } from "@alook/shared"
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

function TargetGlyph({ target, size = 24 }: { target: ForwardTarget; size?: 24 | 32 | 56 }) {
  if (target.kind === "group_dm") {
    return <GroupDmAvatar members={[...(target.memberPreviews ?? [])]} size={size} />
  }
  if (target.kind === "dm") {
    return (
      <Avatar
        label={target.avatar ?? target.label.slice(0, 1).toUpperCase()}
        seed={target.userId ?? target.id}
        size={size}
      />
    )
  }
  const Icon = target.kind === "thread"
    ? MessageSquare
    : target.isPrivate
      ? Lock
      : Hash
  return (
    <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
      <Icon className="size-3.5" />
    </span>
  )
}

function targetDisplayName(target: ForwardTarget): string {
  if (target.kind === "channel") return `#${target.label}`
  return target.label
}

function summarizeSourceMessages(messages: readonly RenderMsg[]): string {
  if (messages.length === 0) return ""
  if (messages.length === 1) {
    const first = messages[0]!
    const preview = messagePreviewText(first) || "Attachment"
    return `${first.authorName ?? "Message"}: ${preview}`
  }
  const authors = [...new Set(messages.map((m) => m.authorName).filter(Boolean))]
  const authorLabel = authors.slice(0, 2).join(", ") + (authors.length > 2 ? ` +${authors.length - 2}` : "")
  return `${messages.length} messages${authorLabel ? ` from ${authorLabel}` : ""}`
}

function ForwardTargetRow({
  target,
  selected,
  showServerTag,
  onSelect,
}: {
  target: ForwardTarget
  selected: boolean
  showServerTag?: boolean
  onSelect: (target: ForwardTarget) => void
}) {
  return (
    <button
      type="button"
      disabled={!target.canWrite}
      aria-pressed={selected}
      data-testid={`forward-target-${target.id}`}
      onClick={() => onSelect(target)}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        !target.canWrite
          ? "cursor-not-allowed opacity-50"
          : selected
            ? "bg-primary/12 text-foreground ring-1 ring-primary/40"
            : "text-foreground hover:bg-muted/70",
      )}
    >
      <TargetGlyph target={target} size={24} />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 truncate text-sm font-medium leading-tight">
            {targetDisplayName(target)}
          </span>
          {target.pinnedAt && (
            <Pin className="size-3 shrink-0 text-primary/80" aria-hidden="true" />
          )}
          {target.kind === "group_dm" && target.memberCount != null && (
            <Badge variant="secondary" className="h-4 px-1.5 py-0 text-xs tabular-nums text-muted-foreground">
              {target.memberCount}
            </Badge>
          )}
          {!target.canWrite && target.readOnlyReason && (
            <Badge variant="outline" className="h-4 px-1.5 py-0 text-xs text-muted-foreground">
              {target.readOnlyReason}
            </Badge>
          )}
        </div>
        {(showServerTag || target.subtitle) && (
          <div className="truncate text-xs text-muted-foreground">
            {showServerTag && target.serverName ? target.serverName : target.subtitle}
          </div>
        )}
      </div>
      {selected && (
        <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
          <Check className="size-3" />
        </span>
      )}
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
  const [comment, setComment] = useState("")

  const livePicker = useForwardPicker({
    open: open && !previewData,
    query,
    activeScope,
  })

  const normalizedQuery = query.trim().toLowerCase()
  const picker = previewData
    ? (() => {
        const allPreviewChannels = Object.values(previewData.channelsByServer).flat()
        const isSearching = normalizedQuery.length > 0
        const searchResults = isSearching
          ? [...previewData.dmTargets, ...allPreviewChannels].filter((item) =>
              item.label.toLowerCase().includes(normalizedQuery)
              || (item.serverName ?? "").toLowerCase().includes(normalizedQuery)
              || (item.subtitle ?? "").toLowerCase().includes(normalizedQuery),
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
          isSearching,
        }
      })()
    : livePicker

  const forwardMutation = useForwardMessages()
  const sending = forwardMutation.isPending
  const summaryText = summarizeSourceMessages(messages)
  const titleText = messages.length > 1 ? `Forward ${messages.length} messages` : "Forward message"

  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen) {
      setQuery("")
      setComment("")
      setSelectedTarget(null)
      setActiveScope("dms")
    }
    onOpenChange(nextOpen)
  }

  const handleSubmit = () => {
    if (!selectedTarget || messages.length === 0 || sending) return
    if (previewData) {
      onForwarded?.(selectedTarget)
      handleOpenChange(false)
      return
    }
    const target = selectedTarget
    forwardMutation.mutate(
      {
        sourceChannelId,
        messageIds: messages.map((m) => m.id),
        targetChannelId: target.id,
        comment,
      },
      {
        onSuccess: () => {
          toast.success(`Forwarded to ${targetDisplayName(target)}`)
          onForwarded?.(target)
          handleOpenChange(false)
        },
        onError: (error) => {
          toastApiError(error, "Failed to forward message")
        },
      },
    )
  }

  const pinnedDms = picker.dmTargets.filter((dm) => Boolean(dm.pinnedAt))
  const regularDms = picker.dmTargets.filter((dm) => !dm.pinnedAt)

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        data-testid={tid.forwardDialog}
        className="flex max-h-[85dvh] w-full flex-col gap-0 overflow-hidden p-0 sm:max-w-lg"
      >
        <DialogHeader className="shrink-0 space-y-1.5 border-b border-border/60 px-4 pt-4 pb-3">
          <div className="flex items-center gap-2 pr-8">
            <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-primary/12 text-primary">
              <Forward className="size-4" />
            </span>
            <DialogTitle className="truncate">{titleText}</DialogTitle>
          </div>
          <DialogDescription className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
            <CornerUpRight className="size-3 shrink-0" />
            <span className="truncate">{summaryText}</span>
          </DialogDescription>
        </DialogHeader>

        <div className="shrink-0 space-y-3 border-b border-border/60 px-4 py-3">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              data-testid={tid.forwardSearchInput}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search DMs, groups, or channels..."
              className="pl-8"
              aria-label="Search destinations"
            />
          </div>

          {!picker.isSearching && picker.quickPickTargets.length > 0 && (
            <div data-slot="forward-quick-pick" className="space-y-1.5">
              <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
                <span>Quick pick · Recent</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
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
                        "inline-flex max-w-full items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        selected
                          ? "border-primary/60 bg-primary/12 text-foreground"
                          : "border-border/70 bg-muted/40 text-foreground hover:bg-muted",
                      )}
                    >
                      <TargetGlyph target={target} size={24} />
                      <span className="max-w-36 truncate">{targetDisplayName(target)}</span>
                      {target.serverName && (
                        <span className="max-w-20 truncate text-muted-foreground">
                          · {target.serverName}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          )}
        </div>

        <div className="flex min-h-44 max-h-72 flex-1 overflow-hidden">
          {!picker.isSearching && (
            <div
              data-slot="forward-server-rail"
              className="flex w-14 shrink-0 flex-col border-r border-border/60 bg-muted/25"
            >
              <ScrollArea className="min-h-0 flex-1" contentClassName="flex flex-col items-center gap-1.5 py-2.5">
                <IconButton
                  type="button"
                  variant={activeScope === "dms" ? "secondary" : "ghost"}
                  size="icon-sm"
                  tooltip="Direct Messages"
                  data-testid="forward-rail-dms"
                  aria-pressed={activeScope === "dms"}
                  className={cn(
                    "size-9 rounded-lg",
                    activeScope === "dms" && "bg-primary/15 text-primary ring-1 ring-primary/40",
                  )}
                  onClick={() => setActiveScope("dms")}
                >
                  <MessagesSquare className="size-4" />
                </IconButton>

                {picker.servers.length > 0 && <Separator className="my-0.5 w-7" />}

                {picker.servers.map((server) => {
                  const isActive = activeScope === server.id
                  return (
                    <IconButton
                      key={server.id}
                      type="button"
                      variant={isActive ? "secondary" : "ghost"}
                      size="icon-sm"
                      tooltip={server.name}
                      data-testid={`forward-rail-server-${server.id}`}
                      aria-pressed={isActive}
                      className={cn(
                        "size-9 overflow-hidden rounded-lg p-0 text-xs font-semibold",
                        isActive && "bg-primary/15 text-primary ring-1 ring-primary/40",
                      )}
                      onClick={() => setActiveScope(server.id)}
                    >
                      {server.icon ? (
                        <img
                          src={server.icon}
                          alt={server.name}
                          className="size-full object-cover"
                        />
                      ) : (
                        <span>{server.initial}</span>
                      )}
                    </IconButton>
                  )
                })}
              </ScrollArea>
            </div>
          )}

          <div data-slot="forward-target-list" className="flex min-h-0 min-w-0 flex-1 flex-col">
            <ScrollArea className="min-h-0 flex-1" contentClassName="space-y-1 p-2.5">
              {picker.isSearching ? (
                picker.searchResults.length === 0 ? (
                  <div className="py-10 text-center text-sm text-muted-foreground">
                    No matching DMs or channels.
                  </div>
                ) : (
                  picker.searchResults.map((target) => (
                    <ForwardTargetRow
                      key={target.id}
                      target={target}
                      selected={selectedTarget?.id === target.id}
                      showServerTag
                      onSelect={setSelectedTarget}
                    />
                  ))
                )
              ) : activeScope === "dms" ? (
                picker.dmTargets.length === 0 ? (
                  <div className="py-10 text-center text-sm text-muted-foreground">
                    No direct messages available yet.
                  </div>
                ) : (
                  <>
                    {pinnedDms.length > 0 && (
                      <div className="space-y-1 pb-1.5">
                        <div className="px-2 py-0.5 text-xs font-medium text-muted-foreground">
                          Pinned
                        </div>
                        {pinnedDms.map((target) => (
                          <ForwardTargetRow
                            key={target.id}
                            target={target}
                            selected={selectedTarget?.id === target.id}
                            onSelect={setSelectedTarget}
                          />
                        ))}
                        {regularDms.length > 0 && <Separator className="my-1.5" />}
                      </div>
                    )}
                    {regularDms.length > 0 && (
                      <div className="space-y-1">
                        <div className="px-2 py-0.5 text-xs font-medium text-muted-foreground">
                          Direct Messages
                        </div>
                        {regularDms.map((target) => (
                          <ForwardTargetRow
                            key={target.id}
                            target={target}
                            selected={selectedTarget?.id === target.id}
                            onSelect={setSelectedTarget}
                          />
                        ))}
                      </div>
                    )}
                  </>
                )
              ) : (
                <div className="space-y-1">
                  <div className="px-2 py-0.5 text-xs font-medium text-muted-foreground">
                    {picker.activeServer?.name ?? "Channels"}
                  </div>
                  {picker.loading ? (
                    <div className="py-10 text-center text-sm text-muted-foreground">
                      Loading channels...
                    </div>
                  ) : picker.activeChannels.length === 0 ? (
                    <div className="py-10 text-center text-sm text-muted-foreground">
                      No writable channels in this server.
                    </div>
                  ) : (
                    picker.activeChannels.map((target) => (
                      <ForwardTargetRow
                        key={target.id}
                        target={target}
                        selected={selectedTarget?.id === target.id}
                        onSelect={setSelectedTarget}
                      />
                    ))
                  )}
                </div>
              )}
            </ScrollArea>
          </div>
        </div>

        <DialogFooter className="shrink-0 flex-col gap-2.5 border-t border-border/60 bg-muted/20 px-4 py-3 sm:flex-col">
          <div className="flex w-full flex-col gap-2 sm:flex-row sm:items-center">
            <Input
              data-testid={tid.forwardNoteInput}
              value={comment}
              onChange={(event) => setComment(event.target.value)}
              placeholder="Add an optional note..."
              className="flex-1 bg-background"
              aria-label="Optional note"
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && selectedTarget && !sending) {
                  event.preventDefault()
                  handleSubmit()
                }
              }}
            />
          </div>
          <div className="flex w-full items-center justify-between gap-2">
            <div className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {selectedTarget ? (
                <span>
                  To{" "}
                  <span className="font-medium text-foreground">
                    {targetDisplayName(selectedTarget)}
                  </span>
                  {selectedTarget.serverName ? ` · ${selectedTarget.serverName}` : ""}
                </span>
              ) : (
                <span>Choose a DM or channel above</span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => handleOpenChange(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid={tid.forwardSubmitButton}
                disabled={!selectedTarget || messages.length === 0 || sending}
                onClick={handleSubmit}
              >
                <Forward className="size-3.5" />
                {sending ? "Forwarding..." : "Forward"}
              </Button>
            </div>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
