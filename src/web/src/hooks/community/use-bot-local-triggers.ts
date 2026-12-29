"use client"

import { useCallback, useMemo, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  LocalTriggersResponseSchema,
  type LocalTriggerOperation,
  type LocalTriggerSummary,
} from "@alook/shared"
import * as m from "#paraglide/messages"
import { webSdk } from "@/lib/alook-sdk"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { ApiError } from "@/lib/errors"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityMutationOrigin } from "./community-origin"
import { useCommunityViewSource } from "./use-community-view-source"

const DOMAIN_CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/
const IN_FLIGHT_POLL_MS = 2_000

const ANALYTICS_TARGET_BY_ACTION: Record<LocalTriggerOperation["action"], string> = {
  list: "list",
  setEnabled: "set_enabled",
  runNow: "run_now",
  delete: "delete",
}

export function extractLocalTriggerErrorCode(error: unknown): string | undefined {
  if (error instanceof ApiError) {
    if (error.serverCode) return error.serverCode
    if (error.kind === "timeout") return "LOCAL_TRIGGERS_TIMEOUT"
    if (error.status === 429) return "RATE_LIMITED"
    if (DOMAIN_CODE_RE.test(error.message)) return error.message
    return undefined
  }
  if (typeof error === "object" && error !== null) {
    const rec = error as { serverCode?: unknown; kind?: unknown; status?: unknown; message?: unknown }
    if (typeof rec.serverCode === "string" && rec.serverCode) return rec.serverCode
    if (rec.kind === "timeout") return "LOCAL_TRIGGERS_TIMEOUT"
    if (rec.status === 429) return "RATE_LIMITED"
    if (typeof rec.message === "string" && DOMAIN_CODE_RE.test(rec.message)) return rec.message
  }
  return undefined
}

function formatLocalTriggersError(
  action: LocalTriggerOperation["action"],
  code: string | undefined,
): string {
  if (code === "UPGRADE_REQUIRED") return m.community_bots_local_triggers_error_upgrade()
  if (code === "MACHINE_OFFLINE") return m.community_bots_local_triggers_error_offline()
  if (code === "LOCAL_TRIGGERS_TIMEOUT") return m.community_bots_local_triggers_error_timeout()
  if (code === "TRIGGER_NOT_FOUND") return m.community_bots_local_triggers_error_not_found()
  if (code === "RATE_LIMITED") return m.auth_error_rate_limited()
  return action === "list"
    ? m.community_bots_local_triggers_error_load()
    : m.community_bots_local_triggers_error_mutate()
}

export function analyticsTargetForLocalTriggerAction(
  action: LocalTriggerOperation["action"],
): string {
  return ANALYTICS_TARGET_BY_ACTION[action]
}

export function useBotLocalTriggers(botId: string, machineId: string, online: boolean) {
  const client = useQueryClient()
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource(`local-triggers:${machineId}:${botId}`, online)
  const key = useMemo(() => communityKeys.botLocalTriggers(machineId, botId), [machineId, botId])
  const [mutationError, setMutationError] = useState<string | undefined>(undefined)
  const [mutationErrorCode, setMutationErrorCode] = useState<string | undefined>(undefined)

  const query = useQuery<LocalTriggerSummary[]>({
    queryKey: key,
    enabled: online && Boolean(botId),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchInterval: (q) => (q.state.data?.some((t) => t.inFlight) ? IN_FLIGHT_POLL_MS : false),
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
        {
          surface: "privacy",
          errorCode: (err) => extractLocalTriggerErrorCode(err)?.toLowerCase(),
        },
      )
      view()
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
        {
          surface: "privacy",
          target: analyticsTargetForLocalTriggerAction(operation.action),
          errorCode: (err) => extractLocalTriggerErrorCode(err)?.toLowerCase(),
        },
      )
      view()
      const triggers = LocalTriggersResponseSchema.parse(raw).triggers
      await client.cancelQueries({ queryKey: key, exact: true })
      client.setQueryData<LocalTriggerSummary[]>(key, triggers)
      return triggers
    },
    onMutate: () => {
      setMutationError(undefined)
      setMutationErrorCode(undefined)
    },
    onError: (err, operation) => {
      const code = extractLocalTriggerErrorCode(err)
      if (code === "TRIGGER_NOT_FOUND") {
        void client.invalidateQueries({ queryKey: key, exact: true }).catch(() => undefined)
      }
      setMutationErrorCode(code)
      setMutationError(formatLocalTriggersError(operation.action, code))
    },
  })

  const queryErrorCode = query.isError ? extractLocalTriggerErrorCode(query.error) : undefined
  const activeUnavailableCode =
    mutationErrorCode === "UPGRADE_REQUIRED" || mutationErrorCode === "MACHINE_OFFLINE"
      ? mutationErrorCode
      : queryErrorCode === "UPGRADE_REQUIRED" || queryErrorCode === "MACHINE_OFFLINE"
        ? queryErrorCode
        : undefined
  const machineOffline = !online || activeUnavailableCode === "MACHINE_OFFLINE"
  const unavailable = !online
    ? m.community_bots_local_triggers_error_offline()
    : activeUnavailableCode
      ? formatLocalTriggersError("list", activeUnavailableCode)
      : undefined
  const error = unavailable
    ? undefined
    : mutationError ?? (query.isError ? formatLocalTriggersError("list", queryErrorCode) : undefined)

  const reload = useCallback(async (): Promise<boolean> => {
    if (!online) return false
    setMutationError(undefined)
    setMutationErrorCode(undefined)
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
