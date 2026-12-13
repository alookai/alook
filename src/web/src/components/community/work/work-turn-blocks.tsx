"use client"

import { memo, useMemo, useRef, useState } from "react"
import type { WorkToolCallBlock, WorkTurnBlock, WorkTurnTerminalStatus } from "@alook/shared"
import { SquareSlash, Wrench } from "lucide-react"
import { AlertCircle, Brain, Check, ChevronRight, FileText, Pencil, RotateCcw, Search, Terminal } from "@/components/icons/lucide"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import { Button } from "@/components/ui/button"
import { ScrollArea } from "@/components/ui/scroll-area"
import { useExpandRevealMotion } from "@/hooks/use-surface-continuity-motion"
import { FLIGHT_EASE } from "@/lib/motion/lightbox-flight"
import { cn } from "@/lib/utils"
import { formatDurationMs, WorkRunningBars } from "./work-running-bars"
import { useWorkTurnRetry } from "./work-turn-retry-context"

const LONG_REASONING_CHARS = 240
const MUTED_ROW_BTN = "flex min-h-11 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-md px-1 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:h-5 sm:min-h-0 sm:py-0"

function summarizeToolCalls(calls: readonly WorkToolCallBlock[]) {
  let reads = 0, searches = 0, edits = 0, commands = 0, others = 0
  let added = 0, removed = 0, totalMs = 0, hasDuration = false, errorCount = 0
  for (const call of calls) {
    if (call.status === "error") errorCount += 1
    if (call.durationMs != null && call.durationMs >= 0) { totalMs += call.durationMs; hasDuration = true }
    if (call.category === "read") reads += 1
    else if (call.category === "search") searches += 1
    else if (call.category === "edit") { edits += 1; added += call.diff?.added ?? 0; removed += call.diff?.removed ?? 0 }
    else if (call.category === "command") commands += 1
    else others += 1
  }
  const parts: string[] = []
  if (reads) parts.push(`Read ${reads}`)
  if (searches) parts.push(`Searched ${searches}`)
  if (edits) parts.push(`Edited ${edits}`)
  if (commands) parts.push(`Ran ${commands}`)
  if (others) parts.push(`Tools ${others}`)
  return { parts, added, removed, errorCount, duration: hasDuration ? formatDurationMs(totalMs) : null }
}

type TurnSegment =
  | { kind: "reasoning"; text: string; isLast: boolean }
  | { kind: "text"; text: string; index: number }
  | { kind: "tool_group"; calls: WorkToolCallBlock[]; key: string }

function groupTurnSegments(blocks: readonly WorkTurnBlock[]): TurnSegment[] {
  const segments: TurnSegment[] = []
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!
    if (block.kind === "tool_call") {
      const prev = segments.at(-1)
      if (prev?.kind === "tool_group") prev.calls.push(block)
      else segments.push({ kind: "tool_group", calls: [block], key: `tg-${block.callId}` })
    } else if (block.kind === "reasoning") {
      segments.push({ kind: "reasoning", text: block.text, isLast: i === blocks.length - 1 })
    } else {
      segments.push({ kind: "text", text: block.text, index: i })
    }
  }
  return segments
}

const ReasoningBlock = memo(function ReasoningBlock({ text, streaming }: { text: string; streaming?: boolean }) {
  const isLong = text.length > LONG_REASONING_CHARS
  const [expanded, setExpanded] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  useExpandRevealMotion({ ref: bodyRef, open: !collapsed, durationMs: 180, easing: FLIGHT_EASE })

  return (
    <div data-slot="work-reasoning" className="flex min-w-0 flex-col items-start">
      <button type="button" aria-expanded={!collapsed} onClick={() => setCollapsed((v) => !v)} className={cn(MUTED_ROW_BTN, "-mx-1")}>
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {streaming ? <WorkRunningBars size="sm" /> : <Brain className="size-3.5 text-muted-foreground/65" />}
        </span>
        <span className="font-medium">{streaming ? "Thinking" : "Thought"}</span>
        <ChevronRight className={cn("size-3 shrink-0 text-muted-foreground/65 transition-transform duration-180 ease-continuity motion-reduce:transition-none", !collapsed && "rotate-90")} />
      </button>
      {!collapsed && text.trim() && (
        <div ref={bodyRef} className="mt-0.5 ml-[6.5px] min-w-0 self-stretch border-l border-border/70 pl-3 text-xs leading-relaxed text-muted-foreground">
          <div className={cn("min-w-0 max-w-[72ch] whitespace-pre-wrap wrap-break-word", isLong && !expanded && !streaming && "line-clamp-3")}>{text}</div>
          {isLong && !streaming && (
            <button type="button" onClick={() => setExpanded((v) => !v)} className="mt-1 inline-flex min-h-11 items-center py-2 text-xs font-medium text-muted-foreground/80 transition-colors hover:text-foreground sm:min-h-0 sm:py-0">
              {expanded ? "Show less" : "Show full thought"}
            </button>
          )}
        </div>
      )}
    </div>
  )
})

