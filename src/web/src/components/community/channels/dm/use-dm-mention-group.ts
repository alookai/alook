"use client"

import { useCallback, useMemo, useRef, useState, type RefObject } from "react"
import {
  community_channels_group_create_retry,
} from "#paraglide/messages/community_channels_group_create_retry"
import type { MentionType } from "@alook/shared"
import type { ComposerHandle, ComposerSendMeta } from "@/components/community/messages/composer/composer-types"
import type { AcceptDmMessageArgs, DmSendReceipt } from "@/hooks/community/use-dm-message-sender"
import { useBots } from "@/hooks/community/use-bots"
import { useCreateGroupDm } from "@/hooks/community/use-group-dm-mutations"
import { useCommunityRuntime } from "@/stores/community/runtime"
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

type PromptState = {
  id: number
  markdown: string
  attachments?: SendAttachment[]
  mentionType?: MentionType
  meta?: ComposerSendMeta
  peer: DmMentionGroupParticipant
  mentionedOthers: DmMentionGroupParticipant[]
  creating: boolean
  error: string | null
}

export function useDmMentionGroup({
  dmId,
  isGroupDm,
  dms,
  friendsQuery,
  currentUser,
  peer,
  peerOwnedByViewer,
  composerRef,
  captureActiveView,
  acceptDmMessage,
  commitDirectDmSend,
  onEndTyping,
  clearReplyTo,
  navigateToDm,
}: {
  dmId: string
  isGroupDm: boolean
  dms: readonly DM[]
  friendsQuery: { friends: readonly Friend[]; blocked: readonly BlockedUser[] }
  currentUser: { id: string; name: string; avatar: string }
  peer: DmMentionGroupParticipant | null
  peerOwnedByViewer: boolean
  composerRef: RefObject<ComposerHandle | null>
  captureActiveView: () => ActiveViewGuard & { assertOwner: () => void }
  acceptDmMessage: (args: AcceptDmMessageArgs) => DmSendReceipt
  commitDirectDmSend: (
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: MentionType,
    meta?: ComposerSendMeta,
  ) => boolean
  onEndTyping: () => void
  clearReplyTo: () => void
  navigateToDm: (href: string) => void
}) {
  const communityRuntime = useCommunityRuntime()
  const botsQuery = useBots({ enabled: false })
  const createGroupDm = useCreateGroupDm()
  const muted = useDmMentionGroupPromptMuted(currentUser.id)

  const blockedUserIds = useMemo(
    () => new Set(friendsQuery.blocked.map((b) => b.userId ?? b.id).filter((id): id is string => Boolean(id))),
    [friendsQuery.blocked],
  )
  const pool = useMemo(
    () => (isGroupDm
      ? { candidates: [] as Member[], peerEligible: false }
      : buildDmMentionCandidates({
        dms,
        friends: friendsQuery.friends,
        bots: botsQuery.bots,
        blockedUserIds,
        currentUserId: currentUser.id,
        currentPeerId: peer?.userId ?? null,
        peerOwnedByViewer,
      })),
    [blockedUserIds, botsQuery.bots, currentUser.id, dms, friendsQuery.friends, isGroupDm, peer?.userId, peerOwnedByViewer],
  )

  const currentScopeKey = `${currentUser.id}\0${dmId}`
  const [scopeKey, setScopeKey] = useState(currentScopeKey)
  const [promptState, setPromptState] = useState<PromptState | null>(null)
  const promptSeqRef = useRef(0)
  const busyPromptIdRef = useRef<number | null>(null)

  if (scopeKey !== currentScopeKey) {
    setScopeKey(currentScopeKey)
    if (promptState !== null) setPromptState(null)
  }
  const activePrompt = !isGroupDm && scopeKey === currentScopeKey ? promptState : null

  const interceptSend = useCallback((
    markdown: string,
    attachments?: SendAttachment[],
    mentionType?: MentionType,
    meta?: ComposerSendMeta,
  ): boolean => {
    if (isGroupDm || !peer || !pool.peerEligible || muted) return false
    const mentionedOthers = resolveDmMentionedOtherContacts({
      markdown,
      nonQuoteMarkdown: meta?.nonQuoteMarkdown,
      candidates: pool.candidates,
      currentUserId: currentUser.id,
      currentPeerId: peer.userId,
    })
    if (mentionedOthers.length === 0) return false
    const id = ++promptSeqRef.current
    setPromptState({ id, markdown, attachments, mentionType, meta, peer, mentionedOthers, creating: false, error: null })
    return true
  }, [currentUser.id, isGroupDm, muted, peer, pool.candidates, pool.peerEligible])

  const sendInCurrentDm = useCallback((muteFirst: boolean) => {
    if (!activePrompt || busyPromptIdRef.current === activePrompt.id) return
    busyPromptIdRef.current = activePrompt.id
    const snapshot = activePrompt
    if (muteFirst) muteDmMentionGroupPrompt(currentUser.id)
    setPromptState(null)
    const accepted = commitDirectDmSend(snapshot.markdown, snapshot.attachments, snapshot.mentionType, snapshot.meta)
    if (accepted) composerRef.current?.resetAfterSubmit({ transferFiles: true })
  }, [activePrompt, commitDirectDmSend, composerRef, currentUser.id])

  const onClose = useCallback(() => {
    if (activePrompt && busyPromptIdRef.current === activePrompt.id) return
    setPromptState(null)
  }, [activePrompt])
  const onDismiss = useCallback(() => sendInCurrentDm(false), [sendInCurrentDm])
  const onMute = useCallback(() => sendInCurrentDm(true), [sendInCurrentDm])

  const onAccept = useCallback(() => {
    if (!activePrompt || busyPromptIdRef.current === activePrompt.id) return
    const snapshot = activePrompt
    const promptId = snapshot.id
    const captured = captureActiveView()
    const assertView: ActiveViewGuard = Object.assign(() => captured.assertOwner(), { signal: captured.signal })
    busyPromptIdRef.current = promptId
    setPromptState((cur) => (cur?.id === promptId ? { ...cur, creating: true, error: null } : cur))
    void (async () => {
      try {
        const memberIds = [snapshot.peer.userId, ...snapshot.mentionedOthers.map((m) => m.userId)]
        const conversation = await createGroupDm.mutateAsync({ memberIds, name: null })
        const assertGroupAccess = () => {
          assertView()
          if (communityRuntime.ws.actions.isChannelAccessRevoked(conversation.id, null)) {
            throw new DOMException("Channel access revoked", "AbortError")
          }
        }
        assertGroupAccess()
        const receipt = acceptDmMessage({
          assertActive: assertView,
          dmId: conversation.id,
          content: snapshot.markdown,
          ...(snapshot.mentionType ? { mentionType: snapshot.mentionType } : {}),
          attachments: snapshot.attachments,
          author: currentUser,
        })
        if (receipt.accepted) {
          const commit = await receipt.committed
          if (!commit.ok && isAbortError(commit.error)) throw commit.error
        }
        assertGroupAccess()
        onEndTyping()
        composerRef.current?.resetAfterSubmit({ transferFiles: receipt.accepted })
        clearReplyTo()
        setPromptState((cur) => (cur?.id === promptId ? null : cur))
        navigateToDm(dmHref(conversation.id))
      } catch (err) {
        if (isAbortError(err)) {
          setPromptState((cur) => (cur?.id === promptId ? null : cur))
        } else {
          const message = err instanceof Error && err.message
            ? err.message
            : community_channels_group_create_retry()
          setPromptState((cur) => (cur?.id === promptId ? { ...cur, creating: false, error: message } : cur))
        }
      } finally {
        if (busyPromptIdRef.current === promptId) busyPromptIdRef.current = null
      }
    })()
  }, [
    acceptDmMessage,
    activePrompt,
    captureActiveView,
    clearReplyTo,
    communityRuntime,
    composerRef,
    createGroupDm,
    currentUser,
    navigateToDm,
    onEndTyping,
  ])

  const dialogMembers = useMemo(
    () => (activePrompt ? [activePrompt.peer, ...activePrompt.mentionedOthers] : []),
    [activePrompt],
  )

  return {
    candidates: pool.candidates,
    interceptSend,
    dialog: {
      open: Boolean(activePrompt),
      members: dialogMembers,
      pending: Boolean(activePrompt?.creating),
      error: activePrompt?.error ?? null,
      onClose,
      onAccept,
      onDismiss,
      onMute,
    },
  }
}
