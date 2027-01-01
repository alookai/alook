"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  LocalTriggersResponseSchema,
  type LocalTriggerOperation,
  type LocalTriggerSummary,
} from "@alook/shared"
import * as m from "#paraglide/messages"
import { webSdk } from "@/lib/alook-sdk"
import { measureAnalyticsOperation } from "@/lib/analytics-foundation"
import { communityKeys } from "@/lib/query-keys"
import { isOwnerSignCancelled, withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { getErrorDomainCode, getErrorMessage, type FeatureErrorMap } from "@/lib/errors"
import { useCommunityMutationOrigin } from "./community-origin"
import { useCommunityViewSource } from "./use-community-view-source"

export const IN_FLIGHT_POLL_MS = 4_500

const ANALYTICS_TARGET_BY_ACTION: Record<LocalTriggerOperation["action"], string> = {
  list: "list",
  setEnabled: "set_enabled",
  runNow: "run_now",
  delete: "delete",
}

const isUnavailableCode = (code: string | undefined) =>
  code === "UPGRADE_REQUIRED" || code === "MACHINE_OFFLINE"

const LOCAL_TRIGGERS_ERROR_MAP: FeatureErrorMap = {
  upgrade_required: () => m.community_bots_local_triggers_error_upgrade(),
  machine_offline: () => m.community_bots_local_triggers_error_offline(),
  bot_inactive: () => m.community_bots_local_triggers_error_bot_inactive(),
  local_triggers_timeout: () => m.community_bots_local_triggers_error_timeout(),
  trigger_not_found: () => m.community_bots_local_triggers_error_not_found(),
  rate_limited: () => m.auth_error_rate_limited(),
}

export function extractLocalTriggerErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined
  const rec = error as { kind?: unknown; status?: unknown; message?: unknown }
  if (rec.kind === "timeout") return "LOCAL_TRIGGERS_TIMEOUT"
  const domain = getErrorDomainCode(error)
  if (domain) return domain.toUpperCase()
  if (rec.status === 429) return "RATE_LIMITED"
  if (typeof rec.message === "string" && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(rec.message)) {
    return rec.message
  }
  return undefined
}

function formatLocalTriggersError(action: LocalTriggerOperation["action"], code: string | undefined): string {
  const fallback = action === "list"
    ? m.community_bots_local_triggers_error_load()
    : m.community_bots_local_triggers_error_mutate()
  if (!code) return fallback
  return getErrorMessage({ domainCode: code }, fallback, LOCAL_TRIGGERS_ERROR_MAP)
}

export function analyticsTargetForLocalTriggerAction(action: LocalTriggerOperation["action"]): string {
  return ANALYTICS_TARGET_BY_ACTION[action]
}

