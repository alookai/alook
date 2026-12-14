"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import {
  isPresenceOnline,
  WORK_THREAD_TITLE_MAX_LENGTH,
  type WorkAttachmentRef,
  type WorkPendingInput,
  type WorkQueuedPrompt,
} from "@alook/shared"
import { GitBranch, PinOff } from "lucide-react"
import {
  AlertCircle,
  Archive,
  ArchiveRestore,
  MoreHorizontal,
  Pencil,
  Pin,
  Pointer,
  RefreshCw,
  RotateCcw,
  Trash2,
  WifiOff,
} from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { ConversationSurface } from "@/components/community/channels/conversation-surface"
import { buildMessageListProps } from "@/components/community/channels/build-message-list-props"
import { MessageHeader, MessageHeaderMobileBack } from "@/components/community/channels/message-header"
import type { ComposerHandle, ComposerSendMeta, SendAttachment } from "@/components/community/messages/composer/composer"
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
  useUpdateWorkProject,
  useUpdateWorkThread,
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
import { compactRuntimeLabel } from "@/lib/community/bots/runtime-label"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { workThreadHref } from "@/lib/community/navigation/community-route"
import { formatWorkTurnFallbackText } from "@/lib/community/messages/format-selected-messages"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import { buildTextSelectionQuote, type BlockQuotePayload } from "@/lib/community/messages/message-selection-quote"
import { materializeMessageStream, type CanonicalMessage } from "@/lib/community/messages/message-stream"
import type { Msg, ReplyTarget } from "@/lib/community/models/message"
import { useMessageOverlayIds } from "@/stores/community/message-stream"
import { isImeComposingKeyEvent, useWorkEscapeStop } from "@/hooks/community/use-work-escape-stop"
import { useWorkFooterTrayInset } from "@/hooks/community/use-work-footer-tray-inset"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
import { toastApiError } from "@/lib/api/client"
import { useUiHandlers } from "@/stores/community"
import {
  promoteOptimisticWorkLiveTurn,
  rollbackOptimisticWorkLiveTurn,
  startOptimisticWorkLiveTurn,
  useWorkLiveTurnId,
  useWorkLiveTurnTerminalId,
  useWorkPendingTerminalTurns,
  workStreamStore,
} from "@/stores/community/work-stream"
import { rememberWorkRuntimeDefaults } from "./work-draft-store"
import type { WorkPendingInputResponse } from "./work-pending-input-card"
import { WorkMachineLabel } from "./work-running-bars"
import { WorkThreadRuntimeBar, type WorkActiveSendMode } from "./work-thread-runtime-bar"
import {
  resolvePendingInputAllowsFreeText,
  WorkFooterTrays,
  WorkHeaderWaitingBadge,
  WorkLiveSnapshotSync,
  WorkLiveTurnRow,
  WorkPendingTerminalTurnRow,
  WorkThreadComposer,
} from "./work-thread-view-sections"
import { WorkTurnRetryContext, type WorkTurnRetryContextValue } from "./work-turn-retry-context"

const EMPTY_QUEUED_PROMPTS: readonly WorkQueuedPrompt[] = []
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const MAX_WORK_ATTACHMENTS = 10
const ignoreOpenThread = () => {}

function isRenderablePendingInput(pendingInput: WorkPendingInput | null | undefined): pendingInput is WorkPendingInput {
  if (!pendingInput) return false
  const kind: string = pendingInput.kind
  return kind !== "approval"
}

function extractLeafFolder(cwd: string | null | undefined): string | null {
  if (!cwd) return null
  const trimmed = cwd.replace(/\/+$/, "")
  if (!trimmed) return cwd
  const parts = trimmed.split("/").filter(Boolean)
  return parts.at(-1) ?? trimmed
}

const EMPTY_CANONICAL_MESSAGES: CanonicalMessage[] = []
const EMPTY_CANONICAL_MAP: ReadonlyMap<string, CanonicalMessage> = new Map()
const EMPTY_OPTIMISTIC_MESSAGES: Msg[] = []

