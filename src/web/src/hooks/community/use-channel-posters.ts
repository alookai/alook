"use client"

import { useCallback, useMemo, useState, useSyncExternalStore } from "react"
import { hashKey, useMutation, useQuery, useQueryClient, type QueryState } from "@tanstack/react-query"
import {
  canManageServer,
  evaluateChannelCapability,
  permissionToOverrideRelation,
  resolveChannelPermission,
  type ChannelBotDefaultPermission,
  type ChannelPermission,
  type ChannelPostingPolicy,
  type CommunityRole,
} from "@alook/shared"
import { apiFetch, toastApiError } from "@/lib/api/client"
import { communityKeys } from "@/lib/query-keys"
import type { Member } from "@/lib/community/models/people"

export type ReadOnlyPostersConfig = {
  allowedUserIds: ReadonlySet<string>
  canManage: boolean
  pendingUserIds?: ReadonlySet<string>
  onTogglePoster?: (member: Member, allow: boolean) => void
  /** Unified 3-tier channel permission extensions (optional for legacy callers). */
  isReadOnlyChannel?: boolean
  botDefaultPermission?: ChannelBotDefaultPermission
  readOnlyUserIds?: ReadonlySet<string>
  noAccessUserIds?: ReadonlySet<string>
  overridesByUserId?: ReadonlyMap<string, ChannelPermission>
  onSetPermission?: (member: Member, permission: ChannelPermission) => void
  onResetPermission?: (member: Member) => void
  onSetBotDefaultPermission?: (permission: ChannelBotDefaultPermission) => void
  botDefaultPermissionPending?: boolean
}

type ChannelPermissionOverrideItem = {
  userId: string
  permission: ChannelPermission
  name: string
  discriminator: string
  avatar: string
  avatarVersion: number
  role: CommunityRole
  kind: "human" | "bot"
  addedBy: string | null
  addedAt: string | null
}

type ChannelPermissionsResponse = {
  channelId: string
  postingPolicy: ChannelPostingPolicy
  botDefaultPermission: ChannelBotDefaultPermission
  overrides: ChannelPermissionOverrideItem[]
  readOnlyUserIds: string[]
  noAccessUserIds: string[]
  observed?: boolean
}

const EMPTY_IDS: ReadonlySet<string> = new Set()
const EMPTY_OVERRIDES: ReadonlyMap<string, ChannelPermission> = new Map()

function useChannelPermissionsQuery(channelId: string | null, enabled: boolean) {
  const query = useQuery<ChannelPermissionsResponse>({
    queryKey: communityKeys.channelPermissions(channelId ?? "__none__"),
    enabled: Boolean(channelId) && enabled,
    queryFn: ({ signal }) =>
      apiFetch<ChannelPermissionsResponse>(`/api/community/channels/${channelId}/permissions`, { signal }),
    staleTime: 30_000,
  })

  const data = query.data
  const overrides = data?.overrides
  const allowedUserIds = useMemo<ReadonlySet<string>>(() => {
    if (!overrides || overrides.length === 0) return EMPTY_IDS
    const set = new Set<string>()
    for (const row of overrides) {
      if (row.permission === "write") set.add(row.userId)
    }
    return set.size > 0 ? set : EMPTY_IDS
  }, [overrides])

  const overridesByUserId = useMemo<ReadonlyMap<string, ChannelPermission>>(() => {
    if (!overrides || overrides.length === 0) return EMPTY_OVERRIDES
    return new Map(overrides.map((row) => [row.userId, row.permission]))
  }, [overrides])

  const readOnlyUserIds = useMemo<ReadonlySet<string>>(() => {
    const ids = data?.readOnlyUserIds
    return ids && ids.length > 0 ? new Set(ids) : EMPTY_IDS
  }, [data?.readOnlyUserIds])

  const noAccessUserIds = useMemo<ReadonlySet<string>>(() => {
    const ids = data?.noAccessUserIds
    return ids && ids.length > 0 ? new Set(ids) : EMPTY_IDS
  }, [data?.noAccessUserIds])

  return {
    ...query,
    overrides: overrides ?? [],
    allowedUserIds,
    overridesByUserId,
    readOnlyUserIds,
    noAccessUserIds,
  }
}

