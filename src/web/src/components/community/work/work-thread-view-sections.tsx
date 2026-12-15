"use client"

import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react"
import { toast } from "sonner"
import { useSelector } from "@tanstack/react-store"
import type {
  WorkPendingInput,
  WorkQueuedPrompt,
  WorkSubagentProgress,
  WorkThreadSummary,
  WorkTurnBlock,
} from "@alook/shared"
import { ListOrdered } from "lucide-react"
import { AlertCircle, Check, ChevronDown, CircleHelp, Copy, RefreshCw, RotateCcw, WifiOff } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Avatar } from "@/components/community/community-avatar"
import { Composer, type ComposerHandle, type ComposerSendMeta, type SendAttachment } from "@/components/community/messages/composer/composer"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import { MessageCellLayout } from "@/components/community/messages/markdown/renderers/message-cell-layout"
import {
  MessageBlockActionsContext,
  MessageListSelectModeContext,
  type MessageBlockActionsContextValue,
} from "@/components/community/messages/markdown/message-block-action-bar"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import { TypingIndicator } from "@/components/community/messages/typing-indicator"
import { CommunityPanel } from "@/components/community/shell/community-panel"
import type { OpenProfile } from "@/components/community/social/profile-types"
import type { BlockQuotePayload } from "@/lib/community/messages/message-selection-quote"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { useFollowedWorkingBotsInChannel } from "@/hooks/community/use-channel-following-bots"
import { useChannelMembers } from "@/hooks/community/use-channel-members"
import { useCrossServerChannelRefCandidates } from "@/hooks/community/use-channel-ref-directory"
import { useWorkElapsedNow, useWorkLiveSnapshot } from "@/hooks/community/use-work-threads"
import { compactRuntimeLabel, formatWorkTurnMetadata } from "@/lib/community/bots/runtime-label"
import { formatMessageTime } from "@/lib/community/format-time"
import type { Msg, ReplyTarget, Thread } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { formatWorkTurnCopyText } from "@/lib/community/work/work-turn-presentation"
import { hasPendingWorkUndoAction } from "@/lib/community/work/work-undo"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
import { useTypingNamesForScope, useTypingUsersForScope } from "@/stores/community"
import {
  useWorkLiveTurn,
  useWorkLiveTurnId,
  useWorkLiveTurnPendingInput,
  useWorkLiveTurnSubagents,
  useWorkLiveTurnTerminalId,
  workStreamStore,
  type WorkLiveTurnState,
} from "@/stores/community/work-stream"
import { cn } from "@/lib/utils"
import { WorkPendingInputCard, type WorkPendingInputResponse } from "./work-pending-input-card"
import { WorkQueuedPromptsList } from "./work-queued-prompts-strip"
import {
  formatElapsedWorkDuration,
  formatWorkSessionPhase,
  WorkRunningBars,
} from "./work-running-bars"
import { WorkTurnBlocks } from "./work-turn-blocks"

const EMPTY_BLOCKS: readonly WorkTurnBlock[] = []
const EMPTY_SUBAGENTS: readonly WorkSubagentProgress[] = []
const EMPTY_CELL_SLOTS = { actions: null, reply: null, selection: null, footer: null, header: null, content: null } as const
const EMPTY_COMPOSER_MEMBERS: never[] = []
const EMPTY_TYPING_NAMES: string[] = []
const EMPTY_PANEL_PINNED: Msg[] = []
const EMPTY_PANEL_THREADS: Thread[] = []
const ignorePanelOpenThread = () => {}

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
      id: member.id,
      userId: member.userId,
      name: member.name,
      discriminator: member.discriminator,
      avatar: member.avatar,
      avatarVersion: member.avatarVersion,
      status: member.status,
      statusEmoji: member.statusEmoji ?? null,
      statusText: member.statusText ?? "",
      sub: member.sub,
      role: member.role ?? "member",
      source: member.source,
      isCreator: member.isCreator,
      ...(member.kind ? { kind: member.kind } : {}),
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

export function resolvePendingInputAllowsFreeText(pendingInput: WorkPendingInput | null | undefined): boolean {
  if (!pendingInput) return false
  return pendingInput.kind === "approval"
    ? Boolean(pendingInput.allowFreeText)
    : pendingInput.allowFreeText !== false
}

function formatPendingInputPlaceholder(pendingInput: WorkPendingInput | null | undefined): string | null {
  if (!resolvePendingInputAllowsFreeText(pendingInput)) return null
  if (pendingInput!.kind === "plan") return "Request plan changes…"
  if (pendingInput!.kind === "question") return "Type your answer…"
  return "Reply with instructions…"
}

