"use client"

import { useNativeMutationFacade } from "@/hooks/use-native-mutation-facade"
import type { ActiveViewGuard } from "@/lib/community/messages/message-send-input"
import { communityRequestOptions } from "@/lib/community/account-cache-lifecycle"

import {
  useMutation,
  useQuery,
  useQueryClient,
  QueryObserver,
  type Query,
  type QueryClient,
  type QueryFunctionContext,
  type UseQueryResult,
} from "@tanstack/react-query"
import { notifLevelDisplay, type ServerDefaultNotificationLevel } from "@alook/shared"
import { apiFetch } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import { useCallback } from "react"
import { useCommunityMutationOrigin, useCommunityOnlineAccount } from "./community-origin"
import { useCommunityViewSource } from "./use-community-view-source"
import { fetchBotDirectory, captureBotDirectoryCommand, assertBotDirectoryCommandCurrent } from "@/lib/community/bots/bot-directory-read"
import { retireBotDirectoryScopes } from "@/lib/community/bots/bot-directory-lifecycle"
import type { BotReadProof } from "@/lib/community/bots/bot-directory-window"
import { ApiError } from "@/lib/errors"

import { notificationSettingKey } from "@/lib/community-db/schema"
import {
  useNotificationSettingsProjection,
  } from "@/lib/community-db/projections"
import {
  captureCommunityLiveSnapshotToken,
  assertCommunityLiveSnapshotTokenCurrent,
  publishCommunityLiveSnapshot,
} from "@/lib/community-db/sync"

import type { NotificationSettingEntry, NotificationSettings } from "@/lib/community/models/notification"
export type { NotificationSettings } from "@/lib/community/models/notification"

const EMPTY_NOTIF_SERVER: Readonly<Record<string, string>> = Object.freeze({})
const EMPTY_NOTIF_CHANNEL: Readonly<Record<string, string>> = Object.freeze({})

const displayNotifLevel = notifLevelDisplay

const DEFAULT_SERVER_NOTIFICATION_LEVEL = notifLevelDisplay("all")

export function resolveServerNotificationDisplayLevel(
  level?: string,
  serverDefault?: ServerDefaultNotificationLevel,
): string {
  return level ?? (serverDefault ? notifLevelDisplay(serverDefault) : DEFAULT_SERVER_NOTIFICATION_LEVEL)
}

export const notificationSettingsQueryFn = async (
  context: QueryFunctionContext = {} as QueryFunctionContext,
): Promise<{ ids: string[] }> => {
  const publicationToken = captureCommunityLiveSnapshotToken(context.client)
  const registry = publicationToken.registry
  if (!registry) throw new DOMException("Missing notification owner", "AbortError")
  await registry.ready
  assertCommunityLiveSnapshotTokenCurrent(context.client, publicationToken, context.signal)
  await registry.collections.notificationSettings.preload()
  assertCommunityLiveSnapshotTokenCurrent(context.client, publicationToken, context.signal)
  const rows = await apiFetch<NotificationSettingEntry[]>(
    "/api/community/users/me/notifications",
    communityRequestOptions(context.client, publicationToken, context.signal),
  )
  const server: Record<string, string> = {}
  const channel: Record<string, string> = {}
  for (const s of rows) {
    const level = displayNotifLevel(s.level)
    if (s.channelId) channel[s.channelId] = level
    else if (s.serverId) server[s.serverId] = level
  }
  const data = { raw: rows, server, channel }
  if (context.client && publicationToken) {
    await publishCommunityLiveSnapshot(context.client, {
      snapshot: { kind: "notification-settings", data },
      proof: { kind: "structural", token: publicationToken, signal: context.signal },
    })
  }
  return { ids: rows.filter((row) => Boolean(row.serverId) !== Boolean(row.channelId)).map((row) => notificationSettingKey(row)) }
}

export async function reconcileNotificationSettings(queryClient: QueryClient) {
  const token = captureCommunityLiveSnapshotToken(queryClient)
  assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
  const queryKey = communityKeys.notificationSettings()
  // A policy WS event is newer than any transport already in flight. Cancel
  // that generation first so TanStack cannot dedupe this repair onto the old
  // request and install its stale response after the event.
  await queryClient.cancelQueries({ queryKey, exact: true })
  assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
  const options = { queryKey, queryFn: notificationSettingsQueryFn, staleTime: 0 }
  const lease = new QueryObserver(queryClient, { ...options, enabled: false }).subscribe(() => undefined)
  try { await queryClient.query({ ...options, select: undefined }) } finally { lease() }
  assertCommunityLiveSnapshotTokenCurrent(queryClient, token, undefined)
  const settings: NotificationSettings = { raw: [...token.registry!.collections.notificationSettings.values()], server: {}, channel: {} }
  for (const row of settings.raw) { if (row.channelId) settings.channel[row.channelId] = displayNotifLevel(row.level); else if (row.serverId) settings.server[row.serverId] = displayNotifLevel(row.level) }
  return settings
}

