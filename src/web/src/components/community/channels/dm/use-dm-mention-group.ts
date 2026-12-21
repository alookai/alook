"use client"

import { useCallback, useMemo, useRef, useState, type RefObject } from "react"
import type { MentionType } from "@alook/shared"
import type { ComposerHandle, MentionCandidateSource } from "@/components/community/messages/composer/composer-types"
import type { DmSendReceipt, AcceptDmMessageArgs } from "@/hooks/community/use-dm-message-sender"
import { useBots } from "@/hooks/community/use-bots"
import { useCreateGroupDm } from "@/hooks/community/use-group-dm-mutations"
import { toastApiError } from "@/lib/api/client"
import { isAbortError } from "@/lib/errors"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import type { SendAttachment } from "@/lib/community/models/message"
import type { BlockedUser, DM, Friend, Member } from "@/lib/community/models/people"
import { dmHref } from "@/lib/community/navigation/community-route"
import {
  buildDmMentionCandidates,
  muteDmMentionGroupPrompt,
  resolveDmMentionedOtherContacts,
  useDmMentionGroupPromptMuted,
  type DmMentionGroupParticipant,
} from "./dm-mention-group"

type PendingDmMentionGroupPrompt = {
  dmId: string
  markdown: string
  attachments?: SendAttachment[]
  mentionType?: MentionType
  peer: DmMentionGroupParticipant
  mentionedOthers: DmMentionGroupParticipant[]
}