const shouldAutoFocusWorkComposer = () => !hasPendingWorkUndoAction()

export const WorkThreadComposer = memo(function WorkThreadComposer({
  composerRef,
  channelId,
  members = EMPTY_COMPOSER_MEMBERS,
  isWaitingInput,
  activeTurnId,
  threadPendingInput,
  basePlaceholder,
  replyTo,
  onCancelReply,
  autoFocus,
  deferEditorMount,
  onAcceptSend,
}: {
  composerRef: RefObject<ComposerHandle | null>
  channelId: string
  members?: Member[]
  isWaitingInput: boolean
  activeTurnId: string | null
  threadPendingInput: WorkPendingInput | null | undefined
  basePlaceholder: string
  replyTo: ReplyTarget | null
  onCancelReply: () => void
  autoFocus: boolean
  deferEditorMount: boolean
  onAcceptSend: (
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: "everyone",
    meta?: ComposerSendMeta,
  ) => boolean
}) {
  const pendingInputPlaceholder = useSelector(workStreamStore, (state) => {
    if (!isWaitingInput) return null
    const live = state.get(channelId)
    const liveMatches = Boolean(live?.turnId && (!activeTurnId || live.turnId === activeTurnId))
    const active = (liveMatches ? live?.pendingInput : null) ?? threadPendingInput ?? null
    return formatPendingInputPlaceholder(active)
  })

  const { channelRefCandidates, channelRefCandidateSource, onChannelRefIntent } = useCrossServerChannelRefCandidates()

  return (
    <Composer
      ref={composerRef}
      channel={channelId}
      context="work"
      members={members}
      channelRefCandidates={channelRefCandidates}
      channelRefCandidateSource={channelRefCandidateSource}
      onChannelRefIntent={onChannelRefIntent}
      sendContract="accepted"
      hideAttach={isWaitingInput}
      replyingTo={replyTo ?? undefined}
      onCancelReply={onCancelReply}
      autoFocus={autoFocus}
      shouldAutoFocus={shouldAutoFocusWorkComposer}
      deferEditorMount={deferEditorMount}
      draftKey={`work-thread/${channelId}`}
      placeholder={pendingInputPlaceholder ?? basePlaceholder}
      onAcceptSend={onAcceptSend}
    />
  )
})

const WorkElapsedText = memo(function WorkElapsedText({
  startedAtMs,
  active,
}: {
  startedAtMs: number | null
  active: boolean
}) {
  const nowMs = useWorkElapsedNow(active)
  return <>{formatElapsedWorkDuration(startedAtMs ?? nowMs, nowMs)}</>
})

export const WorkLiveSnapshotSync = memo(function WorkLiveSnapshotSync({
  channelId,
  thread,
  machineOnline,
  currentUserId,
}: {
  channelId: string
  thread: WorkThreadSummary | null
  machineOnline: boolean
  currentUserId: string
}) {
  useWorkLiveSnapshot(channelId, thread, machineOnline, currentUserId)
  return null
})

export const WorkHeaderWaitingBadge = memo(function WorkHeaderWaitingBadge({
  channelId,
  isWaitingInput,
  activeTurnId,
}: {
  channelId: string
  isWaitingInput: boolean
  activeTurnId: string | null
}) {
  const liveTurnId = useWorkLiveTurnId(channelId)
  const livePendingInput = useWorkLiveTurnPendingInput(channelId)
  const liveMatches = Boolean(liveTurnId && (!activeTurnId || liveTurnId === activeTurnId))
  if (!isWaitingInput && !(liveMatches && livePendingInput)) return null
  return (
    <span
      data-testid="work-header-waiting-badge"
      className="inline-flex h-4.5 shrink-0 items-center gap-1 rounded bg-warning/15 px-1.5 text-xs font-medium leading-none text-warning"
    >
      <CircleHelp className="size-3 shrink-0" aria-hidden="true" />
      <span>Needs input</span>
    </span>
  )
})

