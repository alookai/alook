"use client"

import { useCallback, useMemo, useRef, useState } from "react"
import { toast } from "sonner"
import {
  isPresenceOnline,
  isSilentCompletedWorkTurn,
  WORK_THREAD_TITLE_MAX_LENGTH,
  type WorkAttachmentRef,
  type WorkQueuedPrompt,
} from "@alook/shared"
import { GitBranch, PinOff } from "lucide-react"
import {
  Archive,
  ArchiveRestore,
  MoreHorizontal,
  Pencil,
  Pin,
  Pointer,
  Square,
  Trash2,
  Users,
} from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { ConversationSurface } from "@/components/community/channels/conversation-surface"
import { buildMessageListProps } from "@/components/community/channels/build-message-list-props"
import { MessageHeader, MessageHeaderMobileBack } from "@/components/community/channels/message-header"
import type { ComposerHandle } from "@/components/community/messages/composer/composer"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import { useCurrentUser } from "@/contexts/community/current-user"
import { useConversationActivity } from "@/contexts/view-activity"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useBots } from "@/hooks/community/use-bots"
import { useMachines } from "@/hooks/community/use-machines"
import { useDmMessages } from "@/hooks/community/use-messages"
import { useTimelineReadObserver } from "@/hooks/community/use-read-observer"
import { useAddReactionApi, useDeleteMessage, useToggleReactionApi, useUploadFile } from "@/hooks/community/mutations"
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
import { buildTextSelectionQuote, type BlockQuotePayload, type QuotableMessageSnapshot } from "@/lib/community/messages/message-selection-quote"
import { avatarInitial } from "@/lib/community/media/avatar"
import { formatWorkTurnCopyText } from "@/lib/community/work/work-turn-presentation"
import { materializeMessageStream, type CanonicalMessage } from "@/lib/community/messages/message-stream"
import type { Msg, ReplyTarget } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import { useMessageOverlayIds } from "@/stores/community/message-stream"
import { isImeComposingKeyEvent, useWorkEscapeStop } from "@/hooks/community/use-work-escape-stop"
import { useWorkFooterTrayInset } from "@/hooks/community/use-work-footer-tray-inset"
import { isWorkThreadActiveStatus } from "@/lib/community/ws/work-events"
import { toastApiError } from "@/lib/api/client"
import { useUiHandlers } from "@/stores/community"
import {
  useWorkLiveTurnId,
  useWorkLiveTurnTerminalId,
  useWorkPendingTerminalTurns,
  workStreamStore,
} from "@/stores/community/work-stream"
import {
  dedupeOptimisticQueuedPrompts,
  isRenderablePendingInput,
  OPTIMISTIC_QUEUE_ID_PREFIX,
  useWorkThreadSend,
  type RetryableWorkUserMessage,
} from "./use-work-thread-send"
import { rememberWorkRuntimeDefaults } from "./work-draft-store"
import type { WorkPendingInputResponse } from "./work-pending-input-card"
import { WorkMachineLabel } from "./work-running-bars"
import { WorkThreadRuntimeBar } from "./work-thread-runtime-bar"
import {
  WorkFooterTrays,
  WorkHeaderWaitingBadge,
  WorkLiveSnapshotSync,
  WorkLiveTurnRow,
  WorkPendingTerminalTurnRow,
  WorkThreadComposer,
  WorkThreadFooterBanners,
  WorkThreadMembersPanel,
  WorkThreadTypingIndicator,
} from "./work-thread-view-sections"
import { WorkTurnRetryContext, type WorkTurnRetryContextValue } from "./work-turn-retry-context"

const EMPTY_QUEUED_PROMPTS: readonly WorkQueuedPrompt[] = []
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()
const EMPTY_STRING_ARRAY: readonly string[] = []
const ignoreOpenThread = () => {}