export function useDmMentionGroup({
  dmId,
  isGroupDm,
  dms,
  friends,
  blocked,
  friendsLoading,
  friendsError,
  friendsFetching,
  refetchFriends,
  currentUser,
  peer,
  peerOwnedByViewer,
  composerRef,
  captureActiveView,
  acceptDmMessage,
  clearReplyTo,
  navigateToDm,
}: {
  dmId: string
  isGroupDm: boolean
  dms: readonly DM[]
  friends: readonly Friend[]
  blocked: readonly BlockedUser[]
  friendsLoading: boolean
  friendsError: boolean
  friendsFetching: boolean
  refetchFriends: (options?: { cancelRefetch?: boolean }) => Promise<unknown>
  currentUser: { id: string; name: string; avatar: string }
  peer: DmMentionGroupParticipant | null
  peerOwnedByViewer: boolean
  composerRef: RefObject<ComposerHandle | null>
  captureActiveView: () => ActiveViewGuard
  acceptDmMessage: (args: AcceptDmMessageArgs) => DmSendReceipt
  clearReplyTo: () => void
  navigateToDm: (href: string) => void
}) {
  const botsQuery = useBots({ enabled: false })
  const createGroupDm = useCreateGroupDm()
  const muted = useDmMentionGroupPromptMuted(currentUser.id)

  const blockedUserIds = useMemo(
    () => new Set(blocked.map((b) => b.userId ?? b.id).filter((id): id is string => Boolean(id))),
    [blocked],
  )
  const pool = useMemo(
    () => (isGroupDm
      ? { candidates: [] as Member[], peerEligible: false }
      : buildDmMentionCandidates({
        dms,
        friends,
        bots: botsQuery.bots,
        blockedUserIds,
        currentUserId: currentUser.id,
        currentPeerId: peer?.userId ?? null,
        peerOwnedByViewer,
      })),
    [blockedUserIds, botsQuery.bots, currentUser.id, dms, friends, isGroupDm, peer?.userId, peerOwnedByViewer],
  )

  const retryCandidates = useCallback(() => {
    void refetchFriends({ cancelRefetch: false })
  }, [refetchFriends])

  const loading = !isGroupDm && pool.candidates.length === 0 && friendsLoading
  const failed = !isGroupDm && pool.candidates.length === 0 && friendsError && !friendsFetching
  const mentionActive = !isGroupDm && (pool.candidates.length > 0 || loading || failed)
  const mentionSource = useMemo<MentionCandidateSource | undefined>(
    () => (mentionActive ? { loading, failed, retry: retryCandidates } : undefined),
    [failed, loading, mentionActive, retryCandidates],
  )

  const [pendingPrompt, setPendingPrompt] = useState<PendingDmMentionGroupPrompt | null>(null)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const bypassDmIdRef = useRef<string | null>(null)

  const activePrompt = !isGroupDm && pendingPrompt?.dmId === dmId ? pendingPrompt : null

  const interceptSend = useCallback((
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: MentionType,
  ): boolean => {
    if (isGroupDm) return false
    if (bypassDmIdRef.current === dmId) {
      bypassDmIdRef.current = null
      return false
    }
    if (!peer || !pool.peerEligible || muted) return false
    const mentionedOthers = resolveDmMentionedOtherContacts({
      markdown,
      candidates: pool.candidates,
      currentUserId: currentUser.id,
      currentPeerId: peer.userId,
    })
    if (mentionedOthers.length === 0) return false
    setError(null)
    setPendingPrompt({ dmId, markdown, attachments, mentionType, peer, mentionedOthers })
    return true
  }, [currentUser.id, dmId, isGroupDm, muted, peer, pool.candidates, pool.peerEligible])

  const onClose = useCallback(() => {
    if (creating) return
    setPendingPrompt(null)
    setError(null)
  }, [creating])

  const onDismiss = useCallback(() => {
    if (creating) return
    setPendingPrompt(null)
    setError(null)
    bypassDmIdRef.current = dmId
    composerRef.current?.submitNow()
  }, [composerRef, creating, dmId])

  const onMute = useCallback(() => {
    if (creating) return
    muteDmMentionGroupPrompt(currentUser.id)
    setPendingPrompt(null)
    setError(null)
    bypassDmIdRef.current = dmId
    composerRef.current?.submitNow()
  }, [composerRef, creating, currentUser.id, dmId])

  const onAccept = useCallback(() => {
    if (!activePrompt || creating) return
    const snapshot = activePrompt
    const assertActive = captureActiveView()
    setCreating(true)
    setError(null)
    void (async () => {
      try {
        const memberIds = [
          snapshot.peer.userId,
          ...snapshot.mentionedOthers.map((member) => member.userId),
        ]
        const conversation = await createGroupDm.mutateAsync({ memberIds, name: null })
        assertActive()
        const receipt = acceptDmMessage({
          assertActive,
          dmId: conversation.id,
          content: snapshot.markdown,
          ...(snapshot.mentionType ? { mentionType: snapshot.mentionType } : {}),
          attachments: snapshot.attachments,
          author: currentUser,
        })
        if (receipt.accepted) {
          const commit = await receipt.committed
          if (!commit.ok && !isAbortError(commit.error)) {
            toastApiError(commit.error, "Group created, but message failed to send")
          }
        }
        assertActive()
        composerRef.current?.resetAfterSubmit()
        clearReplyTo()
        setPendingPrompt(null)
        navigateToDm(dmHref(conversation.id))
      } catch (err) {
        if (!isAbortError(err)) {
          setError(err instanceof Error && err.message ? err.message : "Couldn’t create group chat. Try again.")
        }
      } finally {
        setCreating(false)
      }
    })()
  }, [
    acceptDmMessage,
    activePrompt,
    captureActiveView,
    clearReplyTo,
    composerRef,
    createGroupDm,
    creating,
    currentUser,
    navigateToDm,
  ])

  const dialogMembers = useMemo(
    () => (activePrompt ? [activePrompt.peer, ...activePrompt.mentionedOthers] : []),
    [activePrompt],
  )

  return {
    candidates: pool.candidates,
    mentionActive,
    mentionSource,
    interceptSend,
    dialog: {
      open: Boolean(activePrompt),
      members: dialogMembers,
      pending: creating,
      error: activePrompt ? error : null,
      onClose,
      onAccept,
      onDismiss,
      onMute,
    },
  }
}