const WorkSubagentsStrip = memo(function WorkSubagentsStrip({
  subagents,
}: {
  subagents: readonly WorkSubagentProgress[]
}) {
  if (subagents.length === 0) return null
  return (
    <Card size="sm" className="alook-work-tray-unfold gap-1 border border-border/75 bg-card py-1.5 ring-0 shadow-(--e1)">
      <CardContent data-testid="work-live-subagents" className="flex min-w-0 flex-col gap-0.5 px-3">
        {subagents.map((sub) => (
          <div
            key={sub.id}
            data-testid={`work-subagent-${sub.id}`}
            className="flex h-6 min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
          >
            <span className="flex size-3.5 shrink-0 items-center justify-center">
              {sub.status === "running" ? (
                <WorkRunningBars size="sm" />
              ) : sub.status === "error" ? (
                <AlertCircle className="size-3.5 text-destructive" aria-label="Subagent error" />
              ) : (
                <Check className="size-3 text-(--status-online)" aria-label="Subagent completed" />
              )}
            </span>
            <span className={cn("shrink-0 whitespace-nowrap font-medium text-foreground/90", sub.status === "error" && "text-destructive")}>
              {sub.label}
            </span>
            {sub.detail && (
              <span className="min-w-0 truncate text-muted-foreground/80">{sub.detail}</span>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  )
})

export const WorkFooterTrays = memo(function WorkFooterTrays({
  channelId,
  isActive,
  isWaitingInput,
  activeTurnId,
  queuedPrompts,
  removingQueueIds,
  threadPendingInput,
  threadSubagents,
  respondingPendingInput,
  machineOnline,
  onRemoveQueuedPrompt,
  onRespondPendingInput,
}: {
  channelId: string
  isActive: boolean
  isWaitingInput: boolean
  activeTurnId: string | null
  queuedPrompts: readonly WorkQueuedPrompt[]
  removingQueueIds: ReadonlySet<string>
  threadPendingInput: WorkPendingInput | null | undefined
  threadSubagents: readonly WorkSubagentProgress[] | undefined
  respondingPendingInput: boolean
  machineOnline: boolean
  onRemoveQueuedPrompt: (queueId: string) => void
  onRespondPendingInput: (payload: WorkPendingInputResponse) => Promise<void>
}) {
  const [queuedExpanded, setQueuedExpanded] = useState(false)
  const [subagentsExpanded, setSubagentsExpanded] = useState(false)
  const liveTurnId = useWorkLiveTurnId(channelId)
  const liveTerminalId = useWorkLiveTurnTerminalId(channelId)
  const livePendingInput = useWorkLiveTurnPendingInput(channelId)
  const liveSubagents = useWorkLiveTurnSubagents(channelId)
  const liveMatches = Boolean(liveTurnId && (!activeTurnId || liveTurnId === activeTurnId))

  const activePendingInput = isWaitingInput
    ? ((liveMatches ? livePendingInput : null) ?? threadPendingInput ?? null)
    : null
  const showSubagents = (isActive || liveMatches) && !(liveMatches && liveTerminalId === liveTurnId)
  const subagents = showSubagents
    ? ((liveMatches ? liveSubagents : undefined) ?? threadSubagents ?? EMPTY_SUBAGENTS)
    : EMPTY_SUBAGENTS

  const hasQueued = queuedPrompts.length > 0
  const hasSubagents = subagents.length > 0
  if (!hasQueued && !activePendingInput && !hasSubagents) {
    return null
  }

  const runningSubagentsCount = subagents.filter((sub) => sub.status === "running").length
  const failedSubagentsCount = subagents.filter((sub) => sub.status === "error").length
  const subagentSummary =
    runningSubagentsCount > 0
      ? `${subagents.length} ${subagents.length === 1 ? "subagent" : "subagents"} · ${runningSubagentsCount} running`
      : failedSubagentsCount > 0
        ? `${subagents.length} ${subagents.length === 1 ? "subagent" : "subagents"} · ${failedSubagentsCount} failed`
        : `${subagents.length} ${subagents.length === 1 ? "subagent" : "subagents"} done`
  const mobileSubagentSummary =
    runningSubagentsCount > 0
      ? `${subagents.length} ${subagents.length === 1 ? "agent" : "agents"} · ${runningSubagentsCount} running`
      : failedSubagentsCount > 0
        ? `${subagents.length} ${subagents.length === 1 ? "agent" : "agents"} · ${failedSubagentsCount} failed`
        : `${subagents.length} ${subagents.length === 1 ? "agent" : "agents"} done`

  const hasScrollableTrays = Boolean(
    activePendingInput
    || (hasQueued && queuedExpanded)
    || (hasSubagents && subagentsExpanded),
  )

  return (
    <>
      {hasScrollableTrays && (
        <ScrollAreaRoot data-slot="work-footer-trays" className="pointer-events-auto min-w-0">
          <ScrollAreaViewport
            data-testid="work-footer-trays-viewport"
            className="max-h-[42vh] overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4"
          >
            <ScrollAreaContent className="flex min-w-0 flex-col">
              {hasQueued && queuedExpanded && (
                <div className="pb-1.5 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end)">
                  <WorkQueuedPromptsList
                    prompts={queuedPrompts}
                    removingIds={removingQueueIds}
                    onRemove={onRemoveQueuedPrompt}
                  />
                </div>
              )}
              {hasSubagents && subagentsExpanded && (
                <div className="pb-1.5 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end)">
                  <WorkSubagentsStrip subagents={subagents} />
                </div>
              )}
              {activePendingInput && (
                <WorkPendingInputCard
                  key={activePendingInput.requestId}
                  pendingInput={activePendingInput}
                  submitting={respondingPendingInput}
                  disabled={!machineOnline}
                  disabledHint={!machineOnline ? "Machine offline" : undefined}
                  onRespond={onRespondPendingInput}
                />
              )}
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar orientation="vertical" />
        </ScrollAreaRoot>
      )}
      {(hasSubagents || hasQueued) && (
        <div
          data-slot="work-footer-tray-chips"
          className="pointer-events-none flex min-w-0 flex-wrap items-center gap-1.5 pb-1.5 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end)"
        >
          {hasSubagents && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-expanded={subagentsExpanded}
              data-testid="work-subagents-toggle"
              onClick={() => setSubagentsExpanded((prev) => !prev)}
              className="pointer-events-auto h-8 min-h-8 gap-1 bg-card px-2 text-xs font-medium text-muted-foreground shadow-(--e1) hover:text-foreground sm:h-7 sm:min-h-0 sm:gap-1.5 sm:px-2.5 dark:bg-card"
            >
              <span className="flex size-3.5 shrink-0 items-center justify-center">
                {runningSubagentsCount > 0 ? (
                  <WorkRunningBars size="sm" />
                ) : failedSubagentsCount > 0 ? (
                  <AlertCircle className="size-3.5 text-destructive" aria-hidden="true" />
                ) : (
                  <Check className="size-3 text-(--status-online)" aria-hidden="true" />
                )}
              </span>
              <span className="font-mono tabular-nums sm:hidden">{mobileSubagentSummary}</span>
              <span className="hidden font-mono tabular-nums sm:inline">{subagentSummary}</span>
              <ChevronDown
                className={cn(
                  "size-3 shrink-0 transition-transform duration-180 ease-continuity motion-reduce:transition-none",
                  subagentsExpanded && "rotate-180",
                )}
                aria-hidden="true"
              />
            </Button>
          )}
          {hasQueued && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              aria-expanded={queuedExpanded}
              data-testid="work-queued-toggle"
              onClick={() => setQueuedExpanded((prev) => !prev)}
              className="pointer-events-auto h-8 min-h-8 gap-1 bg-card px-2 text-xs font-medium text-muted-foreground shadow-(--e1) hover:text-foreground sm:h-7 sm:min-h-0 sm:gap-1.5 sm:px-2.5 dark:bg-card"
            >
              <ListOrdered className="size-3.5 shrink-0" aria-hidden="true" />
              <span>Queued</span>
              <span aria-hidden="true" className="opacity-45">·</span>
              <span className="font-mono tabular-nums">{queuedPrompts.length}</span>
              <ChevronDown
                className={cn(
                  "size-3 shrink-0 transition-transform duration-180 ease-continuity motion-reduce:transition-none",
                  queuedExpanded && "rotate-180",
                )}
                aria-hidden="true"
              />
            </Button>
          )}
        </div>
      )}
    </>
  )
})

function WorkTurnRow({
  avatar,
  actions = null,
  rowClassName,
  children,
}: {
  avatar: ReactNode
  actions?: ReactNode
  rowClassName?: string
  children: ReactNode
}) {
  return (
    <div className={cn("relative -mx-2 -my-1 flex gap-2 rounded-md px-2 py-1", rowClassName)}>
      <MessageCellLayout renderer="current" slots={{ ...EMPTY_CELL_SLOTS, actions, avatar }}>
        {children}
      </MessageCellLayout>
    </div>
  )
}

function WorkTurnCopyActionBar({
  copyText,
  testId,
}: {
  copyText: string
  testId: string
}) {
  if (!copyText) return null
  return (
    <div
      data-message-controls=""
      className="pointer-events-none absolute -top-2 right-2 z-20 flex translate-y-0.5 items-center gap-1 rounded-lg border border-border/60 bg-card px-1.5 py-1 opacity-0 shadow-(--e1) transition delay-100 duration-150 ease-out motion-reduce:transition-none group-hover/work-turn:pointer-events-auto group-hover/work-turn:translate-y-0 group-hover/work-turn:opacity-100 group-hover/work-turn:delay-0 group-focus-within/work-turn:pointer-events-auto group-focus-within/work-turn:translate-y-0 group-focus-within/work-turn:opacity-100 group-focus-within/work-turn:delay-0 pointer-coarse:pointer-events-auto pointer-coarse:translate-y-0 pointer-coarse:opacity-100"
    >
      <IconButton
        variant="ghost"
        size="icon-sm"
        data-testid={testId}
        onClick={() => {
          void navigator.clipboard?.writeText(copyText)
          toast("Copied to clipboard")
        }}
        className="grid size-7 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
        tooltip="Copy text"
      >
        <Copy className="size-4" />
      </IconButton>
    </div>
  )
}

function useWorkTurnBlockActions(
  messageId: string,
  onQuoteBlock?: (messageId: string, block: BlockQuotePayload) => void,
): MessageBlockActionsContextValue {
  const selectMode = useContext(MessageListSelectModeContext)
  return useMemo<MessageBlockActionsContextValue>(() => ({
    enabled: true,
    messageId,
    ...(!selectMode && onQuoteBlock ? { onQuoteBlock: (block) => onQuoteBlock(messageId, block) } : {}),
  }), [messageId, onQuoteBlock, selectMode])
}

function WorkLiveAvatar({ runtime, loading = false }: { runtime: string; loading?: boolean }) {
  return (
    <div
      data-slot="work-live-avatar"
      data-loading={loading ? "true" : undefined}
      className={cn(
        "relative grid size-10 shrink-0 place-items-center self-start rounded-xl bg-secondary text-foreground transition-transform active:translate-y-0.5",
        loading && "alook-work-avatar-loading",
      )}
    >
      {loading && (
        <>
          <span
            aria-hidden="true"
            data-slot="work-avatar-loading-ring"
            className="alook-work-avatar-ring pointer-events-none absolute inset-0"
          />
          <span
            aria-hidden="true"
            data-slot="work-avatar-loading-halo"
            className="alook-work-avatar-halo pointer-events-none absolute -inset-px"
          />
        </>
      )}
      <span
        className={cn(
          "relative z-10 grid place-items-center",
          loading && "alook-work-avatar-icon",
        )}
      >
        <ProviderLogo provider={runtime} className="size-5" />
      </span>
    </div>
  )
}

export const WorkPendingTerminalTurnRow = memo(function WorkPendingTerminalTurnRow({
  turn,
  thread,
  isMobile: _isMobile,
  onQuoteBlock,
  onOpenProfile,
  onRetryFailed,
  retryDisabled = false,
  retryDisabledReason,
}: {
  turn: WorkLiveTurnState
  thread: WorkThreadSummary
  isMobile: boolean
  onQuoteBlock?: (messageId: string, block: BlockQuotePayload) => void
  onOpenProfile?: OpenProfile
  onRetryFailed?: () => void
  retryDisabled?: boolean
  retryDisabledReason?: string
}) {
  const rowMessageId = `live:${turn.turnId}`
  const blockActions = useWorkTurnBlockActions(rowMessageId, onQuoteBlock)
  if (!turn.terminal) return null
  const workMeta = formatWorkTurnMetadata(thread.model, thread.effort)
  const turnDurationMs = turn.terminal.durationMs ?? Math.max(0, turn.terminal.finishedAtMs - turn.startedAtMs)
  const copyText = formatWorkTurnCopyText(turn.blocks, turn.terminal.finalText)
  return (
    <div
      data-msg-id={rowMessageId}
      data-testid={`work-pending-terminal-${turn.turnId}`}
      data-terminal={turn.terminal.status}
      className="flow-root pt-4 pb-0"
    >
      <WorkTurnRow
        rowClassName="group/work-turn transition-colors hover:bg-accent/40"
        actions={
          <WorkTurnCopyActionBar
            copyText={copyText}
            testId={`work-pending-copy-${turn.turnId}`}
          />
        }
        avatar={<WorkLiveAvatar runtime={thread.runtime} />}
      >
        <div data-slot="work-turn-header" className="relative flex h-6 min-w-0 items-center gap-2">
          <MessageAuthorLine
            authorName={compactRuntimeLabel(thread.runtime)}
            color="var(--foreground)"
            metadata={workMeta.label}
            metadataTitle={workMeta.title}
            variant="message"
          />
        </div>
        <MessageBlockActionsContext value={blockActions}>
          <WorkTurnBlocks
            messageId={rowMessageId}
            onOpenProfile={onOpenProfile}
            perspective="recipient"
            blocks={turn.blocks}
            fallbackText={turn.terminal.finalText}
            status={turn.terminal.status}
            error={turn.terminal.error}
            durationMs={turnDurationMs}
            workspaceCwd={thread.cwd}
            streaming={false}
            onRetry={turn.terminal.status === "failed" ? onRetryFailed : undefined}
            retryDisabled={retryDisabled}
            retryDisabledReason={retryDisabledReason}
          />
        </MessageBlockActionsContext>
      </WorkTurnRow>
    </div>
  )
})

const SILENT_EXIT_MOTION_MS = 230

export const WorkLiveTurnRow = memo(function WorkLiveTurnRow({
  channelId,
  thread,
  persistedTurnIds,
  isMobile: _isMobile,
  onQuoteBlock,
  onOpenProfile,
  onRetryFailed,
  retryDisabled = false,
  retryDisabledReason,
}: {
  channelId: string
  thread: WorkThreadSummary
  persistedTurnIds?: ReadonlySet<string>
  isMobile: boolean
  onQuoteBlock?: (messageId: string, block: BlockQuotePayload) => void
  onOpenProfile?: OpenProfile
  onRetryFailed?: () => void
  retryDisabled?: boolean
  retryDisabledReason?: string
}) {
  const liveTurn = useWorkLiveTurn(channelId)
  const isActive = isWorkThreadActiveStatus(thread.status)
  const isWaitingInput = thread.status === "waiting_input"
  const activePersisted = Boolean(thread.activeTurnId && persistedTurnIds?.has(thread.activeTurnId))
  const livePersisted = Boolean(liveTurn?.turnId && persistedTurnIds?.has(liveTurn.turnId))
  const matching = liveTurn && !livePersisted && (!thread.activeTurnId || liveTurn.turnId === thread.activeTurnId || liveTurn.optimisticPending) ? liveTurn : null
  const showActive = Boolean((isActive && !activePersisted) || matching)
  const activeTurnKey = matching?.turnId ?? thread.activeTurnId ?? "turn"

  // Preserve the last visible live snapshot for 230ms when a turn finishes
  // silently (disappears without a persisted message) so the avatar & thinking
  // row collapses and fades smoothly instead of popping out abruptly.
  type ExitingSnapshot = {
    channelId: string
    turnId: string
    blocks: readonly WorkTurnBlock[]
    startedAtMs: number | null
  }
  const [exiting, setExiting] = useState<ExitingSnapshot | null>(null)
  const lastShownRef = useRef<ExitingSnapshot | null>(null)

  const fallbackStartedMs = Date.parse(thread.updatedAt)
  const liveStartedAtMs = matching?.startedAtMs ?? (Number.isFinite(fallbackStartedMs) ? fallbackStartedMs : null)

  useEffect(() => {
    if (showActive) {
      if (matching?.optimisticPending || matching?.terminal?.status === "failed") {
        lastShownRef.current = null
      } else {
        lastShownRef.current = {
          channelId,
          turnId: activeTurnKey,
          blocks: matching?.blocks ?? EMPTY_BLOCKS,
          startedAtMs: liveStartedAtMs,
        }
      }
      setExiting((prev) => (prev ? null : prev))
      return
    }
    const prev = lastShownRef.current
    lastShownRef.current = null
    if (!prev || prev.channelId !== channelId || persistedTurnIds?.has(prev.turnId)) {
      setExiting((curr) => (curr ? null : curr))
      return
    }
    setExiting(prev)
    const timer = setTimeout(() => {
      setExiting((curr) => (curr === prev ? null : curr))
    }, SILENT_EXIT_MOTION_MS)
    return () => clearTimeout(timer)
  }, [activeTurnKey, channelId, liveStartedAtMs, matching?.blocks, matching?.optimisticPending, matching?.terminal?.status, persistedTurnIds, showActive])

  const activeExiting = !showActive && exiting && exiting.channelId === channelId ? exiting : null
  const isExiting = Boolean(activeExiting)
  const terminal = showActive ? (matching?.terminal ?? null) : null
  const isLiveRunning = Boolean(showActive && !terminal)
  const startedAtMs = activeExiting ? activeExiting.startedAtMs : liveStartedAtMs
  const rowMessageId = `live:${activeExiting?.turnId ?? activeTurnKey}`
  const blockActions = useWorkTurnBlockActions(rowMessageId, onQuoteBlock)
  if (!showActive && !activeExiting) return null
  const effectivePhase = matching?.sessionPhase ?? thread.sessionPhase
  const phaseLabel = formatWorkSessionPhase(effectivePhase, thread.status)
  const blocks = activeExiting ? activeExiting.blocks : (matching?.blocks ?? EMPTY_BLOCKS)
  const hasVisibleContent =
    blocks.some((b) => b.kind !== "text" || b.text.trim().length > 0)
    || Boolean(terminal?.finalText)
  const isWaitingForContent = Boolean(isLiveRunning && !isWaitingInput && !hasVisibleContent)
  const terminalDurationMs = terminal
    ? (terminal.durationMs ?? (startedAtMs !== null ? Math.max(0, terminal.finishedAtMs - startedAtMs) : undefined))
    : undefined
  const terminalCopyText = terminal ? formatWorkTurnCopyText(blocks, terminal.finalText) : ""

  const workMeta = formatWorkTurnMetadata(thread.model, thread.effort)

  return (
    <div
      data-msg-id={rowMessageId}
      data-testid="work-live-turn"
      data-terminal={terminal ? terminal.status : undefined}
      data-exiting={isExiting ? "true" : undefined}
      className={cn("alook-work-turn-shell", !isExiting && "alook-work-turn-enter")}
    >
      <div className="min-h-0 overflow-hidden">
        <div className="flow-root pt-4 pb-0">
          <WorkTurnRow
            rowClassName={cn("group/work-turn transition-colors", terminal && "hover:bg-accent/40")}
            actions={terminal && !isExiting ? (
              <WorkTurnCopyActionBar
                copyText={terminalCopyText}
                testId={`work-live-copy-${matching?.turnId ?? thread.activeTurnId ?? "turn"}`}
              />
            ) : null}
            avatar={<WorkLiveAvatar runtime={thread.runtime} loading={isWaitingForContent} />}
          >
              <div data-slot="work-turn-header" className="relative flex h-6 min-w-0 items-center gap-2">
                <MessageAuthorLine
                  authorName={compactRuntimeLabel(thread.runtime)}
                  color="var(--foreground)"
                  metadata={workMeta.label}
                  metadataTitle={workMeta.title}
                  variant="message"
                />
                {!terminal && !isExiting && (
              <span
                data-testid="work-live-status"
                data-state={isWaitingInput ? "waiting_input" : "working"}
                className={cn(
                  "inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full px-2 font-sans text-xs font-medium leading-none whitespace-nowrap select-none",
                  isWaitingInput
                    ? "bg-warning/15 text-warning"
                    : "bg-muted/75 text-foreground/80 dark:bg-muted/65",
                )}
              >
                {isWaitingInput ? (
                  <CircleHelp className="size-3 shrink-0" aria-hidden="true" />
                ) : (
                  <WorkRunningBars size="sm" tone="muted" align="center" className="h-2.5" />
                )}
                <span className="inline-flex items-center gap-1 leading-none">
                  <span data-slot="work-live-status-label" className="leading-none">{phaseLabel}</span>
                  {" "}
                  <span
                    data-slot="work-live-status-elapsed"
                    className={cn(
                      "leading-none font-normal tabular-nums",
                      isWaitingInput ? "text-warning/85" : "text-muted-foreground",
                    )}
                  >
                    <WorkElapsedText startedAtMs={startedAtMs} active={isLiveRunning} />
                  </span>
                </span>
              </span>
            )}
          </div>
          <MessageBlockActionsContext value={blockActions}>
            <WorkTurnBlocks
              messageId={rowMessageId}
              onOpenProfile={onOpenProfile}
              perspective="recipient"
              blocks={blocks}
              fallbackText={terminal?.finalText}
              status={terminal?.status}
              error={terminal?.error}
              durationMs={terminalDurationMs}
              startedAtMs={startedAtMs}
              workspaceCwd={thread.cwd}
              streaming={!terminal && !isExiting && (isActive || Boolean(matching)) && !isWaitingInput}
              onRetry={terminal?.status === "failed" && !isActive ? onRetryFailed : undefined}
              retryDisabled={retryDisabled}
              retryDisabledReason={retryDisabledReason}
            />
          </MessageBlockActionsContext>
          </WorkTurnRow>
        </div>
      </div>
    </div>
  )
})

export const WorkThreadFooterBanners = memo(function WorkThreadFooterBanners({
  showOfflineBanner,
  showReconnectingBanner,
  showThreadError,
  machineDisplayName,
  lastError,
  hasRetryablePrompt,
  retryDisabled,
  retryDisabledReason,
  onRetryFailedTurn,
}: {
  showOfflineBanner: boolean
  showReconnectingBanner: boolean
  showThreadError: boolean
  machineDisplayName: string
  lastError: string | null | undefined
  hasRetryablePrompt: boolean
  retryDisabled: boolean
  retryDisabledReason: string | undefined
  onRetryFailedTurn: () => void
}) {
  return (
    <>
      {(showOfflineBanner || showReconnectingBanner) && (
        <div className="pointer-events-none pb-1.5">
          <div
            role="status"
            data-testid="work-connection-banner"
            className="pointer-events-auto ml-(--community-composer-inline-start) mr-(--community-composer-inline-end) flex items-start gap-2 rounded-lg border border-warning/40 bg-card px-3 py-1.5 text-xs text-warning shadow-(--e1) sm:items-center"
          >
            {showOfflineBanner ? (
              <>
                <WifiOff className="mt-0.5 size-3.5 shrink-0 sm:mt-0" aria-hidden="true" />
                <span className="min-w-0 wrap-break-word sm:truncate">
                  {machineDisplayName} is offline — live session preserved until reconnect
                </span>
              </>
            ) : (
              <>
                <RefreshCw className="mt-0.5 size-3.5 shrink-0 animate-spin motion-reduce:animate-none sm:mt-0" aria-hidden="true" />
                <span className="min-w-0 wrap-break-word sm:truncate">Reconnecting to live session…</span>
              </>
            )}
          </div>
        </div>
      )}
      {showThreadError && (
        <div className="pointer-events-none pb-1.5">
          <div
            role="alert"
            data-testid="work-thread-error-banner"
            className="pointer-events-auto ml-(--community-composer-inline-start) mr-(--community-composer-inline-end) flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border/75 bg-card px-3 py-2.5 text-xs text-card-foreground shadow-(--e1)"
          >
            <div className="flex min-w-0 flex-1 items-start gap-2">
              <span
                aria-hidden="true"
                className="grid size-5 shrink-0 place-items-center rounded-md bg-destructive/10 text-destructive"
              >
                <AlertCircle className="size-3" />
              </span>
              <span className="min-w-0 pt-0.5 leading-snug wrap-anywhere text-foreground/90">{lastError}</span>
            </div>
            {hasRetryablePrompt && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={retryDisabled}
                title={retryDisabled ? (retryDisabledReason ?? "Machine offline") : "Retry last prompt"}
                data-testid="work-turn-retry-button"
                onClick={onRetryFailedTurn}
                className="min-h-8 shrink-0 gap-1 px-2.5 text-xs sm:min-h-7"
              >
                <RotateCcw className="size-3" aria-hidden="true" />
                <span>Retry</span>
              </Button>
            )}
          </div>
        </div>
      )}
    </>
  )
})

export function WorkDraftOptimisticStream({
  author,
  content,
  attachmentNames,
  createdAt,
  runtime,
  model,
  effort,
}: {
  author: { id: string; name?: string | null; avatar?: string | null }
  content: string
  attachmentNames: readonly string[]
  createdAt: string
  runtime: string
  model: string | null
  effort: string | null
}) {
  const workMeta = formatWorkTurnMetadata(model, effort)
  return (
    <div data-testid="work-draft-optimistic-stream" className="flex flex-col pb-6">
      <div data-testid="work-draft-optimistic-user-message" className="flow-root pt-4 pb-0">
        <WorkTurnRow
          avatar={
            <div className="shrink-0 self-start">
              <Avatar label={author.avatar ?? author.name ?? "Y"} seed={author.id} size={40} />
            </div>
          }
        >
          <div className="relative flex min-w-0 items-baseline gap-2">
            <MessageAuthorLine
              authorName={author.name || "You"}
              color="var(--foreground)"
              variant="message"
              timestamp={formatMessageTime(createdAt)}
              timestampProps={{ dateTime: createdAt }}
            />
          </div>
          <div className="min-w-0">
            {content && <MessageBody text={content} authorId={author.id} perspective="sender" />}
            {attachmentNames.length > 0 && (
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {attachmentNames.map((name, idx) => (
                  <span
                    key={`${name}-${idx}`}
                    className="inline-flex max-w-56 items-center truncate rounded-md border border-border/60 bg-muted/60 px-2 py-0.5 font-mono text-xs text-muted-foreground"
                  >
                    {name}
                  </span>
                ))}
              </div>
            )}
          </div>
        </WorkTurnRow>
      </div>
      <div data-testid="work-draft-optimistic-live-turn" className="alook-work-turn-enter flow-root pt-4 pb-0">
        <WorkTurnRow avatar={<WorkLiveAvatar runtime={runtime} loading />}>
          <div data-slot="work-turn-header" className="relative flex h-6 min-w-0 items-center gap-2">
            <MessageAuthorLine
              authorName={compactRuntimeLabel(runtime)}
              color="var(--foreground)"
              metadata={workMeta.label}
              metadataTitle={workMeta.title}
              variant="message"
            />
            <span
              data-testid="work-live-status"
              data-state="working"
              className="inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full bg-muted/75 px-2 font-sans text-xs font-medium leading-none whitespace-nowrap text-foreground/80 select-none dark:bg-muted/65"
            >
              <WorkRunningBars size="sm" tone="muted" align="center" className="h-2.5" />
              <span data-slot="work-live-status-label" className="leading-none">Reading</span>
            </span>
          </div>
        </WorkTurnRow>
      </div>
    </div>
  )
}