export function useNotificationSettings(enabled = true): UseQueryResult<NotificationSettings> & {
  server: Record<string, string>
  channel: Record<string, string>
} {
  const onlineAccount = useCommunityOnlineAccount()
  const dbSettings = useNotificationSettingsProjection()
  const query = useQuery({
    queryKey: communityKeys.notificationSettings(),
    queryFn: notificationSettingsQueryFn,
    enabled: enabled && onlineAccount,
    subscribed: enabled,
  })
  return {
    ...query,
    data: dbSettings,
    server: dbSettings?.server ?? (EMPTY_NOTIF_SERVER as Record<string, string>),
    channel: dbSettings?.channel ?? (EMPTY_NOTIF_CHANNEL as Record<string, string>),
  } as UseQueryResult<NotificationSettings> & { server: Record<string, string>; channel: Record<string, string> }
}

export type BotNotificationScope = { kind: "server" | "channel"; id: string }

type BotNotificationSetting = BotReadProof & { level: string | null; serverId?: string | null }

export function useBotNotificationSetting(
  botId: string | null,
  scope: BotNotificationScope,
) {
  const onlineAccount = useCommunityOnlineAccount()
  const query = useQuery({
    queryKey: communityKeys.botNotificationSetting(botId ?? "", scope.kind, scope.id),
    queryFn: async context => {
      const data = await fetchBotDirectory<BotNotificationSetting>(context, `/api/community/bots/${botId}/notifications/${scope.kind}/${scope.id}`)
      return scope.kind === "server" ? { ...data, serverId: scope.id } : data
    },
    enabled: Boolean(botId) && onlineAccount,
    subscribed: Boolean(botId),
  })
  const forbidden = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status)
  return { ...query, data: forbidden ? undefined : query.data,
    confirmed: Boolean(botId && query.isFetchedAfterMount && query.isSuccess && !query.isFetching && query.data?.observed === true), forbidden }
}

export function useSetBotNotificationSetting() {
  const queryClient = useQueryClient()
  const origin = useCommunityMutationOrigin(), source = useCommunityViewSource("bot-notification-setting")
  type Input = { botId: string; scope: BotNotificationScope; level: string | null; assertActive?: ActiveViewGuard }
  type Intent = Input & { original: ReturnType<typeof origin.begin>["token"]; view: ReturnType<typeof source.capture>; resources: Query[]; confirmation: Query }
  const native = useMutation({
    mutationKey: ["community", "bot-notification-setting-command"], scope: { id: "community-bot-notification-setting-commands" }, gcTime: 0,
    mutationFn: async ({ botId, scope, level, original, view, resources, assertActive, confirmation }: Intent) => {
      const assert = () => { origin.assert(original); view(); assertActive?.(); assertBotDirectoryCommandCurrent(queryClient, confirmation) }
      assert()
      if (captureBotDirectoryCommand(queryClient, communityKeys.botNotificationSetting(botId, scope.kind, scope.id)) !== confirmation) throw new DOMException("Retired notification read", "AbortError")
      const url = `/api/community/bots/${botId}/notifications/${scope.kind}/${scope.id}`
      try {
        await origin.request(original, url, { method: level === null ? "DELETE" : "PUT", signal: assertActive?.signal ? AbortSignal.any([assertActive.signal, view.signal]) : view.signal, assertActive: assert, ...(level === null ? {} : { body: JSON.stringify({ level }) }) })
      } catch (error) {
        if (error instanceof ApiError && [403, 404].includes(error.status) && origin.registry) await retireBotDirectoryScopes(origin.registry,
          [{ kind: scope.kind === "server" ? "bot-server" : "bot-channel", botId, id: scope.id }], confirmation).catch(cause => console.error("Notification directory retirement failed", cause))
        throw error
      }
      assert()
      for (const query of resources) if (queryClient.getQueryCache().find({ queryKey: query.queryKey, exact: true }) === query) void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true }, { cancelRefetch: false }).catch(() => undefined)
    },
  })
  const capture = useCallback((input: Input): Intent => { input.assertActive?.(); const view = source.capture(); view(); return { ...input, view, original: origin.begin().token,
    confirmation: captureBotDirectoryCommand(queryClient, communityKeys.botNotificationSetting(input.botId, input.scope.kind, input.scope.id)),
    resources: queryClient.getQueryCache().findAll({ predicate: (query) => [communityKeys.botNotificationSetting(input.botId, input.scope.kind, input.scope.id), communityKeys.inbox()].some((key) => key.length <= query.queryKey.length && key.every((part, i) => Object.is(part, query.queryKey[i]))) || query.queryKey.includes("read-state-snapshot") }) } }, [origin, source, queryClient])
  const assertCurrent = useCallback((args: Intent) => { origin.assert(args.original); args.view(); args.assertActive?.(); if (queryClient.getQueryCache().find({ queryKey: args.confirmation.queryKey, exact: true }) !== args.confirmation) throw new DOMException("Retired notification scope", "AbortError") }, [origin, queryClient])
  return useNativeMutationFacade(native, capture, assertCurrent)
}
