"use client"

import { useCallback, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  LocalTriggersResponseSchema,
  type LocalTriggerOperation,
  type LocalTriggerSummary,
} from "@alook/shared"
import { webSdk } from "@/lib/alook-sdk"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityMutationOrigin } from "./community-origin"
import { useCommunityViewSource } from "./use-community-view-source"

function extractErrorCode(error: unknown): string | undefined {
  return error instanceof Error && error.message ? error.message : undefined
}

function formatLocalTriggersError(
  action: LocalTriggerOperation["action"],
  code: string | undefined,
): string {
  if (code === "UPGRADE_REQUIRED") {
    return "Update Alook on this machine to view local triggers."
  }
  if (code === "MACHINE_OFFLINE") {
    return "Machine is offline. Reconnect to view local triggers."
  }
  if (code === "LOCAL_TRIGGERS_TIMEOUT") {
    return "Your computer took too long to respond. Reload to try again."
  }
  if (code === "TRIGGER_NOT_FOUND") {
    return "This trigger was removed. Reload to refresh the list."
  }
  return action === "list"
    ? "Could not load local triggers. Reload to try again."
    : "Could not confirm the change. Reload to refresh the list."
}

export function useBotLocalTriggers(botId: string, machineId: string, online: boolean) {
  const client = useQueryClient()
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource(`local-triggers:${machineId}:${botId}`, online)
  const key = useMemo(() => communityKeys.botLocalTriggers(machineId, botId), [machineId, botId])
  const [mutationError, setMutationError] = useState<string | undefined>(undefined)

  const query = useQuery<LocalTriggerSummary[]>({
    queryKey: key,
    enabled: online && Boolean(botId),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    queryFn: async ({ signal }) => {
      const view = source.capture()
      view()
      const raw = await measureAnalyticsOperation(
        "privacy.local_triggers.load",
        () =>
          origin.run(
            (options) => webSdk.bots.runLocalTriggersOperation(botId, { action: "list" }, options),
            { signal: AbortSignal.any([signal, view.signal]), assertActive: view },
          ),
        { surface: "privacy" },
      )
      view()
      setMutationError(undefined)
      return LocalTriggersResponseSchema.parse(raw).triggers
    },
  })

  const mutation = useMutation<LocalTriggerSummary[], unknown, LocalTriggerOperation>({
    mutationKey: [...key, "mutate"],
    retry: false,
    mutationFn: async (operation) => {
      const view = source.capture()
      view()
      const raw = await measureAnalyticsOperation(
        "privacy.local_triggers.mutate",
        () =>
          origin.run(
            (options) => webSdk.bots.runLocalTriggersOperation(botId, operation, options),
            { signal: view.signal, assertActive: view },
          ),
        { surface: "privacy", target: operation.action },
      )
      view()
      return LocalTriggersResponseSchema.parse(raw).triggers
    },
    onMutate: () => {
      setMutationError(undefined)
    },
    onSuccess: (triggers) => {
      client.setQueryData<LocalTriggerSummary[]>(key, triggers)
    },
    onError: (err, operation) => {
      const code = extractErrorCode(err)
      if (code === "TRIGGER_NOT_FOUND") {
        void client.invalidateQueries({ queryKey: key, exact: true }).catch(() => undefined)
      }
      setMutationError(formatLocalTriggersError(operation.action, code))
    },
  })

  const queryErrorCode = query.isError ? extractErrorCode(query.error) : undefined
  const machineOffline = !online || queryErrorCode === "MACHINE_OFFLINE"
  const unavailable = !online
    ? "Machine is offline. Reconnect to view local triggers."
    : queryErrorCode === "UPGRADE_REQUIRED" || queryErrorCode === "MACHINE_OFFLINE"
      ? formatLocalTriggersError("list", queryErrorCode)
      : undefined
  const error = unavailable
    ? undefined
    : mutationError ?? (query.isError ? formatLocalTriggersError("list", queryErrorCode) : undefined)

  const reload = useCallback(async (): Promise<boolean> => {
    if (!online) return false
    setMutationError(undefined)
    const res = await query.refetch()
    return !res.isError
  }, [online, query])

  const runMutation = useCallback(
    async (operation: LocalTriggerOperation): Promise<boolean> => {
      if (!online || mutation.isPending) return false
      try {
        await mutation.mutateAsync(operation)
        return true
      } catch {
        return false
      }
    },
    [online, mutation],
  )

  return {
    triggers: query.data,
    loading: online && query.isPending && !query.data,
    pending: query.isFetching || mutation.isPending,
    unavailable,
    error,
    machineOffline,
    reload,
    setEnabled: (triggerId: string, enabled: boolean) =>
      runMutation({ action: "setEnabled", triggerId, enabled }),
    runNow: (triggerId: string) => runMutation({ action: "runNow", triggerId }),
    remove: (triggerId: string) => runMutation({ action: "delete", triggerId }),
  }
}
