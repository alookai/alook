"use client"

import { memo, useCallback, useMemo, useState } from "react"
import { WORK_THREAD_TITLE_MAX_LENGTH, type WorkThreadSummary } from "@alook/shared"
import { GitBranch, PinOff } from "lucide-react"
import {
  Archive,
  ArchiveRestore,
  MoreHorizontal,
  Pencil,
  Pin,
  Square,
  Trash2,
  Users,
} from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { MessageHeader, MessageHeaderMobileBack } from "@/components/community/channels/message-header"
import { TypingIndicator } from "@/components/community/messages/typing-indicator"
import { CommunityPanel } from "@/components/community/shell/community-panel"
import type { OpenProfile } from "@/components/community/social/profile-types"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useFollowedWorkingBotsInChannel } from "@/hooks/community/use-channel-following-bots"
import { useChannelMembers } from "@/hooks/community/use-channel-members"
import { isImeComposingKeyEvent } from "@/hooks/community/use-work-escape-stop"
import type { Msg, Thread } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { useTypingNamesForScope, useTypingUsersForScope } from "@/stores/community"
import { cn } from "@/lib/utils"
import { WorkMachineLabel } from "./work-running-bars"
import { WorkHeaderWaitingBadge } from "./work-thread-view-sections"

const EMPTY_TYPING_NAMES: string[] = []
const EMPTY_PANEL_PINNED: Msg[] = []
const EMPTY_PANEL_THREADS: Thread[] = []
const ignorePanelOpenThread = () => {}

export function extractLeafFolder(cwd: string | null | undefined): string | null {
  if (!cwd) return null
  const trimmed = cwd.replace(/\/+$/, "")
  if (!trimmed) return cwd
  const parts = trimmed.split("/").filter(Boolean)
  return parts.at(-1) ?? trimmed
}

