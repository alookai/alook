"use client"

import { useCallback, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { toast } from "sonner"
import {
  formatHandle,
  type WorkAttachmentRef,
  type WorkPendingInput,
  type WorkQueuedPrompt,
  type WorkThreadSummary,
} from "@alook/shared"
import type { ComposerHandle, ComposerSendMeta, SendAttachment } from "@/components/community/messages/composer/composer"
import { useLatestRef } from "@/hooks/use-latest-ref"
import type { useUploadFile } from "@/hooks/community/mutations"
import type { useSendWorkTurn } from "@/hooks/community/use-work-threads"
import { toastApiError } from "@/lib/api/client"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import type { ReplyTarget } from "@/lib/community/models/message"
import {
  clearPendingTerminalTurns,
  clearWorkLiveTurn,
  promoteOptimisticWorkLiveTurn,
  removeFailedLocalWorkTurns,
  restoreFailedLocalWorkTurns,
  rollbackOptimisticWorkLiveTurn,
  startOptimisticWorkLiveTurn,
  workStreamStore,
} from "@/stores/community/work-stream"
import type { WorkPendingInputResponse } from "./work-pending-input-card"
import { useWorkThreadPromptRestore } from "@/hooks/community/use-work-thread-prompt-restore"
import { resolvePendingInputAllowsFreeText } from "./work-thread-view-sections"

export function stripPreviewObjectUrls(attachments?: SendAttachment[]): SendAttachment[] | undefined {
  if (!attachments?.length) return undefined
  return attachments.map(({ previewObjectUrl: _revoked, ...rest }) => rest)
}

export async function uploadWorkAttachments(
  channelId: string,
  attachments: readonly SendAttachment[],
  cacheRef: RefObject<{ channelId: string; map: WeakMap<File, string> }>,
  uploadFile: ReturnType<typeof useUploadFile>,
): Promise<{ attachmentIds: string[]; attachmentRefs: WorkAttachmentRef[] }> {
  if (cacheRef.current.channelId !== channelId) {
    cacheRef.current = { channelId, map: new WeakMap() }
  }
  const uploadCache = cacheRef.current.map
  const uploaded = await Promise.all(attachments.map(async (att) => {
    const cached = uploadCache.get(att.file)
    const id = cached ?? (await uploadFile.mutateAsync({
      target: { dmId: channelId },
      file: att.file,
      thumbnailBlob: att.thumbnailBlob,
      width: att.width,
      height: att.height,
    })).id
    if (!cached) uploadCache.set(att.file, id)
    return {
      id,
      filename: att.file.name || "attachment",
      contentType: att.file.type || "application/octet-stream",
      size: att.file.size,
    } satisfies WorkAttachmentRef
  }))
  return { attachmentIds: uploaded.map((u) => u.id), attachmentRefs: uploaded }
}

export function clearUploadedWorkAttachmentCache(
  channelId: string,
  attachments: readonly SendAttachment[] | undefined,
  cacheRef: RefObject<{ channelId: string; map: WeakMap<File, string> }>,
): void {
  if (!attachments || cacheRef.current.channelId !== channelId) return
  for (const att of attachments) cacheRef.current.map.delete(att.file)
}

export function rollbackWorkChannelOptimisticSend(
  registry: CommunityDbRegistry | null | undefined,
  channelId: string,
  clientNonce: string | null,
  optimisticTurnId: string | null,
): void {
  if (optimisticTurnId) {
    rollbackOptimisticWorkLiveTurn(channelId, optimisticTurnId)
  }
  if (clientNonce && registry?.runtime) {
    registry.runtime.messageStream.actions.dispatch(
      { kind: "dm", id: channelId },
      { type: "terminalReject", nonce: clientNonce },
    )
  }
}

export function settleWorkOptimisticLiveTurn(
  channelId: string,
  optimisticTurnId: string | null,
  res: { localDispatched?: boolean; turnId?: string | null } | null | undefined,
): void {
  if (!optimisticTurnId) return
  if (res?.localDispatched || !res?.turnId) {
    rollbackOptimisticWorkLiveTurn(channelId, optimisticTurnId)
  } else {
    promoteOptimisticWorkLiveTurn(channelId, optimisticTurnId, res.turnId, "running")
  }
}

const MAX_WORK_ATTACHMENTS = 10
export const OPTIMISTIC_QUEUE_ID_PREFIX = "opt-q-"
const EMPTY_OPTIMISTIC_QUEUED: readonly WorkQueuedPrompt[] = []
const EMPTY_CLEARED_MESSAGE_IDS: ReadonlySet<string> = new Set()

export type RetryableWorkUserMessage = {
  id: string
  seq?: number
  content: string
  clientNonce?: string
  attachments?: WorkAttachmentRef[]
}

export function isRenderablePendingInput(
  pendingInput: WorkPendingInput | null | undefined,
): pendingInput is WorkPendingInput {
  if (!pendingInput) return false
  const kind: string = pendingInput.kind
  return kind !== "approval"
}

function queuedPromptFingerprint(item: WorkQueuedPrompt): string {
  const atts = item.attachments?.map((a) => `${a.filename}:${a.size}`).join(",") ?? ""
  return `${item.content}\0${atts}`
}

export function dedupeOptimisticQueuedPrompts(
  serverQueuedPrompts: readonly WorkQueuedPrompt[],
  optimisticQueuedPrompts: readonly WorkQueuedPrompt[],
): readonly WorkQueuedPrompt[] {
  if (optimisticQueuedPrompts.length === 0 || serverQueuedPrompts.length === 0) {
    return optimisticQueuedPrompts
  }
  const serverCounts = new Map<string, number>()
  for (const item of serverQueuedPrompts) {
    const key = queuedPromptFingerprint(item)
    serverCounts.set(key, (serverCounts.get(key) ?? 0) + 1)
  }
  return optimisticQueuedPrompts.filter((item) => {
    const key = queuedPromptFingerprint(item)
    const remaining = serverCounts.get(key) ?? 0
    if (remaining > 0) {
      serverCounts.set(key, remaining - 1)
      return false
    }
    return true
  })
}

export function useWorkThreadSend({
  channelId,
  thread,
  dmStreamScope,
  currentUser,
  registry,
  composerRef,
  machineOnline,
  machineReconnecting = false,
  effectiveSendMode,
  replyTo,
  lastRetryableUserMessage,
  failedTurnMessageIdsAfterRetryable,
  sendTurn,
  uploadFile,
  onRespondPendingInput,
  setReplyState,
  onLocalSubmit,
}: {
  channelId: string
  thread: WorkThreadSummary | null
  dmStreamScope: { kind: "dm"; id: string }
  currentUser: { id: string; name: string; discriminator?: string | null; avatar?: string | null }
  registry: CommunityDbRegistry | null
  composerRef: RefObject<ComposerHandle | null>
  machineOnline: boolean
  machineReconnecting?: boolean
  effectiveSendMode: "send" | "steer" | "queue"
  replyTo: ReplyTarget | null
  lastRetryableUserMessage: RetryableWorkUserMessage | null
  failedTurnMessageIdsAfterRetryable: readonly string[]
  sendTurn: ReturnType<typeof useSendWorkTurn>
  uploadFile: ReturnType<typeof useUploadFile>
  onRespondPendingInput: (payload: WorkPendingInputResponse) => Promise<void>
  setReplyState: Dispatch<SetStateAction<{ channelId: string; target: ReplyTarget | null }>>
  onLocalSubmit: () => void
}) {
  const channelIdRef = useLatestRef(channelId)
  const uploadedIdsRef = useRef<{ channelId: string; map: WeakMap<File, string> }>({
    channelId,
    map: new WeakMap(),
  })
  const pendingNonceRef = useRef<{ channelId: string; fingerprint: string; clientNonce: string } | null>(null)
  const optimisticIdleSendInFlightRef = useRef<Set<string>>(new Set())
  const [optimisticQueuedByChannel, setOptimisticQueuedByChannel] = useState<
    Readonly<Record<string, readonly WorkQueuedPrompt[]>>
  >({})
  const [optimisticallyClearedByChannel, setOptimisticallyClearedByChannel] = useState<
    Readonly<Record<string, ReadonlySet<string>>>
  >({})

  const addOptimisticallyClearedMessageIds = useCallback((targetChannelId: string, messageIds: readonly string[]) => {
    if (messageIds.length === 0) return
    setOptimisticallyClearedByChannel((prev) => {
      const existing = prev[targetChannelId]
      const nextSet = new Set(existing)
      let changed = false
      for (const id of messageIds) {
        if (!nextSet.has(id)) {
          nextSet.add(id)
          changed = true
        }
      }
      if (!changed) return prev
      return { ...prev, [targetChannelId]: nextSet }
    })
  }, [])

  const removeOptimisticallyClearedMessageIds = useCallback((targetChannelId: string, messageIds: readonly string[]) => {
    if (messageIds.length === 0) return
    setOptimisticallyClearedByChannel((prev) => {
      const existing = prev[targetChannelId]
      if (!existing || existing.size === 0) return prev
      const nextSet = new Set(existing)
      let changed = false
      for (const id of messageIds) {
        if (nextSet.delete(id)) changed = true
      }
      if (!changed) return prev
      if (nextSet.size === 0) {
        const next = { ...prev }
        delete next[targetChannelId]
        return next
      }
      return { ...prev, [targetChannelId]: nextSet }
    })
  }, [])

  const removeOptimisticQueuedPrompt = useCallback((targetChannelId: string, queueId: string) => {
    setOptimisticQueuedByChannel((prev) => {
      const existing = prev[targetChannelId]
      if (!existing || !existing.some((item) => item.id === queueId)) return prev
      const nextList = existing.filter((item) => item.id !== queueId)
      if (nextList.length === 0) {
        const next = { ...prev }
        delete next[targetChannelId]
        return next
      }
      return { ...prev, [targetChannelId]: nextList }
    })
  }, [])

  const restoreFailedPrompt = useCallback(
    (targetChannelId: string, promptText: string, failedAttachments?: SendAttachment[]) => {
      if ((!promptText && !failedAttachments?.length) || channelIdRef.current !== targetChannelId) return
      const handle = composerRef.current
      if (!handle || !handle.isEmpty()) return
      handle.restoreDraft(promptText, failedAttachments)
    },
    [channelIdRef, composerRef],
  )

  useWorkThreadPromptRestore(channelId, composerRef)

  const handleAcceptSend = useCallback(
    (
      markdown: string,
      attachments?: SendAttachment[],
      _mentionType?: "everyone",
      meta?: ComposerSendMeta,
    ): boolean => {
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
          toast.error(
            machineReconnecting
              ? "Machine is reconnecting — try again in a moment."
              : "Machine offline — reconnect to reply.",
          )
          return false
        }
        void onRespondPendingInput({
          requestId: activePendingInput.requestId,
          turnId: activePendingInput.turnId,
          ...(activePendingInput.kind === "question" ? {} : { approved: false }),
          text: trimmed,
        }).catch(() => {
          restoreFailedPrompt(channelId, markdown)
        })
        return true
      }
      if (attachments && attachments.length > MAX_WORK_ATTACHMENTS) {
        toast.error(`You can attach at most ${MAX_WORK_ATTACHMENTS} files per turn.`)
        return false
      }
      if (!trimmed && (!attachments || attachments.length === 0)) return false

      const sendMode = effectiveSendMode
      const isOptimisticIdleSend = sendMode === "send"
      const hasOptimisticUserBubble = sendMode === "send" || sendMode === "steer"
      const isOptimisticQueue = sendMode === "queue"
      if (!machineOnline && (sendMode === "send" || sendMode === "steer")) {
        toast.error(
          machineReconnecting
            ? "Machine is reconnecting — try again in a moment."
            : sendMode === "steer"
              ? "Machine offline — reconnect to steer."
              : "Machine offline — reconnect to send.",
        )
        return false
      }
      if (isOptimisticIdleSend && (optimisticIdleSendInFlightRef.current.has(channelId) || live?.optimisticPending)) {
        return false
      }

      const effectiveReplyTo = replyTo
      const effectiveReplyToId = effectiveReplyTo?.id ?? meta?.inferredReplyToId
      const attachmentFingerprint = (attachments ?? [])
        .map((att) => `${att.file.name}:${att.file.size}:${att.file.lastModified}`)
        .join(",")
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
      const optimisticQueueId = isOptimisticQueue ? `${OPTIMISTIC_QUEUE_ID_PREFIX}${crypto.randomUUID()}` : null
      if (isOptimisticIdleSend) {
        optimisticIdleSendInFlightRef.current.add(channelId)
      }

      setReplyState((prev) => (prev.channelId === channelId ? { channelId, target: null } : prev))
      if (channelIdRef.current === channelId) {
        onLocalSubmit()
      }

      if (hasOptimisticUserBubble) {
        clearPendingTerminalTurns(channelId)
      }
      if (hasOptimisticUserBubble && registry?.runtime) {
        acceptMessageIntent(
          registry.runtime,
          dmStreamScope,
          {
            content: trimmed,
            author: {
              id: currentUser.id,
              name: currentUser.name,
              avatar: currentUser.avatar ?? "",
            },
            ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
            nonce: clientNonce,
            attachments,
          },
        )
      }
      if (isOptimisticIdleSend && optimisticTurnId) {
        startOptimisticWorkLiveTurn(channelId, optimisticTurnId, {
          sessionPhase: "reading",
          optimisticPending: true,
        })
      }
      if (optimisticQueueId) {
        const optimisticItem: WorkQueuedPrompt = {
          id: optimisticQueueId,
          content: trimmed,
          createdAt: new Date().toISOString(),
          ...(attachments?.length
            ? {
                attachments: attachments.map((att, idx) => ({
                  id: `${optimisticQueueId}-att-${idx}`,
                  filename: att.file.name || "attachment",
                  contentType: att.file.type || "application/octet-stream",
                  size: att.file.size,
                })),
              }
            : {}),
        }
        setOptimisticQueuedByChannel((prev) => ({
          ...prev,
          [channelId]: [...(prev[channelId] ?? []), optimisticItem],
        }))
      }

      const rollbackOptimisticSend = () => {
        if (optimisticQueueId) {
          removeOptimisticQueuedPrompt(channelId, optimisticQueueId)
        }
        rollbackWorkChannelOptimisticSend(
          registry,
          channelId,
          hasOptimisticUserBubble ? clientNonce : null,
          optimisticTurnId,
        )
      }

      void (async () => {
        try {
          let attachmentIds: string[] | undefined
          let attachmentRefs: WorkAttachmentRef[] | undefined
          if (attachments && attachments.length > 0) {
            try {
              const uploaded = await uploadWorkAttachments(channelId, attachments, uploadedIdsRef, uploadFile)
              attachmentIds = uploaded.attachmentIds
              attachmentRefs = uploaded.attachmentRefs
            } catch (err) {
              rollbackOptimisticSend()
              restoreFailedPrompt(channelId, markdown, stripPreviewObjectUrls(attachments))
              toastApiError(err, "Failed to upload attachment")
              return
            }
          }
          try {
            const ownerHandle = currentUser.name && currentUser.discriminator
              ? formatHandle(currentUser.name, currentUser.discriminator)
              : undefined
            const res = await sendTurn.mutateAsync({
              channelId,
              content: trimmed,
              clientNonce,
              ...(sendMode !== "send" ? { mode: sendMode } : {}),
              ...(attachmentIds?.length ? { attachments: attachmentIds } : {}),
              ...(attachmentRefs?.length ? { attachmentRefs } : {}),
              ...(effectiveReplyToId ? { replyToId: effectiveReplyToId } : {}),
              ...(ownerHandle ? { ownerHandle } : {}),
            })
            if (!isOptimisticIdleSend && pendingNonceRef.current?.channelId === channelId) {
              pendingNonceRef.current = null
            }
            settleWorkOptimisticLiveTurn(channelId, optimisticTurnId, res)
            clearUploadedWorkAttachmentCache(channelId, attachments, uploadedIdsRef)
          } catch (err) {
            rollbackOptimisticSend()
            restoreFailedPrompt(channelId, markdown, stripPreviewObjectUrls(attachments))
            toastApiError(err, sendMode === "queue" ? "Failed to queue prompt" : "Failed to send prompt")
          }
        } finally {
          if (attachments?.length && !(hasOptimisticUserBubble && registry?.runtime)) {
            for (const att of attachments) {
              if (att.previewObjectUrl) URL.revokeObjectURL(att.previewObjectUrl)
            }
          }
          if (isOptimisticIdleSend) {
            optimisticIdleSendInFlightRef.current.delete(channelId)
          }
          if (optimisticQueueId) {
            removeOptimisticQueuedPrompt(channelId, optimisticQueueId)
          }
        }
      })()

      return true
    },
    [
      channelId,
      channelIdRef,
      currentUser.avatar,
      currentUser.discriminator,
      currentUser.id,
      currentUser.name,
      dmStreamScope,
      effectiveSendMode,
      machineOnline,
      machineReconnecting,
      onLocalSubmit,
      onRespondPendingInput,
      registry,
      removeOptimisticQueuedPrompt,
      replyTo,
      restoreFailedPrompt,
      sendTurn,
      setReplyState,
      thread,
      uploadFile,
    ],
  )

  const handleRetryFailedTurn = useCallback(() => {
    if (!thread || !lastRetryableUserMessage || !machineOnline || sendTurn.isPending) return
    const live = workStreamStore.state.get(channelId)
    if (optimisticIdleSendInFlightRef.current.has(channelId) || live?.optimisticPending) {
      return
    }
    const retryMsg = lastRetryableUserMessage
    const failedMessageIdsToClear = failedTurnMessageIdsAfterRetryable.slice()
    const suppressedLocalFailed = removeFailedLocalWorkTurns(channelId)
    const suppressedLocalTurnIds = suppressedLocalFailed.liveTurn ? [suppressedLocalFailed.liveTurn.turnId] : []
    const optimisticTurnId = `opt-retry-${crypto.randomUUID()}`
    optimisticIdleSendInFlightRef.current.add(channelId)

    if (channelIdRef.current === channelId) {
      onLocalSubmit()
    }
    if (failedMessageIdsToClear.length > 0) {
      addOptimisticallyClearedMessageIds(channelId, failedMessageIdsToClear)
    }
    startOptimisticWorkLiveTurn(channelId, optimisticTurnId, {
      sessionPhase: "reading",
      optimisticPending: true,
    })

    let rolledBack = false
    const rollbackRetry = () => {
      if (rolledBack) return
      rolledBack = true
      rollbackOptimisticWorkLiveTurn(channelId, optimisticTurnId)
      restoreFailedLocalWorkTurns(channelId, suppressedLocalFailed)
      if (failedMessageIdsToClear.length > 0) {
        removeOptimisticallyClearedMessageIds(channelId, failedMessageIdsToClear)
      }
    }

    void (async () => {
      try {
        const res = await sendTurn.mutateAsync({
          channelId,
          content: retryMsg.content,
          retryMessageId: retryMsg.id,
          ...(retryMsg.clientNonce ? { retryClientNonce: retryMsg.clientNonce } : {}),
          ...(retryMsg.attachments?.length ? { attachmentRefs: retryMsg.attachments } : {}),
          ...(suppressedLocalTurnIds.length > 0 ? { priorTurnIds: suppressedLocalTurnIds } : {}),
          onLocalHardReject: rollbackRetry,
        })
        if (res?.localDispatched) {
          rollbackOptimisticWorkLiveTurn(channelId, optimisticTurnId)
        } else {
          for (const turnId of suppressedLocalTurnIds) {
            clearWorkLiveTurn(channelId, turnId)
          }
          if (Array.isArray(res?.clearedMessageIds) && failedMessageIdsToClear.length > 0) {
            const serverCleared = new Set(res.clearedMessageIds)
            const notCleared = failedMessageIdsToClear.filter((id) => !serverCleared.has(id))
            if (notCleared.length > 0) {
              removeOptimisticallyClearedMessageIds(channelId, notCleared)
            }
          }
          if (res?.turnId) {
            promoteOptimisticWorkLiveTurn(channelId, optimisticTurnId, res.turnId, "running")
          } else {
            rollbackOptimisticWorkLiveTurn(channelId, optimisticTurnId)
          }
        }
      } catch (err) {
        rollbackRetry()
        toastApiError(err, "Failed to retry prompt")
      } finally {
        optimisticIdleSendInFlightRef.current.delete(channelId)
      }
    })()
  }, [
    addOptimisticallyClearedMessageIds,
    channelId,
    channelIdRef,
    failedTurnMessageIdsAfterRetryable,
    lastRetryableUserMessage,
    machineOnline,
    onLocalSubmit,
    removeOptimisticallyClearedMessageIds,
    sendTurn,
    thread,
  ])

  const optimisticQueuedPrompts = useMemo(
    () => optimisticQueuedByChannel[channelId] ?? EMPTY_OPTIMISTIC_QUEUED,
    [channelId, optimisticQueuedByChannel],
  )
  const optimisticallyClearedMessageIds = useMemo(
    () => optimisticallyClearedByChannel[channelId] ?? EMPTY_CLEARED_MESSAGE_IDS,
    [channelId, optimisticallyClearedByChannel],
  )

  return {
    handleAcceptSend,
    handleRetryFailedTurn,
    optimisticQueuedPrompts,
    optimisticallyClearedMessageIds,
  }
}
