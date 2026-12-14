"use client"

import { useCallback, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react"
import { toast } from "sonner"
import type { WorkAttachmentRef, WorkPendingInput, WorkQueuedPrompt, WorkThreadSummary } from "@alook/shared"
import type { ComposerHandle, ComposerSendMeta, SendAttachment } from "@/components/community/messages/composer/composer"
import { useLatestRef } from "@/hooks/use-latest-ref"
import type { useUploadFile } from "@/hooks/community/mutations"
import type { useSendWorkTurn } from "@/hooks/community/use-work-threads"
import { toastApiError } from "@/lib/api/client"
import type { CommunityDbRegistry } from "@/lib/community-db/collections"
import { acceptMessageIntent } from "@/lib/community/messages/message-send-intent"
import type { ReplyTarget } from "@/lib/community/models/message"
import {
  promoteOptimisticWorkLiveTurn,
  rollbackOptimisticWorkLiveTurn,
  startOptimisticWorkLiveTurn,
  workStreamStore,
} from "@/stores/community/work-stream"
import type { WorkPendingInputResponse } from "./work-pending-input-card"
import { resolvePendingInputAllowsFreeText } from "./work-thread-view-sections"

const MAX_WORK_ATTACHMENTS = 10
export const OPTIMISTIC_QUEUE_ID_PREFIX = "opt-q-"
const EMPTY_OPTIMISTIC_QUEUED: readonly WorkQueuedPrompt[] = []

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
  effectiveSendMode,
  replyTo,
  lastRetryableUserPrompt,
  sendTurn,
  uploadFile,
  onRespondPendingInput,
  setReplyState,
  onLocalSubmit,
}: {
  channelId: string
  thread: WorkThreadSummary | null
  dmStreamScope: { kind: "dm"; id: string }
  currentUser: { id: string; name: string; avatar?: string | null }
  registry: CommunityDbRegistry | null
  composerRef: RefObject<ComposerHandle | null>
  machineOnline: boolean
  effectiveSendMode: "send" | "steer" | "queue"
  replyTo: ReplyTarget | null
  lastRetryableUserPrompt: string | null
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
          toast.error("Machine offline — reconnect to reply.")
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
          sendMode === "steer"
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
        if (optimisticTurnId) {
          rollbackOptimisticWorkLiveTurn(channelId, optimisticTurnId)
        }
        if (optimisticQueueId) {
          removeOptimisticQueuedPrompt(channelId, optimisticQueueId)
        }
        if (hasOptimisticUserBubble) {
          registry?.runtime.messageStream.actions.dispatch(
            dmStreamScope,
            { type: "terminalReject", nonce: clientNonce },
          )
        }
      }

      void (async () => {
        try {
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
              attachmentIds = uploaded.map((u) => u.id)
              attachmentRefs = uploaded
            } catch (err) {
              rollbackOptimisticSend()
              restoreFailedPrompt(channelId, markdown, attachments)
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
            if (optimisticTurnId) {
              if (res?.localDispatched) {
                rollbackOptimisticWorkLiveTurn(channelId, optimisticTurnId)
              } else if (res?.turnId) {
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
            restoreFailedPrompt(channelId, markdown, attachments)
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
      currentUser.id,
      currentUser.name,
      dmStreamScope,
      effectiveSendMode,
      machineOnline,
      onLocalSubmit,
      onRespondPendingInput,
      registry?.runtime,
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
    if (!lastRetryableUserPrompt || !machineOnline || sendTurn.isPending) return
    handleAcceptSend(lastRetryableUserPrompt)
  }, [handleAcceptSend, lastRetryableUserPrompt, machineOnline, sendTurn.isPending])

  const optimisticQueuedPrompts = useMemo(
    () => optimisticQueuedByChannel[channelId] ?? EMPTY_OPTIMISTIC_QUEUED,
    [channelId, optimisticQueuedByChannel],
  )

  return {
    handleAcceptSend,
    handleRetryFailedTurn,
    optimisticQueuedPrompts,
  }
}
