"use client"

import { memo, useMemo, useRef, useState } from "react"
import type { WorkToolCallBlock, WorkTurnBlock, WorkTurnTerminalStatus } from "@alook/shared"
import { SquareSlash, Wrench } from "lucide-react"
import { AlertCircle, Brain, Check, ChevronRight, FileText, Pencil, RotateCcw, Search, Terminal } from "@/components/icons/lucide"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useWorkElapsedNow } from "@/hooks/community/use-work-threads"
import { useWorkTraceFollowLive } from "@/hooks/community/use-work-trace-follow-live"
import { useExpandRevealMotion } from "@/hooks/use-surface-continuity-motion"
import type { Attachment } from "@/lib/community/models/message"
import {
  extractLiveThoughtLine,
  formatLiveToolStatus,
  formatToolDisplayTarget,
  formatTurnDuration,
  groupWorkTraceBlocks,
  partitionTurnBlocks,
} from "@/lib/community/work/work-turn-presentation"
import { FLIGHT_EASE } from "@/lib/motion/lightbox-flight"
import { cn } from "@/lib/utils"
import { WorkRunningBars } from "./work-running-bars"
import { useWorkTurnRetry } from "./work-turn-retry-context"

const MUTED_ROW_BTN = "flex min-h-7 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-5 sm:min-h-0 sm:py-0"

function hasActiveTextSelection(): boolean {
  return typeof window !== "undefined" && Boolean(window.getSelection()?.toString().trim())
}

function toolActionVerb(category: WorkToolCallBlock["category"], isRunning: boolean, fallbackName: string): string {
  if (category === "edit") return isRunning ? "Editing" : "Edited"
  if (category === "command") return isRunning ? "Running" : "Ran"
  if (category === "read") return isRunning ? "Reading" : "Read"
  if (category === "search") return isRunning ? "Searching" : "Searched"
  return fallbackName
}

function toolCategoryIcon(category: WorkToolCallBlock["category"]) {
  if (category === "edit") return Pencil
  if (category === "command") return Terminal
  if (category === "read") return FileText
  if (category === "search") return Search
  return Wrench
}

function summarizeWorkTrace(workBlocks: readonly WorkTurnBlock[]) {
  let toolCount = 0
  let lastRunningTool: WorkToolCallBlock | null = null
  const failedToolCalls: WorkToolCallBlock[] = []

  for (const block of workBlocks) {
    if (block.kind !== "tool_call") continue
    toolCount += 1
    if (block.status === "running") lastRunningTool = block
    if (block.status === "error") failedToolCalls.push(block)
  }

  return {
    toolCount,
    failedToolCalls,
    lastRunningTool,
    hasRunningTool: lastRunningTool !== null,
    lastBlock: workBlocks.at(-1) ?? null,
  }
}

