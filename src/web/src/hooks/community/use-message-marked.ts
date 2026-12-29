"use client"

import {
  useMutationState,
  useQuery,
  type QueryFunctionContext,
  type UseQueryResult,
} from "@tanstack/react-query"
import { webSdk } from "@/lib/alook-sdk"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"
import {
  assertCommunityLiveSnapshotTokenCurrent,
  captureCommunityLiveSnapshotToken,
} from "@/lib/community-db/sync"
import { communityKeys } from "@/lib/query-keys"

export type MessageMarkedResponse = { marked: boolean }

export class StaleReadError extends Error {
  constructor() {
    super("stale D1 read")
    this.name = "StaleReadError"
  }
}

export function throwIfStale<T extends { stale?: boolean }>(value: T): T {
  if (value.stale) throw new StaleReadError()
  return value
}

const isPendingMarkFor = (messageId: string) =>
  (mutation: { state: { variables: unknown } }) =>
    (mutation.state.variables as { messageId: string }).messageId === messageId

const messageMarkedQueryFn = (messageId: string) => async ({ client, signal }: QueryFunctionContext) => {
  const original = captureCommunityLiveSnapshotToken(client)
  const key = communityKeys.messageMarked(messageId)
  if (!original.registry) throw new DOMException("Missing personal Marked owner", "AbortError")
  const query = client.getQueryCache().find({ queryKey: key, exact: true })
  const baseline = query?.state.dataUpdateCount
  const auxiliaryReadEpoch = await original.registry.captureAuxiliaryReadEpoch()
  const assert = () => {
    assertCommunityLiveSnapshotTokenCurrent(client, original, signal)
    const liveQuery = client.getQueryCache().find({ queryKey: key, exact: true })
    if (query && (liveQuery !== query || query.state.dataUpdateCount !== baseline)) {
      throw new DOMException("Retired personal Marked read", "AbortError")
    }
  }
  assert()
  const data = throwIfStale(await webSdk.messages.getMarks<MessageMarkedResponse & { stale?: boolean }>(
    messageId,
    communityRequestOptions(client, original, signal, assert),
  ))
  assert()
  if (client.getMutationCache().findAll({
    mutationKey: ["community", "mark-command"],
    status: "pending",
    predicate: isPendingMarkFor(messageId),
  }).length) {
    throw new DOMException("Personal Marked command is pending", "AbortError")
  }
  if (typeof data.marked !== "boolean") throw new Error("Invalid personal Marked response")
  const message = original.registry.collections.messages.get(messageId)
  const channel = message ? original.registry.collections.channels.get(message.channelId) : undefined
  return {
    marked: data.marked,
    ...(message ? {
      scopeRef: {
        channelId: message.channelId,
        ...(channel ? { serverId: channel.serverId, parentChannelId: channel.parentChannelId } : {}),
      },
    } : {}),
    observed: true,
    ...(auxiliaryReadEpoch ? { auxiliaryReadEpoch } : {}),
  }
}

export function useMessageMarked(
  messageId: string,
  enabled: boolean,
): UseQueryResult<MessageMarkedResponse> {
  const query = useQuery({
    queryKey: communityKeys.messageMarked(messageId),
    queryFn: messageMarkedQueryFn(messageId),
    enabled,
    staleTime: 30_000,
  })
  const pending = useMutationState({
    filters: {
      mutationKey: ["community", "mark-command"],
      status: "pending",
      predicate: isPendingMarkFor(messageId),
    },
    select: (mutation) => mutation.options.mutationKey?.[2] === true,
  }).at(-1)
  return {
    ...query,
    data: pending === undefined ? query.data : { marked: pending },
  } as UseQueryResult<MessageMarkedResponse>
}