export const WorkThreadHeader = memo(function WorkThreadHeader({
  channelId,
  thread,
  compactRuntime,
  mobileLocationLabel,
  machineDisplayName,
  machineOnline,
  isActive,
  isWaitingInput,
  stopping,
  renaming,
  renameDraft,
  membersOpen,
  headerMenuOpen,
  onMobileBack,
  onOpenRuntimePicker,
  onStartRename,
  onRenameDraftChange,
  onCommitRename,
  onCancelRename,
  onStopThread,
  onToggleMembers,
  onHeaderMenuOpenChange,
  onTogglePin,
  onToggleArchive,
  onDeleteThread,
}: {
  channelId: string
  thread: WorkThreadSummary
  compactRuntime: string
  mobileLocationLabel: string | null
  machineDisplayName: string | null
  machineOnline: boolean
  isActive: boolean
  isWaitingInput: boolean
  stopping: boolean
  renaming: boolean
  renameDraft: string
  membersOpen: boolean
  headerMenuOpen: boolean
  onMobileBack: () => void
  onOpenRuntimePicker: () => void
  onStartRename: () => void
  onRenameDraftChange: (draft: string) => void
  onCommitRename: () => void
  onCancelRename: () => void
  onStopThread: () => void
  onToggleMembers: () => void
  onHeaderMenuOpenChange: (open: boolean) => void
  onTogglePin: () => void
  onToggleArchive: () => void
  onDeleteThread: () => void
}) {
  return (
    <MessageHeader
      leading={<MessageHeaderMobileBack onNavigate={onMobileBack} label="Back to threads" />}
      identityClassName="min-w-0 flex-1 gap-2.5"
      identity={
        <>
          <button
            type="button"
            data-channel-header-icon
            disabled={isActive}
            aria-label={`Agent settings (${compactRuntime})`}
            title={isActive ? compactRuntime : "Change model or effort"}
            onClick={onOpenRuntimePicker}
            className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md bg-muted text-foreground transition-transform active:translate-y-0.5 disabled:cursor-default disabled:active:translate-y-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <ProviderLogo provider={thread.runtime} className="size-4" />
          </button>
          <div className="min-w-0 flex-1">
            {renaming ? (
              <Input
                value={renameDraft}
                onChange={(e) => onRenameDraftChange(e.target.value)}
                onBlur={onCommitRename}
                onKeyDown={(e) => {
                  if (isImeComposingKeyEvent(e)) return
                  if (e.key === "Enter") onCommitRename()
                  if (e.key === "Escape") onCancelRename()
                }}
                maxLength={WORK_THREAD_TITLE_MAX_LENGTH}
                autoFocus
                className="h-7 border-0 bg-transparent px-0 text-sm font-semibold"
              />
            ) : (
              <div className="flex min-w-0 items-center gap-1.5">
                <span
                  data-testid="work-thread-header-title"
                  title="Double-click to rename"
                  onDoubleClick={onStartRename}
                  className="min-w-0 cursor-text truncate text-sm font-semibold leading-tight tracking-tight text-foreground"
                >
                  {thread.title || "New thread"}
                </span>
                <WorkHeaderWaitingBadge
                  channelId={channelId}
                  isWaitingInput={isWaitingInput}
                  activeTurnId={thread.activeTurnId}
                />
                {thread.archivedAt && (
                  <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">Archived</span>
                )}
              </div>
            )}
            <div
              data-testid="work-header-subtitle-mobile"
              className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden font-mono text-xs leading-snug text-muted-foreground sm:hidden"
            >
              {machineDisplayName && (
                <WorkMachineLabel online={machineOnline} label={machineDisplayName} dotOnly className="shrink-0" />
              )}
              {mobileLocationLabel && <span className="min-w-0 truncate">{mobileLocationLabel}</span>}
            </div>
            <div
              data-testid="work-header-subtitle-desktop"
              className="mt-0.5 hidden min-w-0 items-center gap-1.5 overflow-hidden font-mono text-xs leading-snug text-muted-foreground sm:flex"
            >
              {machineDisplayName && (
                <>
                  <WorkMachineLabel online={machineOnline} label={machineDisplayName} className="max-w-44 shrink" />
                  {(thread.cwd || thread.gitBranch) && <span aria-hidden="true" className="opacity-40">·</span>}
                </>
              )}
              {thread.cwd && <span className="min-w-0 truncate">{thread.cwd}</span>}
              {thread.gitBranch && (
                <>
                  <span aria-hidden="true" className="opacity-40">·</span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-foreground/80">
                    <GitBranch className="size-3 text-primary" />
                    <span>{thread.gitBranch}</span>
                  </span>
                </>
              )}
            </div>
          </div>
        </>
      }
      actions={
        <div className="flex items-center gap-0.5 sm:gap-1">
          {isActive && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={stopping}
                    title="Stop (Esc)"
                    data-testid="work-thread-stop-button"
                    className="h-8 min-h-8 shrink-0 gap-1.5 border border-destructive/25 px-2.5 text-xs font-medium text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-7 sm:min-h-0"
                    onClick={onStopThread}
                  />
                }
              >
                <Square className="size-2.5 fill-current" />
                <span>{stopping ? "Stopping…" : "Stop"}</span>
              </TooltipTrigger>
              <TooltipContent>Stop (Esc)</TooltipContent>
            </Tooltip>
          )}
          <IconButton
            variant="ghost"
            size="icon-sm"
            aria-label="Members"
            aria-pressed={membersOpen}
            data-testid="work-thread-members-button"
            onClick={onToggleMembers}
            tooltip="Members"
            className={cn(
              "text-muted-foreground hover:text-foreground",
              membersOpen && "bg-accent text-foreground",
            )}
          >
            <Users className="size-4" />
          </IconButton>
          <DropdownMenu open={headerMenuOpen} onOpenChange={onHeaderMenuOpenChange}>
            <Tooltip>
              <DropdownMenuTrigger
                render={
                  <TooltipTrigger
                    render={
                      <Button variant="ghost" size="icon-sm" aria-label="Thread actions" className="-mr-3 size-11 sm:mr-0 sm:size-7" />
                    }
                  />
                }
              >
                <MoreHorizontal className="size-4 text-muted-foreground" />
              </DropdownMenuTrigger>
              <TooltipContent>Thread actions</TooltipContent>
            </Tooltip>
            <DropdownMenuContent align="end" className="w-44">
              <DropdownMenuItem onClick={onStartRename}><Pencil className="size-4" /><span>Rename</span></DropdownMenuItem>
              <DropdownMenuItem onClick={onTogglePin}>
                {thread.pinnedAt ? <PinOff className="size-4" /> : <Pin className="size-4" />}
                <span>{thread.pinnedAt ? "Unpin thread" : "Pin thread"}</span>
              </DropdownMenuItem>
              <DropdownMenuItem onClick={onToggleArchive}>
                {thread.archivedAt ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
                <span>{thread.archivedAt ? "Unarchive thread" : "Archive thread"}</span>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onClick={onDeleteThread}><Trash2 className="size-4" /><span>Delete thread</span></DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      }
    />
  )
})

