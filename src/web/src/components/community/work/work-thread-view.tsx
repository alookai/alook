"use client"

import { memo, useCallback, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import {
  isPresenceOnline,
  WORK_THREAD_TITLE_MAX_LENGTH,
  type WorkAttachmentRef,
  type WorkPendingInput,
  type WorkQueuedPrompt,
  type WorkSubagentProgress,
  type WorkThreadSummary,
  type WorkTurnBlock,
} from "@alook/shared"
import { GitBranch, PinOff } from "lucide-react"
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  Check,
  CircleHelp,
  MoreHorizontal,
  Pencil,
  Pin,
  RefreshCw,
  Trash2,
  WifiOff,
} from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { ConversationSurface } from "@/components/community/channels/conversation-surface"
import { buildMessageListProps } from "@/components/community/channels/build-message-list-props"
import { MessageHeader, MessageHeaderMobileBack } from "@/components/community/channels/message-header"
import { Composer, type ComposerHandle, type ComposerSendMeta, type SendAttachment } from "@/components/community/messages/composer/composer"
import { MessageCellLayout } from "@/components/community/messages/markdown/renderers/message-cell-layout"
import { MessageAuthorLine } from "@/components/community/messages/message-author-line"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useConversationActivity } from "@/contexts/view-activity"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useLatestRef } from "@/hooks/use-latest-ref"
import { useMachines } from "@/hooks/community/use-machines"
import { useDmMessages } from "@/hooks/community/use-messages"
import { useDeleteMessage, useUploadFile } from "@/hooks/community/mutations"
import {
  useDeleteWorkThread,
  useDequeueWorkPrompt,
  useRespondWorkInput,
  useSendWorkTurn,
  useStopWorkThread,
  useUpdateWorkThread,
  useWorkElapsedNow,
  useWorkLiveSnapshot,
  useWorkThreadChannelSubscription,
  useWorkThreadDeletedSync,
  useWorkThreads,
  useWorkWsConnectionStatus,
} from "@/hooks/community/use-work-threads"
import {
  useClearPersistedLocalTerminalTurn,
  useLocalWorkBridgeSubscription,
} from "@/hooks/community/use-work-local-win"
import { useWorkUndoAction } from "@/hooks/community/use-work-threads-prefs"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { formatWorkTurnFallbackText } from "@/lib/community/messages/format-selected-messages"
import { buildTextSelectionQuote, type BlockQuotePayload } from "@/lib/community/messages/message-selection-quote"
import type { ReplyTarget } from "@/lib/community/models/message"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
import { toastApiError } from "@/lib/api/client"
import { useUiHandlers } from "@/stores/community"
import {
  useWorkLiveTurn,
  useWorkLiveTurnId,
  useWorkLiveTurnPendingInput,
  useWorkLiveTurnSubagents,
  useWorkLiveTurnTerminalId,
  useWorkPendingTerminalTurns,
  type WorkLiveTurnState,
} from "@/stores/community/work-stream"
import { cn } from "@/lib/utils"
import { WorkPendingInputCard, type WorkPendingInputResponse } from "./work-pending-input-card"
import { WorkQueuedPromptsStrip } from "./work-queued-prompts-strip"
import {
  formatElapsedWorkDuration,
  formatWorkSessionPhase,
  WorkMachineLabel,
  WorkRunningBars,
} from "./work-running-bars"
import { WorkThreadRuntimeBar, type WorkActiveSendMode } from "./work-thread-runtime-bar"
import { WorkTurnBlocks } from "./work-turn-blocks"

const EMPTY_MEMBERS: never[] = []
const EMPTY_BLOCKS: readonly WorkTurnBlock[] = []
const EMPTY_SUBAGENTS: readonly WorkSubagentProgress[] = []
const EMPTY_QUEUED_PROMPTS: readonly WorkQueuedPrompt[] = []
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const MAX_WORK_ATTACHMENTS = 10
const ignoreOpenThread = () => {}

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