export function WorkThreadView({ channelId, routeCommitted = true, onMobileBack, onDeleted, onColdEntryMissing }: {
  channelId: string; routeCommitted?: boolean; onMobileBack: () => void; onDeleted: () => void; onColdEntryMissing?: () => void
}) {
  const bp = useBreakpoint()
  const isMobile = bp === "mobile"
  const currentUser = useCurrentUser()
  const registry = useOptionalCommunityDbRegistry()
  const conversationActive = useConversationActivity()
  const uiHandlers = useUiHandlers()
  const { machines } = useMachines()
  const threadsQuery = useWorkThreads()
  const thread = useMemo(() => threadsQuery.data?.threads.find((t) => t.channelId === channelId) ?? null, [channelId, threadsQuery.data?.threads])
  const project = useMemo(
    () => (thread?.projectId ? threadsQuery.data?.projects.find((p) => p.id === thread.projectId) ?? null : null),
    [thread?.projectId, threadsQuery.data?.projects],
  )
  const dmFeed = useDmMessages(channelId)
  const dmStreamScope = useMemo(() => ({ kind: "dm" as const, id: channelId }), [channelId])
  const dmOverlay = useMessageOverlayIds(dmStreamScope)
  const optimisticPreEntryMessages = useMemo(
    () => (
      dmFeed.messages.length === 0 && !dmFeed.entryCanRead && dmOverlay.outboxByNonce.size > 0
        ? materializeMessageStream(EMPTY_CANONICAL_MESSAGES, dmOverlay, EMPTY_CANONICAL_MAP)
        : EMPTY_OPTIMISTIC_MESSAGES
    ),
    [dmFeed.entryCanRead, dmFeed.messages.length, dmOverlay],
  )
  const visibleMessages = dmFeed.messages.length > 0 ? dmFeed.messages : optimisticPreEntryMessages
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
  const updateProject = useUpdateWorkProject()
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
  const { bindOverlay: bindFooterOverlay, bindSpacer: bindFooterTraySpacer } = useWorkFooterTrayInset()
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
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false)
  const [runtimePickerOpen, setRuntimePickerOpen] = useState(false)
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

  const lastRetryableUserPrompt = useMemo(() => {
    for (let i = dmFeed.messages.length - 1; i >= 0; i -= 1) {
      const msg = dmFeed.messages[i]!
      if (msg.workTurn || msg.deletedAt) continue
      const text = (msg.content ?? "").trim()
      if (text) return text
    }
    return null
  }, [dmFeed.messages])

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
        authorName: msg.workTurn ? compactRuntimeLabel(msg.workTurn.runtime) : (msg.authorName || currentUser.name || "You"),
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
  const handleUpdateThread = useCallback((patch: { title?: string; model?: string | null; effort?: string | null; pinned?: boolean; archived?: boolean }) => {
    updateThread.mutate({ channelId, ...patch }, { onError: (err) => toastApiError(err, "Failed to update thread") })
    if (thread && (patch.model !== undefined || patch.effort !== undefined)) {
      const nextModel = patch.model !== undefined ? patch.model : thread.model
      const nextEffort = patch.effort !== undefined ? patch.effort : thread.effort
      rememberWorkRuntimeDefaults(thread.projectId, {
        runtime: thread.runtime,
        model: nextModel,
        effort: nextEffort,
      })
      if (thread.projectId) {
        updateProject.mutate({
          projectId: thread.projectId,
          defaultRuntime: thread.runtime,
          defaultModel: nextModel,
          defaultEffort: nextEffort,
        })
      }
    }
  }, [channelId, thread, updateProject, updateThread])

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

  const isActiveThread = Boolean(thread && isWorkThreadActiveStatus(thread.status))
  const isBusyTurn = Boolean(isActiveThread && thread?.activeTurnId)
  const effectiveSendMode: "send" | "steer" | "queue" = !isBusyTurn
    ? "send"
    : machineOnline
      ? sendModePreference
      : "queue"

  useWorkEscapeStop(
    Boolean(thread)
      && isActiveThread
      && !stopThread.isPending
      && !renaming
      && !replyTo
      && !headerMenuOpen
      && conversationActive
      && routeCommitted,
    handleStopThread,
  )

  const handleAcceptSend = useCallback((markdown: string, attachments?: SendAttachment[], _mentionType?: "everyone", meta?: ComposerSendMeta): boolean => {
    if (!thread) return false
    const trimmed = markdown.trim()
    const live = workStreamStore.state.get(channelId)
    const liveMatches = Boolean(live?.turnId && (!thread.activeTurnId || live.turnId === thread.activeTurnId))
    const rawPendingInput =
      thread.status === "waiting_input"
        ? ((liveMatches ? live?.pendingInput : null) ?? thread.pendingInput ?? null)
        : null
    const activePendingInput = isRenderablePendingInput(rawPendingInput) ? rawPendingInput : null
    if (
      activePendingInput
      && resolvePendingInputAllowsFreeText(activePendingInput)
      && trimmed
      && (!attachments || attachments.length === 0)
    ) {
      if (!machineOnline) {
        toast.error("Machine offline — reconnect to reply.")
        return false
      }
      void handleRespondPendingInput({
        requestId: activePendingInput.requestId,
        turnId: activePendingInput.turnId,
        ...(activePendingInput.kind === "question" ? {} : { approved: false }),
        text: trimmed,
      }).catch(() => {})
      return true
    }
    if (attachments && attachments.length > MAX_WORK_ATTACHMENTS) {
      toast.error(`You can attach at most ${MAX_WORK_ATTACHMENTS} files per turn.`)
      return false
    }
    if (!trimmed && (!attachments || attachments.length === 0)) return false

    const sendMode = effectiveSendMode
    const effectiveReplyTo = replyTo
    const effectiveReplyToId = effectiveReplyTo?.id ?? meta?.inferredReplyToId
    const isOptimisticIdleSend = sendMode === "send"
    const attachmentFingerprint = (attachments ?? []).map((att) => `${att.file.name}:${att.file.size}:${att.file.lastModified}`).join(",")
    const fingerprint = `${channelId}\0${sendMode}\0${trimmed}\0${attachmentFingerprint}\0${effectiveReplyToId ?? ""}`
    const clientNonce =
      !isOptimisticIdleSend
      && pendingNonceRef.current?.channelId === channelId
      && pendingNonceRef.current.fingerprint === fingerprint
        ? pendingNonceRef.current.clientNonce
        : crypto.randomUUID()
    if (!isOptimisticIdleSend) {
      pendingNonceRef.current = { channelId, fingerprint, clientNonce }
    }
    const optimisticTurnId = isOptimisticIdleSend ? `opt-${clientNonce}` : null

    setReplyState((prev) => (prev.channelId === channelId ? { channelId, target: null } : prev))
    if (channelIdRef.current === channelId) {
      setLocalSubmitVersion((v) => v + 1)
    }

    if (isOptimisticIdleSend && optimisticTurnId) {
      if (registry?.runtime) {
        acceptMessageIntent(
          registry.runtime,
          dmStreamScope,
          {
            content: trimmed,
            author: {
              id: currentUser.id,
              name: currentUser.name,
              avatar: currentUser.avatar ?? null,
            },
            ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
            nonce: clientNonce,
            attachments,
          },
        )
      }
      startOptimisticWorkLiveTurn(channelId, optimisticTurnId, {
        sessionPhase: "reading",
        optimisticPending: true,
      })
    }

    const rollbackOptimisticSend = () => {
      if (optimisticTurnId) {
        rollbackOptimisticWorkLiveTurn(channelId, optimisticTurnId)
      }
      if (isOptimisticIdleSend) {
        registry?.runtime.messageStream.actions.dispatch(
          dmStreamScope,
          { type: "terminalReject", nonce: clientNonce },
        )
      }
    }

    void (async () => {
      let attachmentIds: string[] | undefined
      let attachmentRefs: WorkAttachmentRef[] | undefined
      if (attachments && attachments.length > 0) {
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
          rollbackOptimisticSend()
          toastApiError(err, "Failed to upload attachment")
          return
        }
      }
      try {
        const res = await sendTurn.mutateAsync({
          channelId,
          content: trimmed,
          clientNonce,
          ...(sendMode !== "send" ? { mode: sendMode } : {}),
          ...(attachmentIds?.length ? { attachments: attachmentIds } : {}),
          ...(attachmentRefs?.length ? { attachmentRefs } : {}),
          ...(effectiveReplyToId ? { replyToId: effectiveReplyToId } : {}),
        })
        if (!isOptimisticIdleSend && pendingNonceRef.current?.channelId === channelId) {
          pendingNonceRef.current = null
        }
        if (optimisticTurnId && !res?.localDispatched) {
          if (res?.turnId) {
            promoteOptimisticWorkLiveTurn(channelId, optimisticTurnId, res.turnId, "running")
          } else {
            rollbackOptimisticWorkLiveTurn(channelId, optimisticTurnId)
          }
        }
        if (attachments && uploadedIdsRef.current.channelId === channelId) {
          for (const att of attachments) uploadedIdsRef.current.map.delete(att.file)
        }
      } catch (err) {
        rollbackOptimisticSend()
        toastApiError(err, sendMode === "queue" ? "Failed to queue prompt" : "Failed to send prompt")
      }
    })()

    return true
  }, [
    channelId,
    channelIdRef,
    currentUser.avatar,
    currentUser.id,
    currentUser.name,
    dmStreamScope,
    effectiveSendMode,
    handleRespondPendingInput,
    machineOnline,
    registry?.runtime,
    replyTo,
    sendTurn,
    thread,
    uploadFile,
  ])

  const handleRetryFailedTurn = useCallback(() => {
    if (!lastRetryableUserPrompt || !machineOnline || sendTurn.isPending) return
    handleAcceptSend(lastRetryableUserPrompt)
  }, [handleAcceptSend, lastRetryableUserPrompt, machineOnline, sendTurn.isPending])

  const activeTurnPersisted = Boolean(thread?.activeTurnId && persistedTurnIds.has(thread.activeTurnId))
  const liveTurnPersisted = Boolean(liveTurnId && persistedTurnIds.has(liveTurnId))
  const showLiveTurn = Boolean(thread && ((isActiveThread && !activeTurnPersisted) || (liveTurnId && !liveTurnPersisted)))
  const lastMsg = dmFeed.messages.at(-1)
  const retryDisabled = !machineOnline || sendTurn.isPending
  const retryDisabledReason = !machineOnline ? "Machine offline" : undefined
  const retryablePersistedMessageId =
    !isActiveThread
    && !showLiveTurn
    && visiblePendingTerminals.length === 0
    && lastMsg?.workTurn?.status === "failed"
    && lastRetryableUserPrompt
      ? lastMsg.id
      : null

  const workTurnRetryContextValue = useMemo<WorkTurnRetryContextValue>(
    () => ({
      retryableMessageId: retryablePersistedMessageId,
      disabled: retryDisabled,
      disabledReason: retryDisabledReason,
      onRetry: handleRetryFailedTurn,
      workspaceCwd: thread?.cwd ?? null,
    }),
    [handleRetryFailedTurn, retryDisabled, retryDisabledReason, retryablePersistedMessageId, thread?.cwd],
  )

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

  const isActive = isActiveThread
  const visibleThreadPendingInput = isRenderablePendingInput(thread.pendingInput)
    ? thread.pendingInput
    : null
  const isWaitingInput = Boolean(
    thread.status === "waiting_input"
    && (!thread.pendingInput || isRenderablePendingInput(thread.pendingInput)),
  )
  const queuedPrompts = thread.queuedPrompts ?? EMPTY_QUEUED_PROMPTS
  const showOfflineBanner = isActive && activeMachine && !machineOnline
  const showReconnectingBanner = isActive && !showOfflineBanner && wsConnectionStatus !== "connected"
  const showThreadError = Boolean(
    thread.status === "failed"
    && thread.lastError
    && !showLiveTurn
    && visiblePendingTerminals.length === 0
    && !(lastMsg?.workTurn?.status === "failed" && lastMsg.workTurn.error === thread.lastError),
  )

  const compactRuntime = compactRuntimeLabel(thread.runtime)
  const mobileLocationLabel = project?.name ?? extractLeafFolder(thread.cwd) ?? activeMachine?.displayName ?? null
  const baseComposerPlaceholder =
    effectiveSendMode === "steer"
      ? "Steer active turn…"
      : effectiveSendMode === "queue"
        ? "Queue follow-up prompt…"
        : `Ask ${compactRuntime}…`

  return (
    <WorkTurnRetryContext.Provider value={workTurnRetryContextValue}>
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
                <button
                  type="button"
                  data-channel-header-icon
                  disabled={isActive}
                  aria-label={`Agent settings (${compactRuntime})`}
                  title={isActive ? compactRuntime : "Change model or effort"}
                  onClick={() => setRuntimePickerOpen(true)}
                  className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md bg-muted text-foreground transition-transform active:translate-y-0.5 disabled:cursor-default focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <ProviderLogo provider={thread.runtime} className="size-4" />
                </button>
                <div className="min-w-0 flex-1">
                  {renaming ? (
                    <Input
                      value={renameDraft}
                      onChange={(e) => setRenameState({ channelId, active: true, draft: e.target.value })}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (isImeComposingKeyEvent(e)) return
                        if (e.key === "Enter") commitRename()
                        if (e.key === "Escape") setRenameState({ channelId, active: false, draft: "" })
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
                        onDoubleClick={() => { setRenameState({ channelId, active: true, draft: thread.title }) }}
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
                    {activeMachine && (
                      <WorkMachineLabel online={machineOnline} label={activeMachine.displayName} dotOnly className="shrink-0" />
                    )}
                    {mobileLocationLabel && <span className="min-w-0 truncate">{mobileLocationLabel}</span>}
                  </div>
                  <div
                    data-testid="work-header-subtitle-desktop"
                    className="mt-0.5 hidden min-w-0 items-center gap-1.5 overflow-hidden font-mono text-xs leading-snug text-muted-foreground sm:flex"
                  >
                    {activeMachine && (
                      <>
                        <WorkMachineLabel online={machineOnline} label={activeMachine.displayName} className="max-w-44 shrink" />
                        {(thread.cwd || thread.gitBranch) && <span aria-hidden="true" className="opacity-40">·</span>}
                      </>
                    )}
                    {thread.cwd && <span className="min-w-0 truncate">{thread.cwd}</span>}
                    {thread.gitBranch && (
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
              <DropdownMenu open={headerMenuOpen} onOpenChange={setHeaderMenuOpen}>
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
          messages: visibleMessages,
          historyStartKnown: dmFeed.historyStartKnown || (dmFeed.isLoading && dmOverlay.outboxByNonce.size > 0),
          loading: dmFeed.isLoading && visibleMessages.length === 0 && !showLiveTurn && visiblePendingTerminals.length === 0,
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
          alignTop: visibleMessages.length > 0 || showLiveTurn || visiblePendingTerminals.length > 0,
          trailingContent: (
            <>
              {visiblePendingTerminals.map((turn, idx) => (
                <WorkPendingTerminalTurnRow
                  key={turn.turnId}
                  turn={turn}
                  thread={thread}
                  isMobile={isMobile}
                  onRetryFailed={
                    !isActive && !showLiveTurn && idx === visiblePendingTerminals.length - 1 && lastRetryableUserPrompt
                      ? handleRetryFailedTurn
                      : undefined
                  }
                  retryDisabled={retryDisabled}
                  retryDisabledReason={retryDisabledReason}
                />
              ))}
              {showLiveTurn && (
                <WorkLiveTurnRow
                  channelId={channelId}
                  thread={thread}
                  isMobile={isMobile}
                  onRetryFailed={lastRetryableUserPrompt ? handleRetryFailedTurn : undefined}
                  retryDisabled={retryDisabled}
                  retryDisabledReason={retryDisabledReason}
                />
              )}
              <div
                ref={bindFooterTraySpacer}
                aria-hidden="true"
                data-slot="work-footer-tray-spacer"
                className="pointer-events-none shrink-0"
              />
            </>
          ),
          hero: (
            <div className="flex flex-col items-start gap-2 py-4">
              <button
                type="button"
                data-slot="work-empty-icon"
                data-testid="work-thread-empty-icon"
                disabled={isActive}
                aria-label={`Agent settings (${compactRuntime})`}
                title={isActive ? compactRuntime : "Change model or effort"}
                onClick={() => setRuntimePickerOpen(true)}
                className="grid size-12 cursor-pointer place-items-center rounded-xl bg-secondary text-foreground transition-transform active:translate-y-0.5 disabled:cursor-default focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {thread.runtime ? (
                  <ProviderLogo provider={thread.runtime} className="size-6" />
                ) : (
                  <Pointer className="size-6" aria-hidden="true" />
                )}
              </button>
              <p className="text-base font-semibold tracking-tight text-foreground">
                {visibleMessages.length > 0 || showLiveTurn || visiblePendingTerminals.length > 0
                  ? (project?.name ?? "Ideas")
                  : "New thread"}
              </p>
              <p className="max-w-md text-xs text-muted-foreground">
                {thread.cwd
                  ? `Running ${compactRuntime} directly in ${thread.cwd}.`
                  : `Running ${compactRuntime} directly on ${activeMachine?.displayName ?? "your machine"}.`}
              </p>
            </div>
          ),
        }}
        footer={
          <>
            <WorkLiveSnapshotSync channelId={channelId} thread={thread} machineOnline={machineOnline} currentUserId={currentUser.id} />
            <div
              ref={bindFooterOverlay}
              data-slot="work-footer-overlay"
              className="pointer-events-none absolute inset-x-0 bottom-full z-20 flex h-0 flex-col justify-end overflow-visible"
            >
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
                      <span className="min-w-0 pt-0.5 leading-snug wrap-anywhere text-foreground/90">{thread.lastError}</span>
                    </div>
                    {lastRetryableUserPrompt && (
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        disabled={retryDisabled}
                        title={retryDisabled ? (retryDisabledReason ?? "Machine offline") : "Retry last prompt"}
                        data-testid="work-turn-retry-button"
                        onClick={handleRetryFailedTurn}
                        className="min-h-8 shrink-0 gap-1 px-2.5 text-xs sm:min-h-7"
                      >
                        <RotateCcw className="size-3" aria-hidden="true" />
                        <span>Retry</span>
                      </Button>
                    )}
                  </div>
                </div>
              )}
              <WorkFooterTrays
                key={channelId}
                channelId={channelId}
                isActive={isActive}
                isWaitingInput={isWaitingInput}
                activeTurnId={thread.activeTurnId}
                queuedPrompts={queuedPrompts}
                removingQueueIds={removingQueueIds}
                threadPendingInput={visibleThreadPendingInput}
                threadSubagents={thread.subagents}
                respondingPendingInput={respondInput.isPending}
                machineOnline={machineOnline}
                onRemoveQueuedPrompt={handleRemoveQueuedPrompt}
                onRespondPendingInput={handleRespondPendingInput}
              />
            </div>
            <WorkThreadRuntimeBar
              thread={thread}
              machines={machines}
              canChangeAgent={false}
              open={runtimePickerOpen}
              onOpenChange={setRuntimePickerOpen}
              stopping={stopThread.isPending}
              activeSendMode={effectiveSendMode === "send" ? sendModePreference : effectiveSendMode}
              onChangeSendMode={setSendModePreference}
              onUpdateThread={handleUpdateThread}
              onStop={handleStopThread}
            />
            <WorkThreadComposer
              composerRef={composerRef}
              channelId={channelId}
              isWaitingInput={isWaitingInput}
              activeTurnId={thread.activeTurnId}
              threadPendingInput={visibleThreadPendingInput}
              basePlaceholder={baseComposerPlaceholder}
              replyTo={replyTo}
              onCancelReply={handleCancelReply}
              autoFocus={bp === "desktop"}
              deferEditorMount={isMobile}
              onAcceptSend={handleAcceptSend}
            />
          </>
        }
      />
    </WorkTurnRetryContext.Provider>
  )
}