export function useBotLocalTriggers(botId: string, machineId: string, online: boolean, botActive = true) {
  const client = useQueryClient()
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource(`local-triggers:${machineId}:${botId}`, online)
  const key = useMemo(() => communityKeys.botLocalTriggers(machineId, botId), [machineId, botId])
  const [mutationFailure, setMutationFailure] = useState<{ code?: string; message: string } | undefined>()
  const [prevOnline, setPrevOnline] = useState(online)
  const [prevBotActive, setPrevBotActive] = useState(botActive)

  if (prevOnline !== online) {
    setPrevOnline(online)
    if (online && isUnavailableCode(mutationFailure?.code)) setMutationFailure(undefined)
  }
  if (prevBotActive !== botActive) {
    setPrevBotActive(botActive)
    if (mutationFailure?.code === "BOT_INACTIVE") setMutationFailure(undefined)
  }

  const prevBotActiveRef = useRef(botActive)
  useEffect(() => {
    if (prevBotActiveRef.current === botActive) return
    prevBotActiveRef.current = botActive
    if (online) void client.invalidateQueries({ queryKey: key, exact: true })
  }, [botActive, client, key, online])

  const unavailableMutation = isUnavailableCode(mutationFailure?.code)
  const botInactiveFailure = mutationFailure?.code === "BOT_INACTIVE"
  const errorCode = (err: unknown) => extractLocalTriggerErrorCode(err)?.toLowerCase()

  const query = useQuery<LocalTriggerSummary[]>({
    queryKey: key,
    enabled: online && Boolean(botId),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchInterval: (q) => {
      if (q.state.status === "error" || unavailableMutation || botInactiveFailure || !botActive) return false
      return q.state.data?.some((t) => t.inFlight) ? IN_FLIGHT_POLL_MS : false
    },
    queryFn: async ({ signal }) => {
      const view = source.capture()
      view()
      const raw = await measureAnalyticsOperation(
        "privacy.local_triggers.load",
        () => origin.run(
          (options) => webSdk.bots.runLocalTriggersOperation(botId, { action: "list" }, options),
          { signal: AbortSignal.any([signal, view.signal]), assertActive: view },
        ),
        { surface: "privacy", errorCode },
      )
      view()
      const triggers = LocalTriggersResponseSchema.parse(raw).triggers
      setMutationFailure((prev) =>
        isUnavailableCode(prev?.code) || prev?.code === "BOT_INACTIVE" ? undefined : prev,
      )
      return triggers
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
        () => origin.run(
          (options) => webSdk.bots.runLocalTriggersOperation(
            botId,
            operation,
            withOwnerSign(
              options,
              operation.action !== "list"
                ? {
                  kind: "control",
                  scope: "local_triggers:manage",
                  machineId,
                  payload: { type: "local_triggers:manage", botId, operation },
                }
                : null,
            ),
          ),
          { signal: view.signal, assertActive: view },
        ),
        { surface: "privacy", target: analyticsTargetForLocalTriggerAction(operation.action), errorCode },
      )
      view()
      const triggers = LocalTriggersResponseSchema.parse(raw).triggers
      await client.cancelQueries({ queryKey: key, exact: true })
      client.setQueryData<LocalTriggerSummary[]>(key, triggers)
      return triggers
    },
    onMutate: () => setMutationFailure(undefined),
    onError: (err, operation) => {
      if (isOwnerSignCancelled(err)) return
      const code = extractLocalTriggerErrorCode(err)
      if (code === "TRIGGER_NOT_FOUND") {
        void client.invalidateQueries({ queryKey: key, exact: true }).catch(() => undefined)
      }
      setMutationFailure({ code, message: formatLocalTriggersError(operation.action, code) })
    },
  })

  const queryErrorCode = query.isError ? extractLocalTriggerErrorCode(query.error) : undefined
  const activeUnavailableCode = unavailableMutation
    ? mutationFailure?.code
    : isUnavailableCode(queryErrorCode) ? queryErrorCode : undefined
  const machineOffline = !online || activeUnavailableCode === "MACHINE_OFFLINE"
  const unavailable = !online
    ? m.community_bots_local_triggers_error_offline()
    : activeUnavailableCode ? formatLocalTriggersError("list", activeUnavailableCode) : undefined
  const error = unavailable
    ? undefined
    : mutationFailure?.message ?? (query.isError ? formatLocalTriggersError("list", queryErrorCode) : undefined)

  const reload = useCallback(async (): Promise<boolean> => {
    if (!online) return false
    setMutationFailure(undefined)
    return !(await query.refetch()).isError
  }, [online, query])

  const runMutation = useCallback(async (operation: LocalTriggerOperation): Promise<boolean> => {
    const blockedWhileInactive = !botActive
      && (operation.action === "runNow" || (operation.action === "setEnabled" && operation.enabled))
    if (!online || mutation.isPending || blockedWhileInactive) return false
    try {
      await mutation.mutateAsync(operation)
      return true
    } catch {
      return false
    }
  }, [online, botActive, mutation])

  return {
    triggers: query.data,
    loading: online && query.isPending && !query.data,
    pending: query.isFetching || mutation.isPending,
    unavailable,
    error,
    machineOffline,
    reload,
    setEnabled: (triggerId: string, enabled: boolean) => runMutation({ action: "setEnabled", triggerId, enabled }),
    runNow: (triggerId: string) => runMutation({ action: "runNow", triggerId }),
    remove: (triggerId: string) => runMutation({ action: "delete", triggerId }),
  }
}