function applyOptimisticPermission(
  previous: ChannelPermissionsResponse,
  input: {
    userId: string
    permission: ChannelPermission | null
    resolvedPermission?: ChannelPermission
    member?: {
      name: string
      discriminator: string
      avatar: string
      avatarVersion?: number
      role: CommunityRole
      kind?: "human" | "bot"
    }
  },
): ChannelPermissionsResponse {
  const nextOverrides = previous.overrides.filter((row) => row.userId !== input.userId)
  if (input.permission !== null) {
    const existing = previous.overrides.find((row) => row.userId === input.userId)
    nextOverrides.push({
      userId: input.userId,
      permission: input.permission,
      name: input.member?.name ?? existing?.name ?? input.userId,
      discriminator: input.member?.discriminator ?? existing?.discriminator ?? "0000",
      avatar: input.member?.avatar ?? existing?.avatar ?? "",
      avatarVersion: input.member?.avatarVersion ?? existing?.avatarVersion ?? 0,
      role: input.member?.role ?? existing?.role ?? "member",
      kind: input.member?.kind ?? existing?.kind ?? "human",
      addedBy: null,
      addedAt: new Date().toISOString(),
    })
  }
  const effectivePermission = input.resolvedPermission ?? resolveChannelPermission(
    { postingPolicy: previous.postingPolicy, botDefaultPermission: previous.botDefaultPermission },
    {
      userId: input.userId,
      role: input.member?.role ?? "member",
      isBot: input.member?.kind === "bot",
    },
    input.permission ? permissionToOverrideRelation(input.permission) : null,
  )
  const nextReadOnly = previous.readOnlyUserIds.filter((id) => id !== input.userId)
  const nextNoAccess = previous.noAccessUserIds.filter((id) => id !== input.userId)
  if (effectivePermission === "read") nextReadOnly.push(input.userId)
  else if (effectivePermission === "none") nextNoAccess.push(input.userId)

  return {
    ...previous,
    overrides: nextOverrides,
    readOnlyUserIds: nextReadOnly,
    noAccessUserIds: nextNoAccess,
  }
}

function useSetChannelPermission(channelId: string | null) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      userId: string
      permission: ChannelPermission
      member?: {
        name: string
        discriminator: string
        avatar: string
        avatarVersion?: number
        role: CommunityRole
        kind?: "human" | "bot"
      }
    }) => {
      if (!channelId) throw new Error("missing channel id")
      return apiFetch<{ ok: true; channelId: string; userId: string; permission: ChannelPermission }>(
        `/api/community/channels/${channelId}/permissions/${encodeURIComponent(input.userId)}`,
        {
          method: "PUT",
          body: JSON.stringify({ permission: input.permission }),
        },
      )
    },
    onMutate: async (input) => {
      if (!channelId) return { previous: undefined }
      const key = communityKeys.channelPermissions(channelId)
      await queryClient.cancelQueries({ queryKey: key, exact: true })
      const previous = queryClient.getQueryData<ChannelPermissionsResponse>(key)
      if (previous) {
        queryClient.setQueryData<ChannelPermissionsResponse>(
          key,
          applyOptimisticPermission(previous, {
            userId: input.userId,
            permission: input.permission,
            member: input.member,
          }),
        )
      }
      return { previous }
    },
    onError: (_err, _input, context) => {
      if (channelId && context?.previous) {
        queryClient.setQueryData(communityKeys.channelPermissions(channelId), context.previous)
      }
    },
    onSettled: () => {
      if (!channelId) return
      void queryClient.invalidateQueries({
        queryKey: communityKeys.channelPermissions(channelId),
        exact: true,
      })
      void queryClient.invalidateQueries({
        queryKey: communityKeys.channelPosters(channelId),
        exact: true,
      })
    },
  })
}

function useResetChannelPermission(channelId: string | null) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: async (input: {
      userId: string
      member?: {
        name: string
        discriminator: string
        avatar: string
        avatarVersion?: number
        role: CommunityRole
        kind?: "human" | "bot"
      }
    }) => {
      if (!channelId) throw new Error("missing channel id")
      return apiFetch<{
        ok: true
        channelId: string
        userId: string
        permission: null
        resultingPermission: ChannelPermission
      }>(
        `/api/community/channels/${channelId}/permissions/${encodeURIComponent(input.userId)}`,
        { method: "DELETE" },
      )
    },
    onMutate: async (input) => {
      if (!channelId) return { previous: undefined }
      const key = communityKeys.channelPermissions(channelId)
      await queryClient.cancelQueries({ queryKey: key, exact: true })
      const previous = queryClient.getQueryData<ChannelPermissionsResponse>(key)
      if (previous) {
        queryClient.setQueryData<ChannelPermissionsResponse>(
          key,
          applyOptimisticPermission(previous, {
            userId: input.userId,
            permission: null,
            member: input.member,
          }),
        )
      }
      return { previous }
    },
    onSuccess: (data, input) => {
      if (!channelId) return
      const key = communityKeys.channelPermissions(channelId)
      const current = queryClient.getQueryData<ChannelPermissionsResponse>(key)
      if (current) {
        queryClient.setQueryData<ChannelPermissionsResponse>(
          key,
          applyOptimisticPermission(current, {
            userId: input.userId,
            permission: null,
            resolvedPermission: data.resultingPermission,
            member: input.member,
          }),
        )
      }
    },
    onError: (_err, _input, context) => {
      if (channelId && context?.previous) {
        queryClient.setQueryData(communityKeys.channelPermissions(channelId), context.previous)
      }
    },
    onSettled: () => {
      if (!channelId) return
      void queryClient.invalidateQueries({
        queryKey: communityKeys.channelPermissions(channelId),
        exact: true,
      })
      void queryClient.invalidateQueries({
        queryKey: communityKeys.channelPosters(channelId),
        exact: true,
      })
    },
  })
}