const ToolCallRow = memo(function ToolCallRow({ block }: { block: WorkToolCallBlock }) {
  const [open, setOpen] = useState(false)
  const detailRef = useRef<HTMLDivElement | null>(null)
  const isRunning = block.status === "running"
  const isError = block.status === "error"
  const duration = formatDurationMs(block.durationMs)
  const hasDetail = Boolean(block.diff?.preview || block.outputPreview || (block.category === "command" && block.target))
  useExpandRevealMotion({ ref: detailRef, open: open && hasDetail, durationMs: 180, easing: FLIGHT_EASE })
  const Icon =
    block.category === "edit" ? Pencil
    : block.category === "command" ? Terminal
    : block.category === "read" ? FileText
    : block.category === "search" ? Search
    : Wrench
  const verb =
    block.category === "edit" ? (isRunning ? "Editing" : "Edited")
    : block.category === "command" ? (isRunning ? "Running" : "Ran")
    : block.category === "read" ? (isRunning ? "Reading" : "Read")
    : block.category === "search" ? (isRunning ? "Searching" : "Searched")
    : block.name
  const diffLines = useMemo(
    () => (open && block.diff?.preview ? block.diff.preview.split("\n") : null),
    [open, block.diff?.preview],
  )

  return (
    <div data-testid={`work-tool-call-${block.callId}`} className="flex min-w-0 flex-col">
      <button
        type="button"
        disabled={!hasDetail}
        aria-expanded={hasDetail ? open : undefined}
        onClick={() => { if (hasDetail) setOpen((v) => !v) }}
        className={cn(
          MUTED_ROW_BTN,
          "-mx-1",
          !hasDetail && "cursor-default hover:bg-transparent hover:text-muted-foreground",
        )}
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {isRunning ? <WorkRunningBars size="sm" />
            : isError ? <AlertCircle className="size-3.5 text-destructive" />
            : <Icon className="size-3.5 text-muted-foreground/65" />}
        </span>
        <span className={cn("shrink-0 whitespace-nowrap font-medium", isError ? "text-destructive" : "text-muted-foreground")}>{verb}</span>
        {block.target && <span className="min-w-0 truncate font-mono text-muted-foreground/90" title={block.target}>{block.target}</span>}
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
        {duration && <span className="shrink-0 whitespace-nowrap font-mono tabular-nums text-muted-foreground/75">{duration}</span>}
        {hasDetail && <ChevronRight className={cn("size-3 shrink-0 text-muted-foreground/65 transition-transform duration-180 ease-continuity motion-reduce:transition-none", open && "rotate-90")} />}
      </button>

      {open && hasDetail && (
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
      )}
    </div>
  )
})

function areToolCallGroupPropsEqual(
  prev: { calls: readonly WorkToolCallBlock[] },
  next: { calls: readonly WorkToolCallBlock[] },
): boolean {
  if (prev.calls === next.calls) return true
  if (prev.calls.length !== next.calls.length) return false
  for (let i = 0; i < prev.calls.length; i += 1) {
    if (prev.calls[i] !== next.calls[i]) return false
  }
  return true
}

const ToolCallGroup = memo(function ToolCallGroup({ calls }: { calls: readonly WorkToolCallBlock[] }) {
  const [expanded, setExpanded] = useState(false)
  const listRef = useRef<HTMLDivElement | null>(null)
  const runningCalls = useMemo(() => calls.filter((c) => c.status === "running"), [calls])
  const completedCalls = useMemo(() => calls.filter((c) => c.status !== "running"), [calls])
  useExpandRevealMotion({
    ref: listRef,
    open: expanded,
    enabled: calls.length > 1,
    durationMs: 180,
    easing: FLIGHT_EASE,
  })

  if (calls.length === 1) return <ToolCallRow block={calls[0]!} />

  const summaryCalls = runningCalls.length > 0 ? completedCalls : calls
  const summary = summaryCalls.length > 0 ? summarizeToolCalls(summaryCalls) : null

  return (
    <div data-slot="work-tool-group" className="flex min-w-0 flex-col gap-0.5">
      {summary && (
        <>
          <button
            type="button"
            data-testid={runningCalls.length === 0 ? "work-tool-group-toggle" : undefined}
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
            className={cn(MUTED_ROW_BTN, "-mx-1")}
          >
            <span className="flex size-3.5 shrink-0 items-center justify-center">
              <Wrench className="size-3.5 text-muted-foreground/65" />
            </span>
            <span className={cn("shrink-0 whitespace-nowrap font-medium", summary.errorCount > 0 ? "text-destructive" : "text-muted-foreground")}>
              {summaryCalls.length} {summaryCalls.length === 1 ? "step" : "steps"}
            </span>
            {summary.parts.length > 0 && (
              <>
                <span aria-hidden="true" className="shrink-0 text-muted-foreground/45">·</span>
                <span className="min-w-0 truncate">{summary.parts.join(", ")}</span>
              </>
            )}
            {summary.added || summary.removed ? (
              <>
                <span aria-hidden="true" className="shrink-0 text-muted-foreground/45">·</span>
                <span className="shrink-0 whitespace-nowrap font-mono tabular-nums">
                  {Boolean(summary.added) && <span className="text-(--status-online)">+{summary.added}</span>}{" "}
                  {Boolean(summary.removed) && <span className="text-destructive">−{summary.removed}</span>}
                </span>
              </>
            ) : null}
            {summary.errorCount > 0 && (
              <>
                <span aria-hidden="true" className="shrink-0 text-muted-foreground/45">·</span>
                <span className="shrink-0 whitespace-nowrap text-destructive">{summary.errorCount} failed</span>
              </>
            )}
            {summary.duration && (
              <>
                <span aria-hidden="true" className="shrink-0 text-muted-foreground/45">·</span>
                <span className="shrink-0 whitespace-nowrap font-mono tabular-nums text-muted-foreground/75">{summary.duration}</span>
              </>
            )}
            <ChevronRight className={cn("size-3 shrink-0 text-muted-foreground/65 transition-transform duration-180 ease-continuity motion-reduce:transition-none", expanded && "rotate-90")} />
          </button>
          {expanded && (
            <div ref={listRef} className="mt-0.5 ml-[6.5px] flex min-w-0 flex-col gap-0.5 border-l border-border/60 pl-3">
              {summaryCalls.map((call) => <ToolCallRow key={call.callId} block={call} />)}
            </div>
          )}
        </>
      )}
      {runningCalls.map((call) => <ToolCallRow key={call.callId} block={call} />)}
    </div>
  )
}, areToolCallGroupPropsEqual)

