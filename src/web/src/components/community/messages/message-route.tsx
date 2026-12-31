"use client"

import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { common_state_retrying } from "#paraglide/messages/common_state_retrying"
import { community_messages_route_open_error } from "#paraglide/messages/community_messages_route_open_error"
import { community_messages_route_open_inbox } from "#paraglide/messages/community_messages_route_open_inbox"
import { community_messages_route_unavailable } from "#paraglide/messages/community_messages_route_unavailable"
import { AlertCircle } from "@/components/icons/lucide";
import { useEffect, useLayoutEffect, useRef } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCommunityRouteFrame } from "../shell/community-route-context"
import { CommunityPendingFrame } from "../shell/community-pending-frame"
import { Button } from "@/components/ui/button"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import type { CommunityMessageRead } from "@alook/shared"
import type { ChannelMetadata } from "@/lib/community/channels/channel-metadata"
import { webSdk } from "@/lib/alook-sdk"
import { loadCommunityRequest } from "@/lib/community/account-cache-lifecycle"
import {
  assertCommunityLiveSnapshotOwnerCurrent,
  assertCommunityLiveSnapshotTokenCurrent,
  captureCommunityLiveSnapshotToken,
} from "@/lib/community-db/sync"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { retryConversationRead, withConversationReadDeadline } from "@/lib/community/navigation/conversation-read"
import { systemNotificationHref } from "@/lib/community/notifications/system-notification-route"
import { communityKeys } from "@/lib/query-keys"
import { ApiError, isAbortError } from "@/lib/errors"
import { tid } from "@/lib/community/testids"

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/
const MAX_STALE_ACCESS_RETRIES = 2

export function MessageRoute({ messageId }: { messageId: string }) {
  const client = useQueryClient()
  const { frame, navigation, openInbox } = useCommunityRouteFrame()
  const href = `/c/messages/${encodeURIComponent(messageId)}`
  const active = SAFE_ID.test(messageId) && frame.pathname === href
    && normalizeCommunityHref(navigation.publishedHref).pathname === href && !navigation.navigationPending
  const current = useRef({ active, navigation })
  const staleRefetch = useRef({ messageId, count: 0 })
  useLayoutEffect(() => { current.current = { active, navigation } }, [active, navigation])
  const source = useCommunityViewSource(`message-route:${messageId}`, active)
  const query = useQuery({
    queryKey: communityKeys.messageRoute(messageId), enabled: active, gcTime: 0, staleTime: 0,
    retry: retryConversationRead, networkMode: "always",
    queryFn: async ({ signal }) => {
      const intent = current.current.navigation.captureIntent()
      const resolveOnce = () => {
        const original = source.capture()
        const account = captureCommunityLiveSnapshotToken(client)
        const assertOwnerCurrent = () => {
          original.assertOwner()
          if (!current.current.active || !intent()) {
            throw new DOMException("Retired message route", "AbortError")
          }
          assertCommunityLiveSnapshotOwnerCurrent(client, account, signal)
        }
        const assertCurrent = () => {
          original()
          if (!current.current.active || !intent()) {
            throw new DOMException("Retired message route", "AbortError")
          }
          assertCommunityLiveSnapshotTokenCurrent(client, account, signal)
        }
        return {
          assertOwnerCurrent,
          promise: withConversationReadDeadline(AbortSignal.any([signal, original.signal]), async (readSignal) => {
        assertCurrent()
        const read = await loadCommunityRequest(
          (o) => webSdk.messages.get<CommunityMessageRead>(messageId, o), account, readSignal, assertCurrent,
        )
        assertCurrent()
        const message = read.message
        if (message.id !== messageId || !message.channelId || !SAFE_ID.test(message.channelId)) throw new ApiError("Conversation unavailable", 404)
        const channel = captureCommunityLiveSnapshotToken(client, message.channelId)
        const assertChannel = () => { assertCurrent(); assertCommunityLiveSnapshotTokenCurrent(client, channel, readSignal) }
        const metadata = await loadCommunityRequest(
          (o) => webSdk.channels.get<ChannelMetadata>(message.channelId, o), channel, readSignal, assertChannel,
        )
        assertChannel()
        if (metadata.id !== message.channelId || metadata.accessDecision?.canRead === false
          || metadata.archived && (metadata.type !== "thread" || !metadata.serverId || !metadata.parentChannelId
            || !metadata.parentMessageId || metadata.accessDecision?.canRead !== true)) throw new ApiError("Conversation unavailable", 404)
        let destination: string
        const seq = typeof message.seq === "number" && Number.isSafeInteger(message.seq) && message.seq > 0 ? message.seq : null
        if ((metadata.type === "dm" || metadata.type === "group_dm" || metadata.type === "thread") && metadata.serverId === null) {
          destination = systemNotificationHref({ kind: "dm", channelId: metadata.id, seq })
        } else if (["text", "forum", "thread"].includes(metadata.type) && metadata.serverId && SAFE_ID.test(metadata.serverId)) {
          destination = systemNotificationHref({ kind: "server", serverId: metadata.serverId, channelId: metadata.id, seq })
        } else throw new ApiError("Conversation unavailable", 404)
        return { href: destination, assertCurrent: assertChannel, assertOwner: assertOwnerCurrent }
      }),
        }
      }
      for (let attempt = 0; ; attempt += 1) {
        const { assertOwnerCurrent, promise } = resolveOnce()
        try {
          return await promise
        } catch (error) {
          if (attempt < MAX_STALE_ACCESS_RETRIES && isAbortError(error) && !signal.aborted) {
            try {
              assertOwnerCurrent()
              continue
            } catch {
              throw error
            }
          }
          throw error
        }
      }
    },
  })
  const { refetch } = query
  useEffect(() => {
    if (!active || !query.data || query.isFetching || query.isError) return
    try {
      query.data.assertCurrent()
    } catch {
      try {
        query.data.assertOwner()
      } catch {
        return
      }
      if (staleRefetch.current.messageId !== messageId) {
        staleRefetch.current = { messageId, count: 0 }
      }
      if (staleRefetch.current.count >= MAX_STALE_ACCESS_RETRIES) return
      staleRefetch.current.count += 1
      void refetch()
      return
    }
    navigation.replace(query.data.href)
  }, [active, messageId, navigation, query.data, query.isError, query.isFetching, refetch])

  if (!active || !query.isError) return <CommunityPendingFrame href={href} />
  const unavailable = query.error instanceof ApiError && [403, 404].includes(query.error.status)
  return <main className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
    <div data-slot="empty-state-icon" className="grid size-14 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground"><AlertCircle className="size-7" aria-hidden /></div>
    <p role="alert" data-testid={tid.messageRouteAlert(messageId)} className="text-sm text-muted-foreground">
      {unavailable ? community_messages_route_unavailable() : community_messages_route_open_error()}
    </p>
    <div className="flex gap-2">
      {!unavailable && (
        <Button variant="outline" size="lg" disabled={query.isFetching} onClick={() => void query.refetch()}>
          {query.isFetching ? common_state_retrying() : common_action_retry()}
        </Button>
      )}
      <Button size="lg" onClick={openInbox}>{community_messages_route_open_inbox()}</Button>
    </div>
  </main>
}
