"use client"

import { memo, useMemo, useState } from "react"
import type { WorkToolCallBlock, WorkTurnBlock, WorkTurnTerminalStatus } from "@alook/shared"
import {
  AlertCircle, Check, ChevronDown, ChevronRight, FileText, Pencil, Search, Sparkles, SquareSlash, Terminal, Wrench,
} from "lucide-react"
import { MessageBody } from "@/components/community/messages/markdown/message-body"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"
import { formatDurationMs, WorkRunningBars } from "./work-running-bars"

const LONG_REASONING_CHARS = 240

function summarizeToolCalls(calls: readonly WorkToolCallBlock[]) {
  let reads = 0, searches = 0, edits = 0, commands = 0, others = 0
  let added = 0, removed = 0, totalMs = 0, hasDuration = false, errorCount = 0
  for (const call of calls) {
    if (call.status === "error") errorCount += 1
    if (call.durationMs != null && call.durationMs >= 0) { totalMs += call.durationMs; hasDuration = true }
    if (call.category === "read") reads += 1
    else if (call.category === "search") searches += 1
    else if (call.category === "edit") {
      edits += 1
      added += call.diff?.added ?? 0
      removed += call.diff?.removed ?? 0
    } else if (call.category === "command") commands += 1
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

  return (
    <div data-slot="work-reasoning" className="flex min-w-0 flex-col items-start">
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="-mx-1.5 inline-flex min-h-7 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {streaming ? <WorkRunningBars size="sm" /> : <Sparkles className="size-3 text-primary/70" />}
        </span>
        <span>{streaming ? "Thinking" : "Thought"}</span>
        {collapsed ? <ChevronRight className="size-3 opacity-60" /> : <ChevronDown className="size-3 opacity-60" />}
      </button>
      {!collapsed && text.trim() && (
        <div className="mt-0.5 ml-1.5 border-l-2 border-border/70 pl-3 text-xs leading-relaxed text-muted-foreground">
          <div className={cn("whitespace-pre-wrap wrap-break-word", isLong && !expanded && !streaming && "line-clamp-3")}>
            {text}
          </div>
          {isLong && !streaming && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="mt-1 text-xs font-medium text-muted-foreground/80 transition-colors hover:text-foreground"
            >
              {expanded ? "Show less" : "Show full thought"}
            </button>
          )}
        </div>
      )}
    </div>
  )
})

