"use client"
import { useCommunityRuntime } from "@/stores/community/runtime"


import { useCallback } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import { useCommunityViewSource } from "./use-community-view-source"
import { useCommunityMutationOrigin } from "./community-origin"
import { getConfirmedSentMessage } from "./mutations/messages"
import type { AlookPageEmbed } from "@/lib/community/media/open-artifact"
import { type SendMessageArgs, type SendMessageResult } from "@/lib/community/messages/message-send-input"
import type { SendAttachment } from "@/lib/community/models/message"
import {
  acceptMessageIntent,
  markOutboxPostFailedIfLive,
  prepareMessageIntent,
  messageSendError,
} from "@/lib/community/messages/message-send-intent"
import {
  cancelBotReplyTtftForNonce,
  failBotReplyTtftForNonce,
  startBotReplyTtftForNonce,
} from "@/lib/community/analytics/bot-interaction-spans"
import { isAbortError } from "@/lib/errors"
import {
  useSendDmMessage,
  useUploadFile,
} from "@/hooks/community/mutations"

export type DmSendCommit =
  | { ok: true; message: Pick<SendMessageResult["message"], "id" | "seq"> }
  | { ok: false; error: Error }

export type DmSendReceipt =
  | { accepted: false }
  | { accepted: true; nonce: string; committed: Promise<DmSendCommit> }

export type AcceptDmMessageArgs = Pick<SendMessageArgs, "assertActive" | "content" | "replyTo" | "mentionType" | "author" | "nonce" | "analyticsOperation"> & {
  dmId: string
  attachments?: SendAttachment[]
  page?: AlookPageEmbed
}

export function useDmMessageSender() {
  const communityRuntime = useCommunityRuntime()
  const queryClient = useQueryClient()
  const source = useCommunityViewSource("dm-message-sender")
  const origin = useCommunityMutationOrigin()
  const { mutateAsync: uploadFileAsync } = useUploadFile()
  const { mutateAsync: sendDmMessageAsync } = useSendDmMessage()

  const runAcceptedIntent = useCallback(async (
    dmId: string,
    nonce: string,
    original: ReturnType<typeof origin.begin>["token"],
    assertCommand: () => void,
    assertActive?: AcceptDmMessageArgs["assertActive"],
  ): Promise<DmSendCommit> => {
    const assert = () => { origin.assert(original); assertCommand() }
    const scope = { kind: "dm" as const, id: dmId }
    try {
      const prepared = await prepareMessageIntent({ runtime: communityRuntime, scope, nonce,
        assertOwner: assert, assertActive, assertCommand, uploadFileAsync, target: { dmId } })
      if (!prepared.ok) {
        if (isAbortError(prepared.error)) cancelBotReplyTtftForNonce(nonce)
        else failBotReplyTtftForNonce(nonce, prepared.error)
        return prepared
      }
      const { payload, attachments: uploadedAttachments } = prepared
      try {
        assert()
      } catch (error) {
        markOutboxPostFailedIfLive(communityRuntime, scope, nonce)
        throw error
      }
      const attachedPage = payload.message.pages?.[0]
      let result: SendMessageResult
      try {
        result = await sendDmMessageAsync({
          dmId,
          content: payload.message.content ?? "",
          replyToId: payload.message.replyTo?.id,
          ...(payload.message.replyTo?.seq != null ? { replyToSeq: payload.message.replyTo.seq } : {}),
          mentionType: payload.mentionType,
          attachments: uploadedAttachments,
          ...(attachedPage ? { page: { id: attachedPage.id } } : {}),
          nonce,
          assertActive,
          assertCommand,
          ...(payload.analyticsOperation ? { analyticsOperation: payload.analyticsOperation } : {}),
        })
      } catch (error) {
        const confirmed = getConfirmedSentMessage(error, origin, original, dmId, nonce, assertActive, assertCommand)
        if (confirmed) return { ok: true, message: { id: confirmed.id, seq: confirmed.seq } }
        throw error
      }
      return { ok: true, message: result.message }
    } catch (error) {
      if (isAbortError(error)) cancelBotReplyTtftForNonce(nonce)
      else failBotReplyTtftForNonce(nonce, error)
      return { ok: false, error: messageSendError(error) }
    }
  }, [communityRuntime, origin, sendDmMessageAsync, uploadFileAsync])

  const accept = useCallback((args: AcceptDmMessageArgs): DmSendReceipt => {
    const assertActive = args.assertActive ?? source.capture()
    assertActive()
    const original = captureCommunityLiveSnapshotToken(queryClient, args.dmId)
    const assertCommand = () => { origin.assert(original); assertCommunityLiveSnapshotTokenCurrent(queryClient, original, undefined) }
    assertCommand()
    const nonce = acceptMessageIntent(communityRuntime, { kind: "dm", id: args.dmId }, args)
    if (nonce === undefined) return { accepted: false }
    startBotReplyTtftForNonce(queryClient, { kind: "dm", id: args.dmId }, nonce, {
      content: args.content,
      authorId: args.author.id,
      replyToAuthorId: args.replyTo?.authorId,
    })
    return {
      accepted: true,
      nonce,
      committed: runAcceptedIntent(args.dmId, nonce, original, assertCommand, assertActive),
    }
  }, [communityRuntime, origin, queryClient, runAcceptedIntent, source])

  const retry = useCallback((dmId: string, nonce: string, view?: AcceptDmMessageArgs["assertActive"]): Promise<DmSendCommit> => {
    const assertActive = view ?? source.capture()
    assertActive()
    const original = captureCommunityLiveSnapshotToken(queryClient, dmId)
    const assertCommand = () => { origin.assert(original); assertCommunityLiveSnapshotTokenCurrent(queryClient, original, undefined) }
    assertCommand()
    communityRuntime.messageStream.actions.dispatch(
      { kind: "dm", id: dmId },
      { type: "retry", nonce },
    )
    return runAcceptedIntent(dmId, nonce, original, assertCommand, assertActive)
  }, [communityRuntime, origin, queryClient, runAcceptedIntent, source])

  return { accept, retry }
}