const ToolCallRow = memo(function ToolCallRow({
  block,
  workspaceCwd,
}: {
  block: WorkToolCallBlock
  workspaceCwd?: string | null
}) {
  const [open, setOpen] = useState(false)
  const [hasOpened, setHasOpened] = useState(false)
  const detailRef = useRef<HTMLDivElement | null>(null)
  const isRunning = block.status === "running"
  const isError = block.status === "error"
  const hasDetail = Boolean(block.diff?.preview || block.outputPreview || (block.category === "command" && block.target))
  useExpandRevealMotion({ ref: detailRef, open: open && hasDetail, durationMs: 180, easing: FLIGHT_EASE })
  const Icon = toolCategoryIcon(block.category)
  const verb = toolActionVerb(block.category, isRunning, block.name)
  const displayTarget = formatToolDisplayTarget(block, workspaceCwd)
  const diffLines = useMemo(
    () => (hasOpened && block.diff?.preview ? block.diff.preview.split("\n") : null),
    [hasOpened, block.diff?.preview],
  )

  return (
    <div data-testid={`work-tool-call-${block.callId}`} className="flex min-w-0 flex-col">
      <button
        type="button"
        disabled={!hasDetail}
        aria-expanded={hasDetail ? open : undefined}
        onClick={() => {
          if (!hasDetail || hasActiveTextSelection()) return
          if (!hasOpened) setHasOpened(true)
          setOpen((v) => !v)
        }}
        className={cn(
          MUTED_ROW_BTN,
          "group/tool -mx-1 w-fit",
          !hasDetail && "cursor-default hover:bg-transparent hover:text-muted-foreground",
        )}
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {isRunning ? <WorkRunningBars size="sm" />
            : isError ? <AlertCircle className="size-3.5 text-destructive" />
            : <Icon className="size-3.5 text-muted-foreground/65" />}
        </span>
        <span className={cn("shrink-0 whitespace-nowrap font-medium", isError ? "text-destructive" : "text-muted-foreground")}>{verb}</span>
        {displayTarget && (
          <span className="min-w-0 truncate font-mono text-muted-foreground/90" title={block.target}>
            {displayTarget}
          </span>
        )}
        {block.category === "edit" && block.diff && (block.diff.added || block.diff.removed) ? (
          <span className="shrink-0 whitespace-nowrap font-mono tabular-nums">
            {Boolean(block.diff.added) && <span className="text-(--status-online)">+{block.diff.added}</span>}{" "}
            {Boolean(block.diff.removed) && <span className="text-destructive">−{block.diff.removed}</span>}
          </span>
        ) : null}
        {block.category === "command" && !isRunning && (
          <span className={cn("inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap", isError ? "text-destructive" : "text-(--status-online)")}>
            {isError ? "Failed" : <Check className="size-3" />}
          </span>
        )}
        {hasDetail && (
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-muted-foreground/65 transition duration-180 ease-continuity motion-reduce:transition-none",
              open
                ? "rotate-90 opacity-100"
                : "opacity-0 group-hover/tool:opacity-100 group-focus-visible/tool:opacity-100 pointer-coarse:opacity-100",
            )}
          />
        )}
      </button>

      {hasOpened && hasDetail && (
        <div
          data-open={open ? "true" : "false"}
          aria-hidden={!open || undefined}
          inert={!open || undefined}
          className="alook-work-expand-grid min-w-0"
        >
          <div className="alook-work-expand-inner">
            <div ref={detailRef} className="mt-1 min-w-0 overflow-hidden rounded-xl border border-border/75 bg-card">
              {diffLines ? (
                <div data-swipe-ignore="" className="min-w-0 overflow-x-auto scrollbar-none py-1 font-mono text-xs leading-5">
                  {diffLines.map((line, idx) => {
                    const isRemove = line.startsWith("-") && !line.startsWith("---")
                    const isAdd = line.startsWith("+") && !line.startsWith("+++")
                    return (
                      <div
                        key={idx}
                        data-diff-line={isRemove ? "remove" : isAdd ? "add" : "context"}
                        className={cn(
                          "px-2.5 py-0.5 whitespace-pre-wrap wrap-break-word",
                          isRemove && "bg-destructive/12 text-destructive dark:bg-destructive/22",
                          isAdd && "bg-(--status-online)/12 text-foreground dark:bg-(--status-online)/20",
                          !isRemove && !isAdd && "text-foreground/75 dark:text-foreground/85",
                        )}
                      >
                        {line}
                      </div>
                    )
                  })}
                </div>
              ) : block.category === "command" ? (
                <div className="min-w-0 space-y-1.5 p-2">
                  {block.target && <div data-slot="command-block" className="min-w-0 font-mono text-xs leading-relaxed"><code className="block whitespace-pre-wrap wrap-break-word">{block.target}</code></div>}
                  {block.outputPreview && (
                    <ScrollArea className="max-h-48 min-w-0 rounded bg-muted/40">
                      <pre className={cn("p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-break-word", isError ? "text-destructive" : "text-muted-foreground")}>{block.outputPreview}</pre>
                    </ScrollArea>
                  )}
                </div>
              ) : block.outputPreview ? (
                <ScrollArea className="max-h-48 min-w-0">
                  <pre className="p-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-break-word text-muted-foreground">{block.outputPreview}</pre>
                </ScrollArea>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

const ToolCallGroupRow = memo(function ToolCallGroupRow({
  category,
  calls,
  label,
  workspaceCwd,
}: {
  category: "read" | "search"
  calls: readonly WorkToolCallBlock[]
  label: string
  workspaceCwd?: string | null
}) {
  const [open, setOpen] = useState(false)
  const [hasOpened, setHasOpened] = useState(false)
  const detailRef = useRef<HTMLDivElement | null>(null)
  const Icon = toolCategoryIcon(category)
  useExpandRevealMotion({ ref: detailRef, open, durationMs: 180, easing: FLIGHT_EASE })

  return (
    <div
      data-slot="work-tool-group"
      data-category={category}
      data-testid={`work-tool-group-${category}-${calls[0]!.callId}`}
      className="flex min-w-0 flex-col"
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          if (hasActiveTextSelection()) return
          if (!hasOpened) setHasOpened(true)
          setOpen((v) => !v)
        }}
        className={cn(MUTED_ROW_BTN, "group/tool -mx-1 w-fit")}
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          <Icon className="size-3.5 text-muted-foreground/65" />
        </span>
        <span className="shrink-0 whitespace-nowrap font-medium text-muted-foreground">{label}</span>
        <ChevronRight
          className={cn(
            "size-3 shrink-0 text-muted-foreground/65 transition duration-180 ease-continuity motion-reduce:transition-none",
            open
              ? "rotate-90 opacity-100"
              : "opacity-0 group-hover/tool:opacity-100 group-focus-visible/tool:opacity-100 pointer-coarse:opacity-100",
          )}
        />
      </button>

      {hasOpened && (
        <div
          data-open={open ? "true" : "false"}
          aria-hidden={!open || undefined}
          inert={!open || undefined}
          className="alook-work-expand-grid min-w-0"
        >
          <div className="alook-work-expand-inner">
            <div ref={detailRef} className="mt-0.5 ml-[6.5px] flex min-w-0 flex-col gap-0.5 border-l border-border/50 pl-3">
              {calls.map((call) => (
                <ToolCallRow key={call.callId} block={call} workspaceCwd={workspaceCwd} />
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

const WorkTurnTraceFold = memo(function WorkTurnTraceFold({
  messageId,
  workBlocks,
  streaming,
  hasFinalText,
  durationMs,
  startedAtMs,
  workspaceCwd,
}: {
  messageId: string
  workBlocks: readonly WorkTurnBlock[]
  streaming: boolean
  hasFinalText: boolean
  durationMs?: number | null
  startedAtMs?: number | null
  workspaceCwd?: string | null
}) {
  const [expanded, setExpanded] = useState(false)
  const [hasExpanded, setHasExpanded] = useState(false)
  const listRef = useRef<HTMLDivElement | null>(null)
  const traceViewportRef = useRef<HTMLDivElement | null>(null)
  const summary = useMemo(() => summarizeWorkTrace(workBlocks), [workBlocks])
  const traceEntries = useMemo(
    () => (hasExpanded ? groupWorkTraceBlocks(workBlocks, workspaceCwd) : null),
    [hasExpanded, workBlocks, workspaceCwd],
  )
  const isWorkActive = streaming && (!hasFinalText || summary.hasRunningTool)
  const needsLiveDuration = streaming && !isWorkActive && durationMs == null && startedAtMs != null
  const liveNowMs = useWorkElapsedNow(needsLiveDuration)
  const effectiveDurationMs =
    durationMs ?? (needsLiveDuration ? Math.max(0, liveNowMs - startedAtMs) : null)
  const formattedDuration = formatTurnDuration(effectiveDurationMs)

  useWorkTraceFollowLive({
    viewportRef: traceViewportRef,
    active: expanded && streaming,
  })

  useExpandRevealMotion({
    ref: listRef,
    open: expanded,
    durationMs: 180,
    easing: FLIGHT_EASE,
  })

  const liveStatus = useMemo(() => {
    if (!isWorkActive) return null
    if (summary.lastRunningTool) {
      return {
        Icon: toolCategoryIcon(summary.lastRunningTool.category),
        label: formatLiveToolStatus(summary.lastRunningTool, workspaceCwd),
      }
    }
    if (summary.lastBlock?.kind === "reasoning") {
      return {
        Icon: Brain,
        label: extractLiveThoughtLine(summary.lastBlock.text) ?? "Thinking…",
      }
    }
    return {
      Icon: Brain,
      label: "Thinking…",
    }
  }, [isWorkActive, summary.lastBlock, summary.lastRunningTool, workspaceCwd])

  const settledLabel =
    summary.toolCount === 0
      ? (formattedDuration ? `Thought for ${formattedDuration}` : "Thought")
      : (formattedDuration ? `Worked for ${formattedDuration}` : "Worked")

  const LiveIcon = liveStatus?.Icon ?? Brain

  return (
    <div data-slot="work-turn-fold" className={cn("flex min-w-0 flex-col", streaming && "alook-work-block-enter")}>
      <button
        type="button"
        data-testid="work-turn-fold-toggle"
        aria-expanded={expanded}
        onClick={() => {
          if (hasActiveTextSelection()) return
          if (!hasExpanded) setHasExpanded(true)
          setExpanded((v) => !v)
        }}
        className={cn(MUTED_ROW_BTN, "-mx-1 w-fit max-w-full")}
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {liveStatus ? (
            <LiveIcon className="size-3.5 text-muted-foreground/75" />
          ) : summary.toolCount === 0 ? (
            <Brain className="size-3.5 text-muted-foreground/65" />
          ) : (
            <Wrench className="size-3.5 text-muted-foreground/65" />
          )}
        </span>

        {liveStatus ? (
          <span
            data-slot="work-live-ticker"
            title={liveStatus.label}
            className="alook-work-shimmer min-w-0 truncate font-medium"
          >
            {liveStatus.label}
          </span>
        ) : (
          <span className="shrink-0 whitespace-nowrap font-medium text-muted-foreground">
            {settledLabel}
          </span>
        )}

        <ChevronRight
          className={cn(
            "size-3 shrink-0 text-muted-foreground/65 transition-transform duration-180 ease-continuity motion-reduce:transition-none",
            expanded && "rotate-90",
          )}
        />
      </button>

      {!expanded && summary.failedToolCalls.length > 0 && (
        <div data-slot="work-failed-tools" className="mt-1 flex min-w-0 flex-col gap-0.5">
          {summary.failedToolCalls.map((call) => (
            <ToolCallRow key={call.callId} block={call} workspaceCwd={workspaceCwd} />
          ))}
        </div>
      )}

      {hasExpanded && (
        <div
          data-open={expanded ? "true" : "false"}
          aria-hidden={!expanded || undefined}
          inert={!expanded || undefined}
          className="alook-work-expand-grid min-w-0"
        >
          <div className="alook-work-expand-inner">
            <div ref={listRef} className="mt-1 ml-[6.5px] min-w-0 border-l border-border/60 pl-3">
              <ScrollArea
                viewportRef={traceViewportRef}
                className="min-w-0 overflow-hidden"
                viewportClassName="max-h-72 overscroll-contain scroll-fade-y scroll-fade-4"
                contentClassName="flex min-w-0 flex-col gap-1 sm:gap-1.5"
              >
                {traceEntries?.map((entry) => {
                  if (entry.kind === "tool_group") {
                    return (
                      <ToolCallGroupRow
                        key={entry.key}
                        category={entry.category}
                        calls={entry.calls}
                        label={entry.label}
                        workspaceCwd={workspaceCwd}
                      />
                    )
                  }
                  const { block, index: idx } = entry
                  if (block.kind === "tool_call") {
                    return <ToolCallRow key={block.callId} block={block} workspaceCwd={workspaceCwd} />
                  }
                  if (block.kind === "reasoning") {
                    const isLiveReasoning = isWorkActive && idx === workBlocks.length - 1
                    if (!block.text.trim() && !isLiveReasoning) return null
                    return (
                      <div key={`r-${idx}`} data-slot="work-reasoning" className="flex min-w-0 flex-col gap-0.5">
                        <div className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground/80">
                          <span className="flex size-3.5 shrink-0 items-center justify-center">
                            <Brain className="size-3.5 text-muted-foreground/65" />
                          </span>
                          <span className={cn(isLiveReasoning && "alook-work-shimmer")}>
                            {isLiveReasoning ? "Thinking" : "Thought"}
                          </span>
                        </div>
                        {block.text.trim() && (
                          <div data-work-prose="" className="min-w-0 text-xs leading-relaxed text-muted-foreground">
                            <MessageBody
                              text={block.text}
                              messageId={`${messageId}:reasoning:${idx}`}
                              streaming={isLiveReasoning}
                            />
                          </div>
                        )}
                      </div>
                    )
                  }
                  if (!block.text.trim()) return null
                  return (
                    <div key={`n-${idx}`} data-slot="work-intermediate-note" data-work-prose="" className="min-w-0 text-xs leading-relaxed text-muted-foreground">
                      <MessageBody text={block.text} messageId={`${messageId}:note:${idx}`} streaming={false} />
                    </div>
                  )
                })}
              </ScrollArea>
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

export const WorkTurnBlocks = memo(function WorkTurnBlocks({
  messageId,
  blocks,
  attachments,
  fallbackText,
  status,
  error,
  durationMs,
  startedAtMs,
  workspaceCwd,
  streaming = false,
  phaseLabel,
  onRetry,
  retryDisabled = false,
  retryDisabledReason,
}: {
  messageId: string
  blocks: readonly WorkTurnBlock[]
  attachments?: readonly Attachment[]
  fallbackText?: string
  status?: WorkTurnTerminalStatus
  error?: string | null
  durationMs?: number | null
  startedAtMs?: number | null
  workspaceCwd?: string | null
  streaming?: boolean
  phaseLabel?: string
  onRetry?: () => void
  retryDisabled?: boolean
  retryDisabledReason?: string
}) {
  const retryContext = useWorkTurnRetry()
  const segments = useMemo(() => partitionTurnBlocks(blocks), [blocks])
  const lastWorkSegmentIdx = useMemo(() => {
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (segments[i]!.kind === "work") return i
    }
    return -1
  }, [segments])
  const lastProseSegmentIdx = useMemo(() => {
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      if (segments[i]!.kind === "prose") return i
    }
    return -1
  }, [segments])
  const showTopStreamingRow = streaming && blocks.length === 0 && !fallbackText
  const effectiveOnRetry = onRetry ?? (retryContext && retryContext.retryableMessageId === messageId ? retryContext.onRetry : undefined)
  const effectiveRetryDisabled = onRetry ? retryDisabled : Boolean(retryContext?.disabled)
  const effectiveRetryDisabledReason = onRetry ? retryDisabledReason : retryContext?.disabledReason
  const effectiveWorkspaceCwd = workspaceCwd ?? retryContext?.workspaceCwd ?? null
  const formattedTurnDuration = formatTurnDuration(durationMs)

  return (
    <div className="flex min-w-0 flex-col gap-1.5 pt-0.5">
      {showTopStreamingRow && (
        phaseLabel ? (
          <div
            data-slot="work-turn-streaming"
            data-testid="work-turn-streaming"
            role="status"
            className="flex min-h-7 items-center gap-1.5 text-xs text-muted-foreground sm:h-5 sm:min-h-0"
          >
            <span className="min-w-0 truncate">{phaseLabel}</span>
          </div>
        ) : (
          <span
            data-slot="work-turn-streaming"
            data-testid="work-turn-streaming"
            role="status"
            className="sr-only"
          >
            Working
          </span>
        )
      )}
      {segments.length === 0 && fallbackText ? (
        <div data-work-prose="" className={cn("min-w-0", streaming && "alook-work-block-enter")}>
          <MessageBody text={fallbackText} messageId={messageId} attachments={attachments} streaming={streaming} />
        </div>
      ) : (
        segments.map((segment, segIdx) => {
          if (segment.kind === "work") {
            const isLastWorkSegment = segIdx === lastWorkSegmentIdx
            const hasProseAfter = lastProseSegmentIdx > segIdx
            return (
              <WorkTurnTraceFold
                key={`w-${segment.startIndex}`}
                messageId={`${messageId}:w:${segment.startIndex}`}
                workBlocks={segment.blocks}
                streaming={streaming && isLastWorkSegment}
                hasFinalText={hasProseAfter}
                durationMs={isLastWorkSegment ? durationMs : null}
                startedAtMs={isLastWorkSegment ? startedAtMs : null}
                workspaceCwd={effectiveWorkspaceCwd}
              />
            )
          }
          const isLastSegment = segIdx === segments.length - 1
          const isLastProseSegment = segIdx === lastProseSegmentIdx
          return segment.blocks.map((seg, blockIdx) => (
            <div key={`x-${seg.index}`} data-work-prose="" className={cn("min-w-0", streaming && "alook-work-block-enter")}>
              <MessageBody
                text={seg.text}
                messageId={`${messageId}:${seg.index}`}
                attachments={isLastProseSegment ? attachments : undefined}
                streaming={streaming && isLastSegment && blockIdx === segment.blocks.length - 1}
              />
            </div>
          ))
        })
      )}
      {status === "failed" && (
        <div
          data-slot="work-turn-failed"
          className="flex min-w-0 flex-wrap items-center justify-between gap-2.5 rounded-xl border border-border/75 bg-card px-3 py-2.5 text-xs text-card-foreground shadow-(--e1)"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <span
              aria-hidden="true"
              className="grid size-5 shrink-0 place-items-center rounded-md bg-destructive/10 text-destructive"
            >
              <AlertCircle className="size-3" />
            </span>
            <span className="min-w-0 pt-0.5 leading-snug wrap-break-word text-foreground/90">
              {error || "Turn failed"}
            </span>
          </div>
          {effectiveOnRetry && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={effectiveRetryDisabled}
              title={effectiveRetryDisabled ? (effectiveRetryDisabledReason ?? "Machine offline") : "Retry last prompt"}
              data-testid="work-turn-retry-button"
              onClick={effectiveOnRetry}
              className="min-h-8 shrink-0 gap-1 px-2.5 text-xs sm:min-h-7"
            >
              <RotateCcw className="size-3" aria-hidden="true" />
              <span>Retry</span>
            </Button>
          )}
        </div>
      )}
      {status === "interrupted" && (
        <div data-slot="work-turn-interrupted" className="flex min-h-7 items-center gap-1.5 text-xs text-muted-foreground sm:h-5 sm:min-h-0">
          <SquareSlash className="size-3.5 shrink-0 text-muted-foreground/65" />
          <span>{formattedTurnDuration ? `Stopped after ${formattedTurnDuration}` : "Stopped"}</span>
        </div>
      )}
    </div>
  )
})