const ToolCallRow = memo(function ToolCallRow({ block, nested = false }: { block: WorkToolCallBlock; nested?: boolean }) {
  const [open, setOpen] = useState(false)
  const isRunning = block.status === "running"
  const isError = block.status === "error"
  const duration = formatDurationMs(block.durationMs)
  const hasDetail = Boolean(block.diff?.preview || block.outputPreview || (block.category === "command" && block.target))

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
  const diffLines = block.diff?.preview ? block.diff.preview.split("\n") : null

  return (
    <div data-testid={`work-tool-call-${block.callId}`} className="flex min-w-0 flex-col">
      <button
        type="button"
        disabled={!hasDetail}
        onClick={() => { if (hasDetail) setOpen((v) => !v) }}
        className={cn(
          "flex min-h-7 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors",
          !nested && "-mx-1.5",
          hasDetail ? "hover:bg-muted/60 hover:text-foreground" : "cursor-default",
        )}
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {isRunning ? <WorkRunningBars size="sm" />
            : isError ? <AlertCircle className="size-3.5 text-destructive" />
            : <Icon className="size-3 text-muted-foreground/80" />}
        </span>
        <span className={cn("shrink-0 font-medium", isError ? "text-destructive" : "text-foreground/85")}>{verb}</span>
        {block.target && (
          <code className="min-w-0 truncate rounded bg-muted/60 px-1.5 py-0.5 font-mono text-xs text-muted-foreground" title={block.target}>
            {block.target}
          </code>
        )}
        {block.category === "edit" && block.diff && (block.diff.added || block.diff.removed) ? (
          <span className="shrink-0 font-mono text-xs tabular-nums">
            {Boolean(block.diff.added) && <span className="text-(--status-online)">+{block.diff.added}</span>}{" "}
            {Boolean(block.diff.removed) && <span className="text-destructive">−{block.diff.removed}</span>}
          </span>
        ) : null}
        {block.category === "command" && !isRunning && (
          <span className={cn("inline-flex shrink-0 items-center gap-0.5 text-xs", isError ? "text-destructive" : "text-(--status-online)")}>
            {!isError && <Check className="size-3" />}
            {isError && <span>Failed</span>}
          </span>
        )}
        <span className="ml-auto inline-flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums text-muted-foreground/75">
          {duration && <span className="hidden sm:inline">{duration}</span>}
          {hasDetail && (open ? <ChevronDown className="size-3 opacity-70" /> : <ChevronRight className="size-3 opacity-70" />)}
        </span>
      </button>

      {open && hasDetail && (
        <div className="mt-1 ml-3 overflow-hidden rounded-lg border border-border/70 bg-card/70">
          {diffLines ? (
            <div data-swipe-ignore="" className="overflow-x-auto scrollbar-none py-1 font-mono text-xs leading-5">
              {diffLines.map((line, idx) => {
                const isRemove = line.startsWith("-") && !line.startsWith("---")
                const isAdd = line.startsWith("+") && !line.startsWith("+++")
                return (
                  <div
                    key={idx}
                    className={cn(
                      "px-2.5 py-0.5 whitespace-pre-wrap wrap-break-word",
                      isRemove && "bg-destructive/12 text-destructive",
                      isAdd && "bg-(--status-online)/12 text-foreground",
                      !isRemove && !isAdd && "text-muted-foreground",
                    )}
                  >
                    {line}
                  </div>
                )
              })}
            </div>
          ) : block.category === "command" ? (
            <div className="space-y-1.5 p-2">
              {block.target && (
                <div data-slot="command-block" className="font-mono text-xs leading-relaxed">
                  <code className="block whitespace-pre-wrap wrap-break-word">{block.target}</code>
                </div>
              )}
              {block.outputPreview && (
                <ScrollArea className="max-h-48 rounded bg-muted/40">
                  <pre className={cn("p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-break-word", isError ? "text-destructive" : "text-muted-foreground")}>
                    {block.outputPreview}
                  </pre>
                </ScrollArea>
              )}
            </div>
          ) : block.outputPreview ? (
            <ScrollArea className="max-h-48">
              <pre className="p-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-break-word text-muted-foreground">
                {block.outputPreview}
              </pre>
            </ScrollArea>
          ) : null}
        </div>
      )}
    </div>
  )
})

