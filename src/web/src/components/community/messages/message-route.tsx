"use client"

import { AlertCircle } from "@/components/icons/lucide";
import { useEffect, useLayoutEffect, useRef } from "react"
import { useQuery, useQueryClient } from "@tanstack/react-query"
import { useCommunityRouteFrame } from "../shell/community-route-context"
import { CommunityPendingFrame } from "../shell/community-pending-frame"
import { Button } from "@/components/ui/button"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import type { CommunityMessageRead } from "@alook/shared"
import type { ChannelMetadata } from "@/lib/community/channels/channel-metadata"
import { apiFetchCommunity } from "@/lib/community/account-cache-lifecycle"
import { captureCommunityLiveSnapshotToken, assertCommunityLiveSnapshotTokenCurrent } from "@/lib/community-db/sync"
import { normalizeCommunityHref } from "@/lib/community/navigation/community-route"
import { retryConversationRead, withConversationReadDeadline } from "@/lib/community/navigation/conversation-read"
import { systemNotificationHref } from "@/lib/community/notifications/system-notification-route"
import { communityKeys } from "@/lib/query-keys"
import { ApiError } from "@/lib/errors"
import { tid } from "@/lib/community/testids"

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/

export function MessageRoute({ messageId }: { messageId: string }) {
  const client = useQueryClient()
  const { frame, navigation, openInbox } = useCommunityRouteFrame()
  const href = `/c/messages/${encodeURIComponent(messageId)}`
  const active = SAFE_ID.test(messageId) && frame.pathname === href
    && normalizeCommunityHref(navigation.publishedHref).pathname === href && !navigation.navigationPending
  const current = useRef({ active, navigation })
  useLayoutEffect(() => { current.current = { active, navigation } }, [active, navigation])
  const source = useCommunityViewSource(`message-route:${messageId}`, active)
  const query = useQuery({
    queryKey: communityKeys.messageRoute(messageId), enabled: active, gcTime: 0, staleTime: 0,
    retry: retryConversationRead, networkMode: "always",
    queryFn: async ({ signal }) => {
      const original = source.capture()
      const intent = current.current.navigation.captureIntent()
      const account = captureCommunityLiveSnapshotToken(client)
      const assertCurrent = () => {
        original()
        if (!current.current.active || !intent()) throw new DOMException("Retired message route", "AbortError")
        assertCommunityLiveSnapshotTokenCurrent(client, account, signal)
      }
      return withConversationReadDeadline(AbortSignal.any([signal, original.signal]), async (readSignal) => {
        assertCurrent()
        const read = await apiFetchCommunity<CommunityMessageRead>(`/api/community/messages/${encodeURIComponent(messageId)}`,
          { signal: readSignal, assertActive: assertCurrent }, account)
        assertCurrent()
        const message = read.message
        if (message.id !== messageId || !message.channelId || !SAFE_ID.test(message.channelId)) throw new ApiError("Conversation unavailable", 404)
        const channel = captureCommunityLiveSnapshotToken(client, message.channelId)
        const assertChannel = () => { assertCurrent(); assertCommunityLiveSnapshotTokenCurrent(client, channel, readSignal) }
        const metadata = await apiFetchCommunity<ChannelMetadata>(`/api/community/channels/${encodeURIComponent(message.channelId)}`,
          { signal: readSignal, assertActive: assertChannel }, channel)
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
        return { href: destination, assertCurrent: assertChannel }
      })
    },
  })
  useEffect(() => {
    if (!active || !query.data || query.isFetching || query.isError) return
    try { query.data.assertCurrent() } catch { return }
    navigation.replace(query.data.href)
  }, [active, navigation, query.data, query.isError, query.isFetching])

  if (!active || !query.isError) return <CommunityPendingFrame href={href} />
  const unavailable = query.error instanceof ApiError && [403, 404].includes(query.error.status)
  return <main className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
    <div data-slot="empty-state-icon" className="grid size-14 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground"><AlertCircle className="size-7" aria-hidden /></div>
    <p role="alert" data-testid={tid.messageRouteAlert(messageId)} className="text-sm text-muted-foreground">{unavailable ? "This conversation is unavailable." : "Could not open this conversation."}</p>
    <div className="flex gap-2">
      {!unavailable && <Button variant="outline" size="lg" disabled={query.isFetching} onClick={() => void query.refetch()}>{query.isFetching ? "Retrying…" : "Retry"}</Button>}
      <Button size="lg" onClick={openInbox}>Open Inbox</Button>
    </div>
  </main>
}
