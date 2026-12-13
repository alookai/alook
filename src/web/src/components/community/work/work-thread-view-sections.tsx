"use client"

import { memo, useState, type RefObject } from "react"
import { useSelector } from "@tanstack/react-store"
import type {
  WorkPendingInput,
  WorkQueuedPrompt,
  WorkSubagentProgress,
  WorkThreadSummary,
  WorkTurnBlock,
} from "@alook/shared"
import { ListOrdered } from "lucide-react"
import { AlertCircle, Check, ChevronDown, CircleHelp } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Composer, type ComposerHandle, type ComposerSendMeta, type SendAttachment } from "@/components/community/messages/composer/composer"
import { MessageCellLayout } from "@/components/community/messages/markdown/renderers/message-cell-layout"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { useWorkElapsedNow, useWorkLiveSnapshot } from "@/hooks/community/use-work-threads"
import { compactRuntimeLabel, formatWorkTurnMetadata } from "@/lib/community/bots/runtime-label"
import type { ReplyTarget } from "@/lib/community/models/message"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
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
const EMPTY_COMPOSER_MEMBERS: never[] = []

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

export const WorkThreadComposer = memo(function WorkThreadComposer({
  composerRef,
  channelId,
  isWaitingInput,
  activeTurnId,
  threadPendingInput,
  basePlaceholder,
  replyTo,
  onCancelReply,
  autoFocus,
  deferEditorMount,
  onDeferredSubmit,
}: {
  composerRef: RefObject<ComposerHandle | null>
  channelId: string
  isWaitingInput: boolean
  activeTurnId: string | null
  threadPendingInput: WorkPendingInput | null | undefined
  basePlaceholder: string
  replyTo: ReplyTarget | null
  onCancelReply: () => void
  autoFocus: boolean
  deferEditorMount: boolean
  onDeferredSubmit: (
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: "everyone",
    meta?: ComposerSendMeta,
  ) => Promise<void>
}) {
  const pendingInputPlaceholder = useSelector(workStreamStore, (state) => {
    if (!isWaitingInput) return null
    const live = state.get(channelId)
    const liveMatches = Boolean(live?.turnId && (!activeTurnId || live.turnId === activeTurnId))
    const active = (liveMatches ? live?.pendingInput : null) ?? threadPendingInput ?? null
    return formatPendingInputPlaceholder(active)
  })

  return (
    <Composer
      ref={composerRef}
      channel={channelId}
      context="dm"
      members={EMPTY_COMPOSER_MEMBERS}
      sendContract="deferred"
      hideAttach={isWaitingInput}
      hideEmoji={true}
      replyingTo={replyTo ?? undefined}
      onCancelReply={onCancelReply}
      autoFocus={autoFocus}
      deferEditorMount={deferEditorMount}
      draftKey={`work-thread/${channelId}`}
      placeholder={pendingInputPlaceholder ?? basePlaceholder}
      onDeferredSubmit={onDeferredSubmit}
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
              className="pointer-events-auto h-11 min-h-11 gap-1 bg-card px-2 text-xs font-medium text-muted-foreground shadow-(--e1) hover:text-foreground sm:h-7 sm:min-h-0 sm:gap-1.5 sm:px-2.5 dark:bg-card"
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
              className="pointer-events-auto h-11 min-h-11 gap-1 bg-card px-2 text-xs font-medium text-muted-foreground shadow-(--e1) hover:text-foreground sm:h-7 sm:min-h-0 sm:gap-1.5 sm:px-2.5 dark:bg-card"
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

export const WorkPendingTerminalTurnRow = memo(function WorkPendingTerminalTurnRow({
  turn,
  thread,
  isMobile,
  onRetryFailed,
  retryDisabled = false,
  retryDisabledReason,
}: {
  turn: WorkLiveTurnState
  thread: WorkThreadSummary
  isMobile: boolean
  onRetryFailed?: () => void
  retryDisabled?: boolean
  retryDisabledReason?: string
}) {
  if (!turn.terminal) return null
  const workMeta = formatWorkTurnMetadata(thread.model, thread.effort)
  return (
    <div
      data-testid={`work-pending-terminal-${turn.turnId}`}
      data-terminal={turn.terminal.status}
      className="py-2"
    >
      <MessageCellLayout
        renderer="current"
        slots={{
          actions: null, reply: null, selection: null, footer: null, header: null, content: null,
          avatar: (
            <div className={cn("grid shrink-0 place-items-center self-start bg-secondary text-foreground", isMobile ? "size-8 rounded-lg" : "size-10 rounded-xl")}>
              <ProviderLogo provider={thread.runtime} className={isMobile ? "size-4" : "size-5"} />
            </div>
          ),
        }}
      >
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <MessageAuthorLine
            authorName={compactRuntimeLabel(thread.runtime)}
            metadata={workMeta.label}
            metadataTitle={workMeta.title}
            variant={isMobile ? "compact" : "message"}
          />
        </div>
        <WorkTurnBlocks
          messageId={`live:${turn.turnId}`}
          blocks={turn.blocks}
          fallbackText={turn.terminal.finalText}
          status={turn.terminal.status}
          error={turn.terminal.error}
          streaming={false}
          onRetry={turn.terminal.status === "failed" ? onRetryFailed : undefined}
          retryDisabled={retryDisabled}
          retryDisabledReason={retryDisabledReason}
        />
      </MessageCellLayout>
    </div>
  )
})

export const WorkLiveTurnRow = memo(function WorkLiveTurnRow({
  channelId,
  thread,
  isMobile,
  onRetryFailed,
  retryDisabled = false,
  retryDisabledReason,
}: {
  channelId: string
  thread: WorkThreadSummary
  isMobile: boolean
  onRetryFailed?: () => void
  retryDisabled?: boolean
  retryDisabledReason?: string
}) {
  const liveTurn = useWorkLiveTurn(channelId)
  const isActive = isWorkThreadActiveStatus(thread.status)
  const isWaitingInput = thread.status === "waiting_input"
  const matching = liveTurn && (!thread.activeTurnId || liveTurn.turnId === thread.activeTurnId) ? liveTurn : null
  const terminal = matching?.terminal ?? null
  const isLiveRunning = Boolean(!terminal && (isActive || matching))
  const fallbackStartedMs = Date.parse(thread.updatedAt)
  const startedAtMs = matching?.startedAtMs ?? (Number.isFinite(fallbackStartedMs) ? fallbackStartedMs : null)
  if (!isActive && !matching) return null
  const effectivePhase = matching?.sessionPhase ?? thread.sessionPhase
  const phaseLabel = formatWorkSessionPhase(effectivePhase, thread.status)
  const streamingFooterLabel =
    isWaitingInput
      ? "Waiting for input"
      : effectivePhase === "starting" || effectivePhase === "compacting"
        ? phaseLabel
        : undefined

  const workMeta = formatWorkTurnMetadata(thread.model, thread.effort)

  return (
    <div data-testid="work-live-turn" data-terminal={terminal ? terminal.status : undefined} className="py-2">
      <MessageCellLayout
        renderer="current"
        slots={{
          actions: null, reply: null, selection: null, footer: null, header: null, content: null,
          avatar: (
            <div className={cn("grid shrink-0 place-items-center self-start bg-secondary text-foreground", isMobile ? "size-8 rounded-lg" : "size-10 rounded-xl")}>
              <ProviderLogo provider={thread.runtime} className={isMobile ? "size-4" : "size-5"} />
            </div>
          ),
        }}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <MessageAuthorLine
            authorName={compactRuntimeLabel(thread.runtime)}
            metadata={workMeta.label}
            metadataTitle={workMeta.title}
            variant={isMobile ? "compact" : "message"}
          />
          {!terminal && (
            <span
              data-testid="work-live-status"
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 font-mono text-xs font-medium",
                isWaitingInput ? "text-warning" : "text-(--status-online)",
              )}
            >
              {isWaitingInput ? (
                <CircleHelp className="size-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <WorkRunningBars size="sm" />
              )}
              <span>{phaseLabel} · <WorkElapsedText startedAtMs={startedAtMs} active={isLiveRunning} /></span>
            </span>
          )}
        </div>
        <WorkTurnBlocks
          messageId={`live:${matching?.turnId ?? thread.activeTurnId ?? "turn"}`}
          blocks={matching?.blocks ?? EMPTY_BLOCKS}
          fallbackText={terminal?.finalText}
          status={terminal?.status}
          error={terminal?.error}
          streaming={!terminal && isActive && !isWaitingInput}
          phaseLabel={!terminal ? streamingFooterLabel : undefined}
          onRetry={terminal?.status === "failed" && !isActive ? onRetryFailed : undefined}
          retryDisabled={retryDisabled}
          retryDisabledReason={retryDisabledReason}
        />
      </MessageCellLayout>
    </div>
  )
})