function isChannelPermissionsInvalidated(state: QueryState<unknown, unknown> | undefined): boolean {
  if (!state?.isInvalidated) return false
  const data = state.data as { observed?: boolean } | undefined
  // Persisted display windows hydrate with `observed: false` and `isInvalidated: true`
  // so TanStack Query revalidates them once network reads unhold; keep their restored
  // permission state readable until fresh data arrives or a live WS event fences it.
  if (data?.observed === false) return false
  // TanStack Query marks a query `isInvalidated: true` on any fetch error and
  // preserves that flag when a subsequent retry resets `status` to `"pending"`.
  // Treat the query as invalidated only when live-observed cached permissions
  // data is stale (`data !== undefined`) or an un-errored initial pending fetch
  // was explicitly invalidated (`status === "pending" && errorUpdateCount === 0`).
  return data !== undefined || (state.status === "pending" && state.errorUpdateCount === 0)
}

function useIsChannelPermissionsInvalidated(channelId: string | null, enabled: boolean): boolean {
  const queryClient = useQueryClient()
  const queryKey = useMemo(
    () => communityKeys.channelPermissions(channelId ?? "__none__"),
    [channelId],
  )
  const keyHash = useMemo(() => hashKey(queryKey), [queryKey])
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!enabled || !channelId) return () => {}
      let lastValue = isChannelPermissionsInvalidated(queryClient.getQueryState(queryKey))
      return queryClient.getQueryCache().subscribe((event) => {
        if (event.query.queryHash !== keyHash || event.type === "added") return
        const nextValue = isChannelPermissionsInvalidated(event.query.state)
        if (nextValue === lastValue) return
        lastValue = nextValue
        onStoreChange()
      })
    },
    [channelId, enabled, keyHash, queryClient, queryKey],
  )
  const getSnapshot = useCallback(
    () => Boolean(enabled && channelId && isChannelPermissionsInvalidated(queryClient.getQueryState(queryKey))),
    [channelId, enabled, queryClient, queryKey],
  )
  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}

