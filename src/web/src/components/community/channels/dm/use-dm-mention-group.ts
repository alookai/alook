"use client"

import { useCallback, useMemo, useRef, useState, type RefObject } from "react"
import type { MentionType } from "@alook/shared"
import type { ComposerHandle, ComposerSendMeta } from "@/components/community/messages/composer/composer-types"
import type { AcceptDmMessageArgs, DmSendReceipt } from "@/hooks/community/use-dm-message-sender"
import { useBots } from "@/hooks/community/use-bots"
import { useCreateGroupDm } from "@/hooks/community/use-group-dm-mutations"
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
  captureActiveView: () => ActiveViewGuard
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
  const creatingScopeRef = useRef<string | null>(null)
  const requestSeqRef = useRef(0)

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
    setPromptState({ markdown, attachments, mentionType, meta, peer, mentionedOthers, creating: false, error: null })
    return true
  }, [currentUser.id, isGroupDm, muted, peer, pool.candidates, pool.peerEligible])

  const sendInCurrentDm = useCallback((muteFirst: boolean) => {
    if (!activePrompt || creatingScopeRef.current === currentScopeKey) return
    const snapshot = activePrompt
    if (muteFirst) muteDmMentionGroupPrompt(currentUser.id)
    setPromptState(null)
    const accepted = commitDirectDmSend(snapshot.markdown, snapshot.attachments, snapshot.mentionType, snapshot.meta)
    if (accepted) composerRef.current?.resetAfterSubmit({ transferFiles: true })
  }, [activePrompt, commitDirectDmSend, composerRef, currentScopeKey, currentUser.id])

  const onClose = useCallback(() => {
    if (creatingScopeRef.current === currentScopeKey) return
    setPromptState(null)
  }, [currentScopeKey])
  const onDismiss = useCallback(() => sendInCurrentDm(false), [sendInCurrentDm])
  const onMute = useCallback(() => sendInCurrentDm(true), [sendInCurrentDm])

  const onAccept = useCallback(() => {
    if (!activePrompt || creatingScopeRef.current === currentScopeKey) return
    const snapshot = activePrompt
    const assertActive = captureActiveView()
    const seq = ++requestSeqRef.current
    creatingScopeRef.current = currentScopeKey
    setPromptState((cur) => (cur ? { ...cur, creating: true, error: null } : cur))
    void (async () => {
      try {
        const memberIds = [snapshot.peer.userId, ...snapshot.mentionedOthers.map((m) => m.userId)]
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
        if (receipt.accepted) await receipt.committed
        assertActive()
        onEndTyping()
        composerRef.current?.resetAfterSubmit({ transferFiles: receipt.accepted })
        clearReplyTo()
        if (requestSeqRef.current === seq) setPromptState(null)
        navigateToDm(dmHref(conversation.id))
      } catch (err) {
        if (!isAbortError(err) && requestSeqRef.current === seq) {
          const message = err instanceof Error && err.message ? err.message : "Couldn’t create group chat. Try again."
          setPromptState((cur) => (cur ? { ...cur, creating: false, error: message } : cur))
        }
      } finally {
        if (requestSeqRef.current === seq) creatingScopeRef.current = null
      }
    })()
  }, [
    acceptDmMessage,
    activePrompt,
    captureActiveView,
    clearReplyTo,
    composerRef,
    createGroupDm,
    currentScopeKey,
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