function toWorkAttachmentRefs(attachments: Msg["attachments"]): WorkAttachmentRef[] | undefined {
  if (!attachments || attachments.length === 0) return undefined
  const refs: WorkAttachmentRef[] = []
  for (const att of attachments) {
    if (!att.id) continue
    refs.push({
      id: att.id,
      filename: att.name || "attachment",
      contentType: att.contentType || "application/octet-stream",
      size: att.sizeBytes ?? 0,
    })
  }
  return refs.length > 0 ? refs : undefined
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
const EMPTY_OWNER_BOT_MEMBERS: Member[] = []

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
  const { bots } = useBots()
  const ownerBotMembers = useMemo<Member[]>(() => {
    const members: Member[] = []
    for (const bot of bots) {
      if (bot.isActive === false || !bot.discriminator) continue
      members.push({
        id: bot.id,
        userId: bot.id,
        name: bot.name,
        discriminator: bot.discriminator,
        avatar: bot.image ?? avatarInitial(bot.name),
        avatarVersion: bot.avatarVersion,
        status: bot.presence ?? "offline",
        statusEmoji: bot.statusEmoji ?? null,
        statusText: bot.statusText ?? "",
        sub: "",
        role: "member",
        kind: "bot",
      })
    }
    return members.length > 0 ? members : EMPTY_OWNER_BOT_MEMBERS
  }, [bots])
  const ownerBotById = useMemo(
    () => new Map(ownerBotMembers.map((bot) => [bot.userId, bot])),
    [ownerBotMembers],
  )
  const threadsQuery = useWorkThreads()
  const thread = useMemo(() => threadsQuery.data?.threads.find((t) => t.channelId === channelId) ?? null, [channelId, threadsQuery.data?.threads])
  const project = useMemo(
    () => (thread?.projectId ? threadsQuery.data?.projects.find((p) => p.id === thread.projectId) ?? null : null),
    [thread?.projectId, threadsQuery.data?.projects],
  )
  const dmFeed = useDmMessages(channelId, { viewerUserId: currentUser.id })
  const [scrollRootEl, setScrollRootEl] = useState<HTMLDivElement | null>(null)
  const readActive = routeCommitted && conversationActive
  const refetchDmFeed = dmFeed.refetch
  const catchUpReadObserver = useCallback(() => refetchDmFeed(), [refetchDmFeed])
  useTimelineReadObserver({
    channelId: readActive ? channelId : null,
    messages: dmFeed.messages,
    scrollRootEl,
    snapshotStatus: dmFeed.readSnapshotFetching || dmFeed.entryBoundaryPending
      ? "pending"
      : dmFeed.readSnapshot
        ? "ready"
        : "error",
    feedStatus: dmFeed.isPending
      ? "pending"
      : dmFeed.isError
        ? "error"
        : "ready",
    tailAttached: !dmFeed.hasMoreNewer,
    confirmedSeq: dmFeed.readSnapshot?.lastReadSeq ?? 0,
    catchUp: catchUpReadObserver,
    includeOwnWorkTurns: true,
  })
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
  const optimisticTempIds = useMemo(() => {
    const ids = new Set<string>()
    for (const entry of dmOverlay.outboxByNonce.values()) {
      ids.add(entry.tempId)
    }
    return ids
  }, [dmOverlay.outboxByNonce])
  const liveTurnId = useWorkLiveTurnId(channelId)
  const liveTurnTerminalId = useWorkLiveTurnTerminalId(channelId)
  const pendingTerminalTurns = useWorkPendingTerminalTurns(channelId)
  const wsConnectionStatus = useWorkWsConnectionStatus()
  const uploadFile = useUploadFile()
  const toggleReaction = useToggleReactionApi()
  const addReaction = useAddReactionApi()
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
  const [membersPanelState, setMembersPanelState] = useState<{ channelId: string; open: boolean }>({
    channelId,
    open: false,
  })
  const [runtimePickerState, setRuntimePickerState] = useState<{ channelId: string; open: boolean }>({
    channelId,
    open: false,
  })
  const [localSubmitVersion, setLocalSubmitVersion] = useState(0)
  const [removingQueueState, setRemovingQueueState] = useState<{ channelId: string; ids: ReadonlySet<string> }>(() => ({
    channelId,
    ids: new Set(),
  }))

  const renaming = renameState.channelId === channelId && renameState.active
  const renameDraft = renameState.channelId === channelId ? renameState.draft : ""
  const replyTo = replyState.channelId === channelId ? replyState.target : null
  const membersOpen = membersPanelState.channelId === channelId && membersPanelState.open
  const setMembersOpen = useCallback(
    (open: boolean) => {
      setMembersPanelState({ channelId, open })
    },
    [channelId],
  )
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

  const lastRetryableUserMessage = useMemo<RetryableWorkUserMessage | null>(() => {
    if (dmOverlay.outboxByNonce.size > 0) return null
    for (let i = dmFeed.messages.length - 1; i >= 0; i -= 1) {
      const msg = dmFeed.messages[i]!
      if (
        msg.workTurn
        || msg.deletedAt
        || msg.type === "system"
        || (msg.authorId !== undefined && msg.authorId !== currentUser.id)
      ) {
        continue
      }
      if (
        !msg.id
        || msg.failed
        || optimisticTempIds.has(msg.id)
        || msg.id.startsWith("opt:")
        || msg.id.startsWith("optimistic:")
      ) {
        return null
      }
      const text = (msg.content ?? "").trim()
      const attachments = toWorkAttachmentRefs(msg.attachments)
      if (text || attachments?.length) {
        return {
          id: msg.id,
          ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
          content: msg.content ?? "",
          ...(msg.clientNonce ? { clientNonce: msg.clientNonce } : {}),
          ...(attachments?.length ? { attachments } : {}),
        }
      }
      return null
    }
    return null
  }, [currentUser.id, dmFeed.messages, dmOverlay.outboxByNonce.size, optimisticTempIds])

  const failedTurnMessageIdsAfterRetryable = useMemo(() => {
    if (!lastRetryableUserMessage) return EMPTY_STRING_ARRAY
    const retryIdx = dmFeed.messages.findIndex((msg) => msg.id === lastRetryableUserMessage.id)
    if (retryIdx < 0) return EMPTY_STRING_ARRAY
    const ids: string[] = []
    for (let i = retryIdx + 1; i < dmFeed.messages.length; i += 1) {
      const msg = dmFeed.messages[i]!
      if (!msg.deletedAt && msg.workTurn?.status === "failed") {
        ids.push(msg.id)
      }
    }
    return ids.length > 0 ? ids : EMPTY_STRING_ARRAY
  }, [dmFeed.messages, lastRetryableUserMessage])

  const handleQuote = useCallback((messageId: string, quotedText: string) => {
    const quote = buildTextSelectionQuote(messageId.startsWith("live:") ? null : messageId, quotedText)
    if (quote) { composerRef.current?.insertQuote(quote); composerRef.current?.focusEditor() }
  }, [])
  const handleQuoteBlock = useCallback((messageId: string, block: BlockQuotePayload) => {
    composerRef.current?.insertQuote({ ...block, messageId: messageId.startsWith("live:") ? null : messageId })
    composerRef.current?.focusEditor()
  }, [])
  const resolveExtraQuotableMessage = useCallback((messageId: string): QuotableMessageSnapshot | null => {
    if (!thread || !messageId.startsWith("live:")) return null
    const turnId = messageId.slice("live:".length)
    const pendingMatch = visiblePendingTerminals.find((turn) => turn.turnId === turnId)
    const live = workStreamStore.state.get(channelId)
    const liveMatch = live && (live.turnId === turnId || (!live.turnId && turnId === (thread.activeTurnId ?? "turn")))
      ? live
      : null
    const turn = pendingMatch ?? liveMatch
    if (!turn) return null
    const text = formatWorkTurnCopyText(turn.blocks, turn.terminal?.finalText) || turn.terminal?.error || ""
    return {
      id: messageId,
      authorName: compactRuntimeLabel(thread.runtime),
      text,
    }
  }, [channelId, thread, visiblePendingTerminals])
  const handleToggleReaction = useCallback(
    (messageId: string, emoji: string) => toggleReaction({ dmId: channelId, messageId, emoji, userId: currentUser.id }),
    [channelId, currentUser.id, toggleReaction],
  )
  const handleReact = useCallback(
    (messageId: string, emoji: string) => addReaction({ dmId: channelId, messageId, emoji, userId: currentUser.id }),
    [addReaction, channelId, currentUser.id],
  )
  const resolveUserName = useCallback(
    (userId: string) => {
      if (userId === currentUser.id) return currentUser.name || "You"
      return ownerBotById.get(userId)?.name ?? registry?.collections.profiles.get(userId)?.name ?? userId
    },
    [currentUser.id, currentUser.name, ownerBotById, registry],
  )
  const handleReply = useCallback((messageId: string) => {
    const msg = dmFeed.messages.find((m) => m.id === messageId)
    if (!msg) return
    const text = (msg.content ?? "").trim() || (msg.workTurn ? formatWorkTurnFallbackText(msg.workTurn) : "")
    const authorId = msg.workTurn ? undefined : (msg.authorId ?? currentUser.id)
    setReplyState({
      channelId,
      target: {
        id: msg.id,
        ...(authorId ? { authorId } : {}),
        authorName: msg.workTurn
          ? compactRuntimeLabel(msg.workTurn.runtime)
          : (msg.authorName || resolveUserName(authorId ?? currentUser.id)),
        text,
      },
    })
    composerRef.current?.focusEditor()
  }, [channelId, currentUser.id, dmFeed.messages, resolveUserName])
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
    if (queueId.startsWith(OPTIMISTIC_QUEUE_ID_PREFIX)) return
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
      ? "steer"
      : "queue"

  if (runtimePickerState.open && (runtimePickerState.channelId !== channelId || isActiveThread)) {
    setRuntimePickerState({ channelId, open: false })
  }
  const runtimePickerOpen = !isActiveThread && runtimePickerState.channelId === channelId && runtimePickerState.open
  const setRuntimePickerOpen = useCallback(
    (open: boolean) => {
      setRuntimePickerState({ channelId, open: open && !isActiveThread })
    },
    [channelId, isActiveThread],
  )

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

  const handleLocalSubmit = useCallback(() => {
    setLocalSubmitVersion((v) => v + 1)
  }, [])

  const {
    handleAcceptSend,
    handleRetryFailedTurn,
    optimisticQueuedPrompts,
    optimisticallyClearedMessageIds,
  } = useWorkThreadSend({
    channelId,
    thread,
    dmStreamScope,
    currentUser,
    registry,
    composerRef,
    machineOnline,
    effectiveSendMode,
    replyTo,
    lastRetryableUserMessage,
    failedTurnMessageIdsAfterRetryable,
    sendTurn,
    uploadFile,
    onRespondPendingInput: handleRespondPendingInput,
    setReplyState,
    onLocalSubmit: handleLocalSubmit,
  })

  const visibleMessages = useMemo(() => {
    const base = dmFeed.messages.length > 0 ? dmFeed.messages : optimisticPreEntryMessages
    if (base.length === 0) return base
    const isHidden = (msg: (typeof base)[number]) =>
      Boolean(msg.deletedAt)
      || optimisticallyClearedMessageIds.has(msg.id)
      || Boolean(
        msg.workTurn
        && isSilentCompletedWorkTurn({
          status: msg.workTurn.status,
          finalText: msg.content ?? "",
          blocks: msg.workTurn.blocks,
          error: msg.workTurn.error,
          attachmentCount: msg.attachments?.length ?? 0,
        }),
      )
    let needsFilter = false
    for (const msg of base) {
      if (isHidden(msg)) {
        needsFilter = true
        break
      }
    }
    if (!needsFilter) return base
    return base.filter((msg) => !isHidden(msg))
  }, [dmFeed.messages, optimisticPreEntryMessages, optimisticallyClearedMessageIds])

  const activeTurnPersisted = Boolean(thread?.activeTurnId && persistedTurnIds.has(thread.activeTurnId))
  const liveTurnPersisted = Boolean(liveTurnId && persistedTurnIds.has(liveTurnId))
  const showLiveTurn = Boolean(thread && ((isActiveThread && !activeTurnPersisted) || (liveTurnId && !liveTurnPersisted)))
  const lastMsg = visibleMessages.at(-1)
  const retryDisabled = !machineOnline || sendTurn.isPending
  const retryDisabledReason = !machineOnline ? "Machine offline" : undefined
  const retryablePersistedMessageId =
    !isActiveThread
    && !showLiveTurn
    && visiblePendingTerminals.length === 0
    && lastMsg?.workTurn?.status === "failed"
    && lastRetryableUserMessage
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
  const serverQueuedPrompts = thread.queuedPrompts ?? EMPTY_QUEUED_PROMPTS
  const pendingOptimisticQueued = dedupeOptimisticQueuedPrompts(serverQueuedPrompts, optimisticQueuedPrompts)
  const queuedPrompts = pendingOptimisticQueued.length > 0
    ? [...serverQueuedPrompts, ...pendingOptimisticQueued]
    : serverQueuedPrompts
  const effectiveRemovingQueueIds = pendingOptimisticQueued.length > 0
    ? new Set([...removingQueueIds, ...pendingOptimisticQueued.map((item) => item.id)])
    : removingQueueIds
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
        : ownerBotMembers.length > 0 && machineOnline
          ? `Ask ${compactRuntime}, or @bot to jump in…`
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
                  className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-md bg-muted text-foreground transition-transform active:translate-y-0.5 disabled:cursor-default disabled:active:translate-y-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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
              <div className="flex items-center gap-0.5 sm:gap-1">
                {isActive && (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={stopThread.isPending}
                          title="Stop (Esc)"
                          data-testid="work-thread-stop-button"
                          className="h-8 min-h-8 shrink-0 gap-1.5 border border-destructive/25 px-2.5 text-xs font-medium text-destructive hover:bg-destructive/10 hover:text-destructive sm:h-7 sm:min-h-0"
                          onClick={handleStopThread}
                        />
                      }
                    >
                      <Square className="size-2.5 fill-current" />
                      <span>{stopThread.isPending ? "Stopping…" : "Stop"}</span>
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
                  onClick={() => setMembersOpen(!membersOpen)}
                  tooltip="Members"
                  className={cn(
                    "text-muted-foreground hover:text-foreground",
                    membersOpen && "bg-accent text-foreground",
                  )}
                >
                  <Users className="size-4" />
                </IconButton>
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
              </div>
            }
          />
        }
        messageListProps={{
          ...buildMessageListProps(dmFeed),
          variant: "dm",
          channel: thread.title || "Thread",
          messages: visibleMessages,
          newDividerBefore: dmFeed.newBoundary?.target?.id,
          onScrollRoot: setScrollRootEl,
          historyStartKnown: dmFeed.historyStartKnown || (dmFeed.isLoading && dmOverlay.outboxByNonce.size > 0),
          loading: dmFeed.isLoading && visibleMessages.length === 0 && !showLiveTurn && visiblePendingTerminals.length === 0,
          retryingInitialLoad: dmFeed.isFetching,
          localSubmitVersion,
          onOpenThread: ignoreOpenThread,
          onToggleReaction: handleToggleReaction,
          onReact: handleReact,
          onReply: handleReply,
          onCopy: handleCopy,
          onQuote: handleQuote,
          onQuoteBlock: handleQuoteBlock,
          resolveExtraQuotableMessage,
          disableForward: true,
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
                  onQuoteBlock={handleQuoteBlock}
                  onOpenProfile={uiHandlers.openProfile}
                  onRetryFailed={
                    !isActive && !showLiveTurn && idx === visiblePendingTerminals.length - 1 && lastRetryableUserMessage
                      ? handleRetryFailedTurn
                      : undefined
                  }
                  retryDisabled={retryDisabled}
                  retryDisabledReason={retryDisabledReason}
                />
              ))}
              <WorkLiveTurnRow
                channelId={channelId}
                thread={thread}
                persistedTurnIds={persistedTurnIds}
                isMobile={isMobile}
                onQuoteBlock={handleQuoteBlock}
                onOpenProfile={uiHandlers.openProfile}
                onRetryFailed={lastRetryableUserMessage ? handleRetryFailedTurn : undefined}
                retryDisabled={retryDisabled}
                retryDisabledReason={retryDisabledReason}
              />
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
                className="grid size-12 cursor-pointer place-items-center rounded-xl bg-secondary text-foreground transition-transform active:translate-y-0.5 disabled:cursor-default disabled:active:translate-y-0 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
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
              <WorkThreadFooterBanners
                showOfflineBanner={Boolean(showOfflineBanner)}
                showReconnectingBanner={Boolean(showReconnectingBanner)}
                showThreadError={showThreadError}
                machineDisplayName={activeMachine?.displayName ?? "Machine"}
                lastError={thread.lastError}
                hasRetryablePrompt={Boolean(lastRetryableUserMessage)}
                retryDisabled={retryDisabled}
                retryDisabledReason={retryDisabledReason}
                onRetryFailedTurn={handleRetryFailedTurn}
              />
              <WorkFooterTrays
                key={channelId}
                channelId={channelId}
                isActive={isActive}
                isWaitingInput={isWaitingInput}
                activeTurnId={thread.activeTurnId}
                queuedPrompts={queuedPrompts}
                removingQueueIds={effectiveRemovingQueueIds}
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
              onUpdateThread={handleUpdateThread}
              trailing={
                <WorkThreadTypingIndicator
                  channelId={channelId}
                  resolveUserName={resolveUserName}
                />
              }
            />
            <WorkThreadComposer
              composerRef={composerRef}
              channelId={channelId}
              members={ownerBotMembers}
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
        sidePanel={
          <WorkThreadMembersPanel
            channelId={channelId}
            open={membersOpen}
            currentUserId={currentUser.id}
            onOpenChange={setMembersOpen}
            onOpenProfile={uiHandlers.openProfile}
          />
        }
      />
    </WorkTurnRetryContext.Provider>
  )
}