const ToolCallGroup = memo(function ToolCallGroup({ calls }: { calls: readonly WorkToolCallBlock[] }) {
  const [expanded, setExpanded] = useState(false)
  const runningCalls = useMemo(() => calls.filter((c) => c.status === "running"), [calls])
  const completedCalls = useMemo(() => calls.filter((c) => c.status !== "running"), [calls])

  if (calls.length === 1) return <ToolCallRow block={calls[0]!} />

  if (runningCalls.length > 0) {
    const doneSummary = completedCalls.length > 0 ? summarizeToolCalls(completedCalls) : null
    return (
      <div data-slot="work-tool-group" className="flex min-w-0 flex-col gap-0.5">
        {doneSummary && (
          <>
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="-mx-1.5 flex min-h-7 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
            >
              <span className="flex size-3.5 shrink-0 items-center justify-center">
                {expanded ? <ChevronDown className="size-3 opacity-70" /> : <ChevronRight className="size-3 opacity-70" />}
              </span>
              <span className="font-medium text-foreground/80">
                {completedCalls.length} {completedCalls.length === 1 ? "step" : "steps"}
              </span>
              {doneSummary.parts.length > 0 && <span className="truncate opacity-80">· {doneSummary.parts.join(", ")}</span>}
              {doneSummary.added || doneSummary.removed ? (
                <span className="shrink-0 font-mono tabular-nums">
                  {Boolean(doneSummary.added) && <span className="text-(--status-online)">+{doneSummary.added}</span>}{" "}
                  {Boolean(doneSummary.removed) && <span className="text-destructive">−{doneSummary.removed}</span>}
                </span>
              ) : null}
            </button>
            {expanded && (
              <div className="ml-1.5 flex flex-col gap-0.5 border-l border-border/60 pl-2">
                {completedCalls.map((call) => <ToolCallRow key={call.callId} block={call} nested />)}
              </div>
            )}
          </>
        )}
        {runningCalls.map((call) => <ToolCallRow key={call.callId} block={call} />)}
      </div>
    )
  }

  const summary = summarizeToolCalls(calls)
  return (
    <div data-slot="work-tool-group" className="flex min-w-0 flex-col">
      <button
        type="button"
        data-testid="work-tool-group-toggle"
        onClick={() => setExpanded((v) => !v)}
        className="-mx-1.5 flex min-h-7 items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground"
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {summary.errorCount > 0 ? (
            <AlertCircle className="size-3.5 text-destructive" />
          ) : (
            <Wrench className="size-3 text-muted-foreground/75" />
          )}
        </span>
        <span className={cn("shrink-0 font-medium", summary.errorCount > 0 ? "text-destructive" : "text-foreground/80")}>
          {calls.length} steps
        </span>
        {summary.parts.length > 0 && <span className="min-w-0 truncate opacity-80">· {summary.parts.join(", ")}</span>}
        {summary.added || summary.removed ? (
          <span className="shrink-0 font-mono tabular-nums">
            {Boolean(summary.added) && <span className="text-(--status-online)">+{summary.added}</span>}{" "}
            {Boolean(summary.removed) && <span className="text-destructive">−{summary.removed}</span>}
          </span>
        ) : null}
        {summary.errorCount > 0 && (
          <span className="shrink-0 text-destructive">· {summary.errorCount} failed</span>
        )}
        <span className="ml-auto inline-flex shrink-0 items-center gap-1 font-mono tabular-nums text-muted-foreground/75">
          {summary.duration && <span className="hidden sm:inline">{summary.duration}</span>}
          {expanded ? <ChevronDown className="size-3 opacity-70" /> : <ChevronRight className="size-3 opacity-70" />}
        </span>
      </button>
      {expanded && (
        <div className="mt-0.5 ml-1.5 flex flex-col gap-0.5 border-l border-border/60 pl-2">
          {calls.map((call) => <ToolCallRow key={call.callId} block={call} nested />)}
        </div>
      )}
    </div>
  )
})

export const WorkTurnBlocks = memo(function WorkTurnBlocks({
  messageId, blocks, fallbackText, status, error, streaming = false,
}: {
  messageId: string; blocks: readonly WorkTurnBlock[]; fallbackText?: string; status?: WorkTurnTerminalStatus; error?: string | null; streaming?: boolean
}) {
  const segments = useMemo(() => groupTurnSegments(blocks), [blocks])
  return (
    <div className="flex min-w-0 flex-col gap-2 pt-0.5">
      {segments.length === 0 && fallbackText ? (
        <MessageBody text={fallbackText} messageId={messageId} />
      ) : (
        segments.map((seg, idx) => {
          if (seg.kind === "reasoning") return <ReasoningBlock key={`r-${idx}`} text={seg.text} streaming={streaming && seg.isLast} />
          if (seg.kind === "tool_group") return <ToolCallGroup key={seg.key} calls={seg.calls} />
          if (!seg.text.trim()) return null
          return <div key={`x-${seg.index}`} className="min-w-0"><MessageBody text={seg.text} messageId={`${messageId}:${seg.index}`} /></div>
        })
      )}
      {streaming && <div className="flex items-center gap-1.5 pt-0.5 text-xs text-muted-foreground"><span className="flex size-3.5 shrink-0 items-center justify-center"><WorkRunningBars size="sm" /></span><span>Streaming…</span></div>}
      {status === "failed" && <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"><AlertCircle className="mt-0.5 size-3.5 shrink-0" /><span>{error || "Turn failed"}</span></div>}
      {status === "interrupted" && <div className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground"><span className="flex size-3.5 shrink-0 items-center justify-center"><SquareSlash className="size-3.5" /></span><span>Stopped</span></div>}
    </div>
  )
})