export const WorkThreadMembersPanel = memo(function WorkThreadMembersPanel({
  channelId,
  open,
  currentUserId,
  onOpenChange,
  onOpenProfile,
}: {
  channelId: string
  open: boolean
  currentUserId: string
  onOpenChange: (open: boolean) => void
  onOpenProfile?: OpenProfile
}) {
  const [searchQuery, setSearchQuery] = useState("")
  const membersQuery = useChannelMembers(channelId, open, null)
  const refetchMembers = membersQuery.refetch
  const handleRetryMembers = useCallback(() => {
    void refetchMembers({ cancelRefetch: false })
  }, [refetchMembers])
  const panelMembers = useMemo<Member[]>(() => {
    const q = searchQuery.trim().toLowerCase()
    const mapped: Member[] = membersQuery.members.map((member) => ({
      ...member,
      statusEmoji: member.statusEmoji ?? null,
      statusText: member.statusText ?? "",
      role: member.role ?? "member",
    }))
    if (!q) return mapped
    return mapped.filter(
      (member) =>
        member.name.toLowerCase().includes(q)
        || (member.discriminator ?? "").toLowerCase().includes(q),
    )
  }, [membersQuery.members, searchQuery])

  return (
    <CommunityPanel
      open={open}
      onOpenChange={onOpenChange}
      kind={open ? "members" : null}
      members={panelMembers}
      memberScopeId={`work-thread:${channelId}`}
      membersLoading={membersQuery.loading}
      membersKnown={membersQuery.members.length > 0}
      membersFailed={membersQuery.failed}
      onRetryMembers={handleRetryMembers}
      onSearchMembers={setSearchQuery}
      pinned={EMPTY_PANEL_PINNED}
      threads={EMPTY_PANEL_THREADS}
      onOpenThread={ignorePanelOpenThread}
      onOpenProfile={onOpenProfile}
      currentUserId={currentUserId}
    />
  )
})

export const WorkThreadTypingIndicator = memo(function WorkThreadTypingIndicator({
  channelId,
  resolveUserName,
}: {
  channelId: string
  resolveUserName?: (userId: string) => string
}) {
  const typingScope = `dm:${channelId}`
  const subscribedIds = useTypingUsersForScope(typingScope)
  const subscribedNames = useTypingNamesForScope(typingScope)
  const followedWorkingBots = useFollowedWorkingBotsInChannel(channelId)
  const names = useMemo(() => {
    if (subscribedIds.length === 0 && followedWorkingBots.length === 0) return EMPTY_TYPING_NAMES
    const seen = new Set(subscribedIds)
    const resolved = subscribedIds.map((id) => subscribedNames[id] ?? resolveUserName?.(id) ?? id)
    for (const bot of followedWorkingBots) {
      if (!seen.has(bot.id)) resolved.push(bot.name || resolveUserName?.(bot.id) || bot.id)
    }
    return resolved.length > 0 ? resolved : EMPTY_TYPING_NAMES
  }, [followedWorkingBots, resolveUserName, subscribedIds, subscribedNames])

  if (names.length === 0) return null
  return (
    <TypingIndicator
      names={names}
      className="alook-fade-in h-8 w-fit max-w-full sm:h-7"
    />
  )
})