const WorkLiveSnapshotSync = memo(function WorkLiveSnapshotSync({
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

const WorkHeaderWaitingBadge = memo(function WorkHeaderWaitingBadge({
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
      className="inline-flex shrink-0 items-center gap-1 rounded bg-warning/15 px-1.5 py-0.5 text-xs font-medium text-warning"
    >
      <CircleHelp className="size-3 shrink-0" aria-hidden="true" />
      <span>Needs input</span>
    </span>
  )
})

const WorkPendingInputSection = memo(function WorkPendingInputSection({
  channelId,
  isWaitingInput,
  activeTurnId,
  threadPendingInput,
  submitting,
  machineOnline,
  onRespond,
}: {
  channelId: string
  isWaitingInput: boolean
  activeTurnId: string | null
  threadPendingInput: WorkPendingInput | null | undefined
  submitting: boolean
  machineOnline: boolean
  onRespond: (payload: WorkPendingInputResponse) => Promise<void>
}) {
  const liveTurnId = useWorkLiveTurnId(channelId)
  const livePendingInput = useWorkLiveTurnPendingInput(channelId)
  if (!isWaitingInput) return null
  const liveMatches = Boolean(liveTurnId && (!activeTurnId || liveTurnId === activeTurnId))
  const activePendingInput = (liveMatches ? livePendingInput : null) ?? threadPendingInput ?? null
  if (!activePendingInput) return null
  return (
    <WorkPendingInputCard
      key={activePendingInput.requestId}
      pendingInput={activePendingInput}
      submitting={submitting}
      disabled={!machineOnline}
      disabledHint={!machineOnline ? "Machine offline" : undefined}
      onRespond={onRespond}
    />
  )
})

const WorkFooterSubagentsSection = memo(function WorkFooterSubagentsSection({
  channelId,
  isActive,
  activeTurnId,
  threadSubagents,
}: {
  channelId: string
  isActive: boolean
  activeTurnId: string | null
  threadSubagents: readonly WorkSubagentProgress[] | undefined
}) {
  const liveTurnId = useWorkLiveTurnId(channelId)
  const liveTerminalId = useWorkLiveTurnTerminalId(channelId)
  const liveSubagents = useWorkLiveTurnSubagents(channelId)
  const liveMatches = Boolean(liveTurnId && (!activeTurnId || liveTurnId === activeTurnId))
  if (!isActive && !liveMatches) return null
  if (liveMatches && liveTerminalId === liveTurnId) return null
  const subagents = (liveMatches ? liveSubagents : undefined) ?? threadSubagents ?? EMPTY_SUBAGENTS
  if (subagents.length === 0) return null
  return (
    <div className="pointer-events-auto mb-1.5 pl-(--community-composer-inline-start) pr-(--community-composer-inline-end)">
      <div className="rounded-lg border border-border/70 bg-card px-2.5 py-1.5 shadow-(--e1)">
        <WorkSubagentsStrip subagents={subagents} />
      </div>
    </div>
  )
})

const WorkSubagentsStrip = memo(function WorkSubagentsStrip({
  subagents,
}: {
  subagents: readonly WorkSubagentProgress[]
}) {
  if (subagents.length === 0) return null
  return (
    <div data-testid="work-live-subagents" className="flex min-w-0 flex-col gap-0.5">
      {subagents.map((sub) => (
        <div
          key={sub.id}
          data-testid={`work-subagent-${sub.id}`}
          className="flex h-5 min-w-0 items-center gap-1.5 text-xs text-muted-foreground"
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
          <span className={cn("shrink-0 whitespace-nowrap font-medium", sub.status === "error" && "text-destructive")}>
            {sub.label}
          </span>
          {sub.detail && (
            <span className="min-w-0 truncate text-muted-foreground/80">{sub.detail}</span>
          )}
        </div>
      ))}
    </div>
  )
})

function renderPendingTerminalTurnRow(
  turn: WorkLiveTurnState,
  thread: WorkThreadSummary,
  isMobile: boolean,
) {
  if (!turn.terminal) return null
  return (
    <div
      key={turn.turnId}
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
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <MessageAuthorLine
            authorName={runtimeLabel(thread.runtime)}
            timestamp={`${thread.model ?? "default"}${thread.effort ? ` · ${thread.effort}` : ""}`}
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
        />
      </MessageCellLayout>
    </div>
  )
}

const WorkLiveTurnRow = memo(function WorkLiveTurnRow({ channelId, thread, isMobile }: {
  channelId: string; thread: WorkThreadSummary; isMobile: boolean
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
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1">
          <MessageAuthorLine authorName={runtimeLabel(thread.runtime)} timestamp={`${thread.model ?? "default"}${thread.effort ? ` · ${thread.effort}` : ""}`} variant={isMobile ? "compact" : "message"} />
          {!terminal && (
            <span
              data-testid="work-live-status"
              className={cn(
                "inline-flex items-center gap-1.5 font-mono text-xs font-medium",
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
          streaming={!terminal && isActive}
          phaseLabel={!terminal ? streamingFooterLabel : undefined}
        />
      </MessageCellLayout>
    </div>
  )
})

export function WorkThreadView({ channelId, routeCommitted = true, onMobileBack, onDeleted, onColdEntryMissing }: {
  channelId: string; routeCommitted?: boolean; onMobileBack: () => void; onDeleted: () => void; onColdEntryMissing?: () => void
}) {
  const bp = useBreakpoint()
  const isMobile = bp === "mobile"
  const currentUser = useCurrentUser()
  const conversationActive = useConversationActivity()
  const uiHandlers = useUiHandlers()
  const { machines } = useMachines()
  const threadsQuery = useWorkThreads()
  const thread = useMemo(() => threadsQuery.data?.threads.find((t) => t.channelId === channelId) ?? null, [channelId, threadsQuery.data?.threads])
  const dmFeed = useDmMessages(channelId)
  const liveTurnId = useWorkLiveTurnId(channelId)
  const liveTurnTerminalId = useWorkLiveTurnTerminalId(channelId)
  const pendingTerminalTurns = useWorkPendingTerminalTurns(channelId)
  const wsConnectionStatus = useWorkWsConnectionStatus()
  const uploadFile = useUploadFile()
  const deleteMessage = useDeleteMessage()
  const sendTurn = useSendWorkTurn(currentUser.id)
  const dequeuePrompt = useDequeueWorkPrompt()
  const respondInput = useRespondWorkInput(currentUser.id)
  const stopThread = useStopWorkThread(currentUser.id)
  const updateThread = useUpdateWorkThread()
  const deleteThread = useDeleteWorkThread()
  const { scheduleUndo } = useWorkUndoAction()

  const activeMachine = useMemo(() => (thread?.machineId ? machines.find((m) => m.id === thread.machineId) : undefined), [machines, thread?.machineId])
  const machineOnline = activeMachine ? isPresenceOnline(activeMachine.status) : true

  useWorkThreadChannelSubscription(channelId, Boolean(thread) && routeCommitted && conversationActive)
  useLocalWorkBridgeSubscription(Boolean(thread) && routeCommitted && conversationActive, currentUser.id)
  useWorkThreadDeletedSync({
    channelId,
    hasThread: Boolean(thread),
    hasListData: Boolean(threadsQuery.data),
    isFetching: threadsQuery.isFetching,
    isError: threadsQuery.isError,
    routeCommitted,
    onDeleted,
    onColdEntryMissing,
  })

  const composerRef = useRef<ComposerHandle | null>(null)
  const channelIdRef = useLatestRef(channelId)
  const uploadedIdsRef = useRef<{ channelId: string; map: WeakMap<File, string> }>({ channelId, map: new WeakMap() })
  const pendingNonceRef = useRef<{ channelId: string; fingerprint: string; clientNonce: string } | null>(null)
  const [renameState, setRenameState] = useState<{ channelId: string; active: boolean; draft: string }>({
    channelId,
    active: false,
    draft: "",
  })
  const [replyState, setReplyState] = useState<{ channelId: string; target: ReplyTarget | null }>({
    channelId,
    target: null,
  })
  const [localSubmitVersion, setLocalSubmitVersion] = useState(0)
  const [sendModePreference, setSendModePreference] = useState<WorkActiveSendMode>("steer")
  const [removingQueueState, setRemovingQueueState] = useState<{ channelId: string; ids: ReadonlySet<string> }>(() => ({
    channelId,
    ids: new Set(),
  }))

  const renaming = renameState.channelId === channelId && renameState.active
  const renameDraft = renameState.channelId === channelId ? renameState.draft : ""
  const replyTo = replyState.channelId === channelId ? replyState.target : null
  const removingQueueIds = removingQueueState.channelId === channelId ? removingQueueState.ids : EMPTY_STRING_SET

  const persistedTurnIds = useMemo(() => {
    const ids = new Set<string>()
    for (const m of dmFeed.messages) {
      if (m.workTurn?.turnId) ids.add(m.workTurn.turnId)
    }
    return ids
  }, [dmFeed.messages])
  const visiblePendingTerminals = useMemo(
    () => pendingTerminalTurns.filter((turn) => !persistedTurnIds.has(turn.turnId)),
    [pendingTerminalTurns, persistedTurnIds],
  )
  const persistedLocalTerminalKey = useMemo(() => {
    const ids: string[] = []
    if (liveTurnTerminalId && persistedTurnIds.has(liveTurnTerminalId)) ids.push(liveTurnTerminalId)
    for (const turn of pendingTerminalTurns) {
      if (persistedTurnIds.has(turn.turnId)) ids.push(turn.turnId)
    }
    return ids.join("\0")
  }, [liveTurnTerminalId, pendingTerminalTurns, persistedTurnIds])
  useClearPersistedLocalTerminalTurn(channelId, persistedLocalTerminalKey)

  const handleQuote = useCallback((messageId: string, quotedText: string) => {
    const quote = buildTextSelectionQuote(messageId, quotedText)
    if (quote) { composerRef.current?.insertQuote(quote); composerRef.current?.focusEditor() }
  }, [])
  const handleQuoteBlock = useCallback((messageId: string, block: BlockQuotePayload) => {
    composerRef.current?.insertQuote({ ...block, messageId }); composerRef.current?.focusEditor()
  }, [])
  const resolveUserName = useCallback(
    (userId: string) => (userId === currentUser.id ? (currentUser.name || "You") : userId),
    [currentUser.id, currentUser.name],
  )
  const handleReply = useCallback((messageId: string) => {
    const msg = dmFeed.messages.find((m) => m.id === messageId)
    if (!msg) return
    const text = (msg.content ?? "").trim() || (msg.workTurn ? formatWorkTurnFallbackText(msg.workTurn) : "")
    setReplyState({
      channelId,
      target: {
        id: msg.id,
        ...(msg.workTurn ? {} : { authorId: msg.authorId ?? currentUser.id }),
        authorName: msg.workTurn ? runtimeLabel(msg.workTurn.runtime) : (msg.authorName || currentUser.name || "You"),
        text,
      },
    })
    composerRef.current?.focusEditor()
  }, [channelId, currentUser.id, currentUser.name, dmFeed.messages])
  const handleCopy = useCallback((messageId: string, selectedText?: string) => {
    const msg = dmFeed.messages.find((m) => m.id === messageId)
    const content = msg
      ? (selectedText ?? ((msg.content ?? "").trim() || (msg.workTurn ? formatWorkTurnFallbackText(msg.workTurn) : "")))
      : ""
    if (content) {
      void navigator.clipboard?.writeText(content)
      toast("Copied to clipboard")
    }
  }, [dmFeed.messages])
  const handleDeleteMessage = useCallback(async (messageId: string) => { await deleteMessage.mutateAsync({ channelId, messageId }) }, [channelId, deleteMessage])
  const handleUpdateThread = useCallback((patch: { title?: string; runtime?: string; model?: string | null; effort?: string | null; pinned?: boolean; archived?: boolean }) => {
    updateThread.mutate({ channelId, ...patch }, { onError: (err) => toastApiError(err, "Failed to update thread") })
  }, [channelId, updateThread])

  const handleTogglePin = useCallback(() => {
    if (!thread) return
    const nextPinned = !thread.pinnedAt
    updateThread.mutate(
      { channelId, pinned: nextPinned },
      {
        onSuccess: () => {
          if (!nextPinned) {
            scheduleUndo("Thread unpinned", () => {
              void updateThread.mutateAsync({ channelId, pinned: true }).catch((err) => {
                toastApiError(err, "Failed to restore pin")
              })
            })
          }
        },
        onError: (err) => toastApiError(err, nextPinned ? "Failed to pin thread" : "Failed to unpin thread"),
      },
    )
  }, [channelId, scheduleUndo, thread, updateThread])

  const handleToggleArchive = useCallback(() => {
    if (!thread) return
    const nextArchived = !thread.archivedAt
    updateThread.mutate(
      { channelId, archived: nextArchived },
      {
        onSuccess: () => {
          if (nextArchived) {
            scheduleUndo("Thread archived", () => {
              void updateThread.mutateAsync({ channelId, archived: false })
                .then(() => {
                  uiHandlers.navigatePath(workThreadHref(channelId))
                })
                .catch((err) => {
                  toastApiError(err, "Failed to restore thread")
                })
            })
          }
        },
        onError: (err) => toastApiError(err, nextArchived ? "Failed to archive thread" : "Failed to unarchive thread"),
      },
    )
  }, [channelId, scheduleUndo, thread, uiHandlers, updateThread])

  const handleRespondPendingInput = useCallback(async (payload: WorkPendingInputResponse) => {
    try {
      await respondInput.mutateAsync({ channelId, ...payload })
    } catch (err) {
      toastApiError(err, "Failed to send response")
      throw err
    }
  }, [channelId, respondInput])

  const handleRemoveQueuedPrompt = useCallback((queueId: string) => {
    setRemovingQueueState((current) => {
      const base = current.channelId === channelId ? current.ids : EMPTY_STRING_SET
      if (base.has(queueId)) return current
      const next = new Set(base)
      next.add(queueId)
      return { channelId, ids: next }
    })
    dequeuePrompt.mutate(
      { channelId, queueId },
      {
        onError: (err) => toastApiError(err, "Failed to remove queued prompt"),
        onSettled: () => {
          setRemovingQueueState((current) => {
            if (current.channelId !== channelId || !current.ids.has(queueId)) return current
            const next = new Set(current.ids)
            next.delete(queueId)
            return { channelId, ids: next }
          })
        },
      },
    )
  }, [channelId, dequeuePrompt])

  const handleStopThread = useCallback(() => {
    stopThread.mutate(channelId, { onError: (e) => toastApiError(e, "Failed to stop turn") })
  }, [channelId, stopThread])

  const handleCancelReply = useCallback(() => {
    setReplyState({ channelId, target: null })
  }, [channelId])

  const isBusyTurn = Boolean(thread && isWorkThreadActiveStatus(thread.status) && thread.activeTurnId)
  const effectiveSendMode: "send" | "steer" | "queue" = !isBusyTurn
    ? "send"
    : machineOnline
      ? sendModePreference
      : "queue"

  const handleDeferredSubmit = useCallback(async (markdown: string, attachments?: SendAttachment[], _mentionType?: "everyone", meta?: ComposerSendMeta) => {
    if (!thread) return
    const trimmed = markdown.trim()
    let attachmentIds: string[] | undefined
    let attachmentRefs: WorkAttachmentRef[] | undefined
    if (attachments && attachments.length > 0) {
      if (attachments.length > MAX_WORK_ATTACHMENTS) {
        const message = `You can attach at most ${MAX_WORK_ATTACHMENTS} files per turn.`
        toast.error(message)
        throw new Error(message)
      }
      try {
        if (uploadedIdsRef.current.channelId !== channelId) {
          uploadedIdsRef.current = { channelId, map: new WeakMap() }
        }
        const uploadCache = uploadedIdsRef.current.map
        const uploaded = await Promise.all(attachments.map(async (att) => {
          const cached = uploadCache.get(att.file)
          const id = cached ?? (await uploadFile.mutateAsync({ target: { dmId: channelId }, file: att.file, thumbnailBlob: att.thumbnailBlob, width: att.width, height: att.height })).id
          if (!cached) uploadCache.set(att.file, id)
          return {
            id,
            filename: att.file.name || "attachment",
            contentType: att.file.type || "application/octet-stream",
            size: att.file.size,
          } satisfies WorkAttachmentRef
        }))
        attachmentIds = uploaded.map((u) => u.id)
        attachmentRefs = uploaded
      } catch (err) {
        toastApiError(err, "Failed to upload attachment")
        throw err
      }
    }
    if (!trimmed && (!attachmentIds || attachmentIds.length === 0)) return
    const effectiveReplyToId = replyTo?.id ?? meta?.inferredReplyToId
    const fingerprint = `${channelId}\0${effectiveSendMode}\0${trimmed}\0${(attachmentIds ?? []).join(",")}\0${effectiveReplyToId ?? ""}`
    const clientNonce =
      pendingNonceRef.current?.channelId === channelId && pendingNonceRef.current.fingerprint === fingerprint
        ? pendingNonceRef.current.clientNonce
        : crypto.randomUUID()
    pendingNonceRef.current = { channelId, fingerprint, clientNonce }
    try {
      await sendTurn.mutateAsync({
        channelId,
        content: trimmed,
        clientNonce,
        ...(effectiveSendMode !== "send" ? { mode: effectiveSendMode } : {}),
        ...(attachmentIds?.length ? { attachments: attachmentIds } : {}),
        ...(attachmentRefs?.length ? { attachmentRefs } : {}),
        ...(effectiveReplyToId ? { replyToId: effectiveReplyToId } : {}),
      })
      if (pendingNonceRef.current?.channelId === channelId) pendingNonceRef.current = null
      setReplyState((prev) => (prev.channelId === channelId ? { channelId, target: null } : prev))
      if (channelIdRef.current === channelId) {
        setLocalSubmitVersion((v) => v + 1)
      }
      if (attachments && uploadedIdsRef.current.channelId === channelId) {
        for (const att of attachments) uploadedIdsRef.current.map.delete(att.file)
      }
    } catch (err) {
      toastApiError(err, effectiveSendMode === "queue" ? "Failed to queue prompt" : "Failed to send prompt")
      throw err
    }
  }, [channelId, channelIdRef, effectiveSendMode, replyTo, sendTurn, thread, uploadFile])

  const commitRename = () => {
    const nextTitle = renameDraft.trim()
    setRenameState({ channelId, active: false, draft: "" })
    if (thread && nextTitle && nextTitle !== thread.title) handleUpdateThread({ title: nextTitle })
  }

  if (!thread) {
    return (
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkLiveSnapshotSync channelId={channelId} thread={null} machineOnline={machineOnline} currentUserId={currentUser.id} />
        <MessageHeader leading={<MessageHeaderMobileBack onNavigate={onMobileBack} label="Back to threads" />} identity={<span className="text-sm text-muted-foreground">{threadsQuery.isPending ? "Loading thread…" : "Thread unavailable"}</span>} />
        {!threadsQuery.isPending && (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-muted-foreground">This thread could not be loaded.</p>
            <Button variant="outline" size="sm" onClick={() => { void threadsQuery.refetch() }}>Try again</Button>
          </div>
        )}
      </div>
    )
  }

  const isActive = isWorkThreadActiveStatus(thread.status)
  const isWaitingInput = thread.status === "waiting_input"
  const activeTurnPersisted = Boolean(thread.activeTurnId && persistedTurnIds.has(thread.activeTurnId))
  const liveTurnPersisted = Boolean(liveTurnId && persistedTurnIds.has(liveTurnId))
  const showLiveTurn = (isActive && !activeTurnPersisted) || Boolean(liveTurnId && !liveTurnPersisted)
  const queuedPrompts = thread.queuedPrompts ?? EMPTY_QUEUED_PROMPTS
  const showOfflineBanner = isActive && activeMachine && !machineOnline
  const showReconnectingBanner = isActive && !showOfflineBanner && wsConnectionStatus !== "connected"
  const lastMsg = dmFeed.messages.at(-1)
  const showThreadError = Boolean(
    thread.status === "failed"
    && thread.lastError
    && !showLiveTurn
    && visiblePendingTerminals.length === 0
    && !(lastMsg?.workTurn?.status === "failed" && lastMsg.workTurn.error === thread.lastError),
  )

  const composerPlaceholder = effectiveSendMode === "steer"
    ? "Steer active turn…"
    : effectiveSendMode === "queue"
      ? "Queue follow-up prompt…"
      : `Ask ${runtimeLabel(thread.runtime)}${thread.cwd ? ` in ${thread.cwd}` : ""}…`

  return (
    <ConversationSurface
      channelId={channelId}
      subtype="dm"
      inputActive={conversationActive && routeCommitted}
      header={
        <MessageHeader
          leading={<MessageHeaderMobileBack onNavigate={onMobileBack} label="Back to threads" />}
          identityClassName="min-w-0 flex-1 gap-2.5"
          identity={
            <>
              <div data-channel-header-icon className="grid size-7 shrink-0 place-items-center rounded-md bg-muted text-foreground">
                <ProviderLogo provider={thread.runtime} className="size-4" />
              </div>
              <div className="min-w-0 flex-1">
                {renaming ? (
                  <Input value={renameDraft} onChange={(e) => setRenameState({ channelId, active: true, draft: e.target.value })} onBlur={commitRename} onKeyDown={(e) => { if (e.key === "Enter") commitRename(); if (e.key === "Escape") setRenameState({ channelId, active: false, draft: "" }) }} maxLength={WORK_THREAD_TITLE_MAX_LENGTH} autoFocus className="h-7 border-0 bg-transparent px-0 text-sm font-semibold" />
                ) : (
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 truncate text-sm font-semibold leading-tight tracking-tight text-foreground">{thread.title || "New thread"}</span>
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
                <div className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden font-mono text-xs leading-none text-muted-foreground">
                  {activeMachine && (
                    <>
                      <WorkMachineLabel online={machineOnline} label={activeMachine.displayName} className="max-w-32 shrink sm:max-w-44" />
                      {(thread.cwd || (thread.gitBranch && !isMobile)) && <span aria-hidden="true" className="opacity-40">·</span>}
                    </>
                  )}
                  {thread.cwd && <span className="min-w-0 truncate">{thread.cwd}</span>}
                  {thread.gitBranch && !isMobile && (
                    <>
                      <span aria-hidden="true" className="opacity-40">·</span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-foreground/80"><GitBranch className="size-3 text-primary" /><span>{thread.gitBranch}</span></span>
                    </>
                  )}
                </div>
              </div>
            </>
          }
          actions={
            <DropdownMenu>
              <Tooltip>
                <DropdownMenuTrigger
                  render={
                    <TooltipTrigger
                      render={
                        <Button variant="ghost" size="icon-sm" aria-label="Thread actions" className="size-11 sm:size-7" />
                      }
                    />
                  }
                >
                  <MoreHorizontal className="size-4 text-muted-foreground" />
                </DropdownMenuTrigger>
                <TooltipContent>Thread actions</TooltipContent>
              </Tooltip>
              <DropdownMenuContent align="end" className="w-44">
                <DropdownMenuItem onClick={() => { setRenameState({ channelId, active: true, draft: thread.title }) }}><Pencil className="size-4" /><span>Rename</span></DropdownMenuItem>
                <DropdownMenuItem onClick={handleTogglePin}>
                  {thread.pinnedAt ? <PinOff className="size-4" /> : <Pin className="size-4" />}
                  <span>{thread.pinnedAt ? "Unpin thread" : "Pin thread"}</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={handleToggleArchive}>
                  {thread.archivedAt ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
                  <span>{thread.archivedAt ? "Unarchive thread" : "Archive thread"}</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => deleteThread.mutate(channelId, { onSuccess: onDeleted, onError: (e) => toastApiError(e, "Failed to delete thread") })}><Trash2 className="size-4" /><span>Delete thread</span></DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          }
        />
      }
      messageListProps={{
        ...buildMessageListProps(dmFeed),
        variant: "dm",
        channel: thread.title || "Thread",
        messages: dmFeed.messages,
        loading: dmFeed.isLoading && dmFeed.messages.length === 0,
        retryingInitialLoad: dmFeed.isFetching,
        localSubmitVersion,
        onOpenThread: ignoreOpenThread,
        onReply: handleReply,
        onCopy: handleCopy,
        onQuote: handleQuote,
        onQuoteBlock: handleQuoteBlock,
        onDelete: handleDeleteMessage,
        onPreviewImage: uiHandlers.previewImage,
        onPreviewAttachment: uiHandlers.previewAttachment,
        onOpenProfile: uiHandlers.openProfile,
        resolveUserName,
        viewerUserId: currentUser.id,
        active: routeCommitted,
        positioningActive: true,
        alignTop: true,
        trailingContent:
          visiblePendingTerminals.length > 0 || showLiveTurn ? (
            <>
              {visiblePendingTerminals.map((turn) => renderPendingTerminalTurnRow(turn, thread, isMobile))}
              {showLiveTurn && <WorkLiveTurnRow channelId={channelId} thread={thread} isMobile={isMobile} />}
            </>
          ) : undefined,
        hero: (
          <div className="flex flex-col items-start gap-2 py-4">
            <div className="grid size-12 place-items-center rounded-xl bg-secondary text-foreground"><ProviderLogo provider={thread.runtime} className="size-6" /></div>
            <p className="text-base font-semibold tracking-tight text-foreground">{thread.title || "New thread"}</p>
            <p className="max-w-md text-xs text-muted-foreground">
              {thread.cwd ? `Running ${runtimeLabel(thread.runtime)} directly in ${thread.cwd}.` : `Running ${runtimeLabel(thread.runtime)} directly on ${activeMachine?.displayName ?? "your machine"}.`}
            </p>
          </div>
        ),
      }}
      footer={
        <>
          <WorkLiveSnapshotSync channelId={channelId} thread={thread} machineOnline={machineOnline} currentUserId={currentUser.id} />
          <div
            data-slot="work-footer-overlay"
            className="pointer-events-none absolute inset-x-0 bottom-full z-20 flex h-0 flex-col justify-end overflow-visible"
          >
            {(showOfflineBanner || showReconnectingBanner) && (
              <div
                role="status"
                data-testid="work-connection-banner"
                className="pointer-events-auto mb-1.5 ml-(--community-composer-inline-start) mr-(--community-composer-inline-end) flex items-start gap-2 rounded-lg border border-warning/40 bg-card px-3 py-1.5 text-xs text-warning shadow-(--e1) sm:items-center"
              >
                {showOfflineBanner ? (
                  <>
                    <WifiOff className="mt-0.5 size-3.5 shrink-0 sm:mt-0" aria-hidden="true" />
                    <span className="min-w-0 wrap-break-word sm:truncate">
                      {activeMachine?.displayName ?? "Machine"} is offline — live session preserved until reconnect
                    </span>
                  </>
                ) : (
                  <>
                    <RefreshCw className="mt-0.5 size-3.5 shrink-0 animate-spin motion-reduce:animate-none sm:mt-0" aria-hidden="true" />
                    <span className="min-w-0 wrap-break-word sm:truncate">Reconnecting to live session…</span>
                  </>
                )}
              </div>
            )}
            {showThreadError && (
              <div role="alert" className="pointer-events-auto mx-(--community-composer-inline-start) mb-1.5 flex items-start gap-2 rounded-lg border border-destructive/40 bg-card px-3 py-2 text-xs text-destructive shadow-(--e1)">
                <AlertCircle className="mt-0.5 size-3.5 shrink-0" />
                <span className="min-w-0 wrap-break-word">{thread.lastError}</span>
              </div>
            )}
            <WorkQueuedPromptsStrip
              prompts={queuedPrompts}
              removingIds={removingQueueIds}
              onRemove={handleRemoveQueuedPrompt}
            />
            <WorkPendingInputSection
              channelId={channelId}
              isWaitingInput={isWaitingInput}
              activeTurnId={thread.activeTurnId}
              threadPendingInput={thread.pendingInput}
              submitting={respondInput.isPending}
              machineOnline={machineOnline}
              onRespond={handleRespondPendingInput}
            />
            <WorkFooterSubagentsSection
              channelId={channelId}
              isActive={isActive}
              activeTurnId={thread.activeTurnId}
              threadSubagents={thread.subagents}
            />
          </div>
          <WorkThreadRuntimeBar
            thread={thread}
            machines={machines}
            stopping={stopThread.isPending}
            activeSendMode={effectiveSendMode === "send" ? sendModePreference : effectiveSendMode}
            onChangeSendMode={setSendModePreference}
            onUpdateThread={handleUpdateThread}
            onStop={handleStopThread}
          />
          <Composer
            ref={composerRef}
            channel={channelId}
            context="dm"
            members={EMPTY_MEMBERS}
            sendContract="deferred"
            hideAttach={false}
            hideEmoji={true}
            replyingTo={replyTo ?? undefined}
            onCancelReply={handleCancelReply}
            autoFocus={bp === "desktop"}
            deferEditorMount={isMobile}
            draftKey={`work-thread/${channelId}`}
            placeholder={composerPlaceholder}
            onDeferredSubmit={handleDeferredSubmit}
          />
        </>
      }
    />
  )
}