export const WorkTurnBlocks = memo(function WorkTurnBlocks({
  messageId,
  blocks,
  fallbackText,
  status,
  error,
  streaming = false,
  phaseLabel,
  onRetry,
  retryDisabled = false,
  retryDisabledReason,
}: {
  messageId: string
  blocks: readonly WorkTurnBlock[]
  fallbackText?: string
  status?: WorkTurnTerminalStatus
  error?: string | null
  streaming?: boolean
  phaseLabel?: string
  onRetry?: () => void
  retryDisabled?: boolean
  retryDisabledReason?: string
}) {
  const retryContext = useWorkTurnRetry()
  const segments = useMemo(() => groupTurnSegments(blocks), [blocks])
  const hasLiveChildIndicator = useMemo(() => {
    if (!streaming) return false
    return segments.some(
      (seg) =>
        (seg.kind === "reasoning" && seg.isLast)
        || (seg.kind === "tool_group" && seg.calls.some((call) => call.status === "running")),
    )
  }, [segments, streaming])
  const showTopStreamingRow = streaming && (blocks.length === 0 || !hasLiveChildIndicator)
  const effectiveOnRetry = onRetry ?? (retryContext && retryContext.retryableMessageId === messageId ? retryContext.onRetry : undefined)
  const effectiveRetryDisabled = onRetry ? retryDisabled : Boolean(retryContext?.disabled)
  const effectiveRetryDisabledReason = onRetry ? retryDisabledReason : retryContext?.disabledReason

  return (
    <div className="flex min-w-0 flex-col gap-1.5 pt-0.5">
      {showTopStreamingRow && (
        <div data-slot="work-turn-streaming" className="flex min-h-7 items-center gap-1.5 text-xs text-muted-foreground sm:h-5 sm:min-h-0">
          <span className="flex size-3.5 shrink-0 items-center justify-center"><WorkRunningBars size="sm" /></span>
          <span className="min-w-0 truncate">{phaseLabel ?? "Streaming…"}</span>
        </div>
      )}
      {segments.length === 0 && fallbackText ? (
        <div className="min-w-0 max-w-[72ch]">
          <MessageBody text={fallbackText} messageId={messageId} streaming={streaming} />
        </div>
      ) : (
        segments.map((seg, idx) => {
          if (seg.kind === "reasoning") return <ReasoningBlock key={`r-${idx}`} text={seg.text} streaming={streaming && seg.isLast} />
          if (seg.kind === "tool_group") return <ToolCallGroup key={seg.key} calls={seg.calls} />
          if (!seg.text.trim()) return null
          return (
            <div key={`x-${seg.index}`} className="min-w-0 max-w-[72ch]">
              <MessageBody text={seg.text} messageId={`${messageId}:${seg.index}`} streaming={streaming && idx === segments.length - 1} />
            </div>
          )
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
              className="min-h-11 shrink-0 gap-1 px-2.5 text-xs sm:min-h-7"
            >
              <RotateCcw className="size-3" aria-hidden="true" />
              <span>Retry</span>
            </Button>
          )}
        </div>
      )}
      {status === "interrupted" && <div data-slot="work-turn-interrupted" className="flex min-h-7 items-center gap-1.5 text-xs text-muted-foreground sm:h-5 sm:min-h-0"><SquareSlash className="size-3.5 shrink-0 text-muted-foreground/65" /><span>Stopped</span></div>}
    </div>
  )
})