export function useReadOnlyChannelPosters({
  anchorChannelId,
  postingPolicy,
  botDefaultPermission = "write",
  isChildChannel,
  isPrivate,
  viewerUserId,
  viewerRole,
  entryCanSend,
  enabled,
  onSetBotDefaultPermission,
  botDefaultPermissionPending = false,
}: {
  anchorChannelId: string | null
  postingPolicy: ChannelPostingPolicy
  botDefaultPermission?: ChannelBotDefaultPermission
  isChildChannel: boolean
  isPrivate: boolean
  viewerUserId: string
  viewerRole: CommunityRole | undefined
  entryCanSend?: boolean
  enabled: boolean
  onSetBotDefaultPermission?: (permission: ChannelBotDefaultPermission) => void
  botDefaultPermissionPending?: boolean
}) {
  const isReadOnlyChannel = postingPolicy === "admins_only"
  const permissionsQuery = useChannelPermissionsQuery(anchorChannelId, enabled)
  const setPermissionMut = useSetChannelPermission(anchorChannelId)
  const resetPermissionMut = useResetChannelPermission(anchorChannelId)
  const [pendingUserIds, setPendingUserIds] = useState<ReadonlySet<string>>(() => new Set())

  const viewerOverride = permissionsQuery.overridesByUserId.get(viewerUserId)
  const viewerOverrideRelation = viewerOverride ? permissionToOverrideRelation(viewerOverride) : null
  const permissionsInvalidated = useIsChannelPermissionsInvalidated(anchorChannelId, enabled)
  const evaluateWriteCapability = (role: CommunityRole) => evaluateChannelCapability(
    { userId: viewerUserId, role, isBot: false },
    isChildChannel ? "channel.reply_thread" : "channel.post",
    {
      isPrivate,
      isCreator: false,
      isChannelMember: true,
      postingPolicy,
      botDefaultPermission,
      permissionOverride: viewerOverrideRelation,
    },
  )
  const canPostFromPermissions = !permissionsQuery.readOnlyUserIds.has(viewerUserId)
    && !permissionsQuery.noAccessUserIds.has(viewerUserId)
    && viewerOverride !== "read"
    && viewerOverride !== "none"
  const canPost = (() => {
    if (viewerRole !== undefined && canManageServer(viewerRole)) return true
    if (enabled && permissionsInvalidated) return false
    if (permissionsQuery.data !== undefined) {
      if (permissionsQuery.data.observed === false || viewerRole === undefined) {
        return canPostFromPermissions
      }
      return evaluateWriteCapability(viewerRole)
    }
    if (entryCanSend !== undefined) return entryCanSend
    if (enabled) return false
    return viewerRole === undefined ? false : evaluateWriteCapability(viewerRole)
  })()
  // Channel permissions are anchored on top-level channels only; threads and
  // forum posts inherit them read-only so actions inside a post never silently
  // mutate the entire parent channel.
  const canManagePermissions = !isChildChannel
    && viewerRole !== undefined
    && evaluateChannelCapability(
      { userId: viewerUserId, role: viewerRole },
      "channel.manage_posting_policy",
      {
        isPrivate,
        isCreator: false,
        isChannelMember: true,
        postingPolicy,
      },
    )
  const canManagePosters = isReadOnlyChannel && canManagePermissions

  const markPending = useCallback((userId: string) => {
    setPendingUserIds((current) => {
      const next = new Set(current)
      next.add(userId)
      return next
    })
  }, [])
  const clearPending = useCallback((userId: string) => {
    setPendingUserIds((current) => {
      if (!current.has(userId)) return current
      const next = new Set(current)
      next.delete(userId)
      return next
    })
  }, [])

  const memberPayload = (member: Member) => ({
    name: member.name,
    discriminator: member.discriminator,
    avatar: member.avatar,
    avatarVersion: member.avatarVersion,
    role: member.role,
    kind: member.kind,
  })

  const handleSetPermission = useCallback((member: Member, permission: ChannelPermission) => {
    if (isChildChannel) return
    markPending(member.userId)
    setPermissionMut.mutate(
      { userId: member.userId, permission, member: memberPayload(member) },
      {
        onError: (error) => toastApiError(error, "Failed to update channel permission"),
        onSettled: () => clearPending(member.userId),
      },
    )
  }, [clearPending, isChildChannel, markPending, setPermissionMut])

  const handleResetPermission = useCallback((member: Member) => {
    if (isChildChannel) return
    markPending(member.userId)
    resetPermissionMut.mutate(
      { userId: member.userId, member: memberPayload(member) },
      {
        onError: (error) => toastApiError(error, "Failed to reset channel permission"),
        onSettled: () => clearPending(member.userId),
      },
    )
  }, [clearPending, isChildChannel, markPending, resetPermissionMut])

  const handleTogglePoster = useCallback((member: Member, allow: boolean) => {
    if (allow) {
      handleSetPermission(member, "write")
    } else if (isReadOnlyChannel) {
      handleResetPermission(member)
    } else {
      handleSetPermission(member, "read")
    }
  }, [handleResetPermission, handleSetPermission, isReadOnlyChannel])

  const hasPermissionLayer =
    isReadOnlyChannel
    || botDefaultPermission !== "write"
    || permissionsQuery.readOnlyUserIds.size > 0
    || permissionsQuery.noAccessUserIds.size > 0
    || permissionsQuery.overridesByUserId.size > 0
    || canManagePermissions

  const readOnlyPosters = useMemo<ReadOnlyPostersConfig | undefined>(() => {
    if (!hasPermissionLayer) return undefined
    return {
      allowedUserIds: permissionsQuery.allowedUserIds,
      canManage: canManagePermissions,
      pendingUserIds,
      onTogglePoster: canManagePermissions ? handleTogglePoster : undefined,
      isReadOnlyChannel,
      botDefaultPermission,
      readOnlyUserIds: permissionsQuery.readOnlyUserIds,
      noAccessUserIds: permissionsQuery.noAccessUserIds,
      overridesByUserId: permissionsQuery.overridesByUserId,
      onSetPermission: canManagePermissions ? handleSetPermission : undefined,
      onResetPermission: canManagePermissions ? handleResetPermission : undefined,
      onSetBotDefaultPermission: canManagePermissions ? onSetBotDefaultPermission : undefined,
      botDefaultPermissionPending: canManagePermissions ? botDefaultPermissionPending : undefined,
    }
  }, [
    botDefaultPermission,
    botDefaultPermissionPending,
    canManagePermissions,
    handleResetPermission,
    handleSetPermission,
    handleTogglePoster,
    hasPermissionLayer,
    isReadOnlyChannel,
    onSetBotDefaultPermission,
    pendingUserIds,
    permissionsQuery.allowedUserIds,
    permissionsQuery.noAccessUserIds,
    permissionsQuery.overridesByUserId,
    permissionsQuery.readOnlyUserIds,
  ])

  return {
    isReadOnlyChannel,
    canPost,
    canManagePosters,
    allowedPosterCount: permissionsQuery.allowedUserIds.size,
    noAccessUserIds: permissionsQuery.noAccessUserIds,
    readOnlyPosters,
  }
}
