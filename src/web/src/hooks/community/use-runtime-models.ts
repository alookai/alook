"use client"

import { useCallback, useEffect, useMemo, useRef } from "react"
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query"
import { RuntimeModelDiscoveryResultSchema } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { isAbortError } from "@/lib/errors"
import { handleRuntimeModels, type RuntimeModelsState } from "@/lib/community/ws/presence-machine-events"
import { useCommunityMutationOrigin } from "./community-origin"

export type { RuntimeModelsState } from "@/lib/community/ws/presence-machine-events"

export function useRuntimeModels(machineId: string, runtimeId: string, options?: { open?: boolean }) {
  const queryClient = useQueryClient()
  const origin = useCommunityMutationOrigin()
  const ownedRequest = useRef<string | null>(null)
  const queryKey = useMemo(() => communityKeys.runtimeModels(machineId, runtimeId), [machineId, runtimeId])
  const { data } = useQuery<RuntimeModelsState>({ queryKey, queryFn: skipToken, gcTime: 60_000 })

  const finishError = useCallback((requestId: string, message: string) => {
    queryClient.setQueryData<RuntimeModelsState>(queryKey, (current) =>
      current?.requestId === requestId && current.status === "pending"
        ? { requestId, status: "error", code: "DISCOVERY_FAILED", message }
        : current,
    )
  }, [queryClient, queryKey])

  const cancel = useCallback(() => {
    queryClient.setQueryData<RuntimeModelsState>(queryKey, (current) =>
      current?.status === "pending" && current.requestId === ownedRequest.current
        ? { requestId: current.requestId, status: "cancelled" } : current,
    )
    ownedRequest.current = null
  }, [queryClient, queryKey])

  const discover = useCallback((refresh = false) => {
    if (!machineId || !runtimeId) return
    if (queryClient.getQueryData<RuntimeModelsState>(queryKey)?.status === "pending") return
    const requestId = crypto.randomUUID()
    ownedRequest.current = requestId
    queryClient.setQueryData<RuntimeModelsState>(queryKey, { requestId, status: "pending", transport: "http" })
    const { token } = origin.begin()
    void origin.request<{ requestId: string; machineId: string; backendId: string; source: string; observedAt: string; result: unknown }>(token, `/api/community/machines/${encodeURIComponent(machineId)}/discover-models?wait=1`, {
      method: "POST", body: JSON.stringify({ requestId, runtimeId, ...(refresh ? { refresh: true } : {}) }), signal: AbortSignal.timeout(55_000),
    }).then(async (response) => {
      origin.assert(token)
      const result = RuntimeModelDiscoveryResultSchema.safeParse(response.result)
      if (response.requestId !== requestId || response.machineId !== machineId || response.backendId !== runtimeId || !result.success
        || !["cached_report", "fresh_discovery"].includes(response.source) || !Number.isFinite(Date.parse(response.observedAt))) throw new Error("Could not load models.")
      await handleRuntimeModels({ type: "community:runtime.models", requestId, machineId, runtimeId, result: result.data }, { queryClient }, "http")
    }).catch((error: unknown) => {
      if (isAbortError(error)) return
      const message = typeof error === "object" && error !== null && "name" in error && error.name === "TimeoutError" ? "Couldn’t load models in time. Try again."
        : error instanceof Error ? error.message : "Could not load models."
      finishError(requestId, message === "UPGRADE_REQUIRED" ? "Update the connector on this machine to see available models."
        : message === "MACHINE_OFFLINE" ? "This machine is offline." : message)
    })
  }, [finishError, machineId, origin, queryClient, queryKey, runtimeId])

  const open = Boolean(options?.open)
  const lastAutoKeyRef = useRef<string | null>(null)
  useEffect(() => {
    if (!open || !machineId || !runtimeId) {
      lastAutoKeyRef.current = null
      return
    }
    const scopeKey = `${machineId}\0${runtimeId}`
    if (lastAutoKeyRef.current === scopeKey) return
    lastAutoKeyRef.current = scopeKey
    discover()
  }, [discover, machineId, open, runtimeId])

  useEffect(() => cancel, [cancel])

  return {
    isPending: data?.status === "pending",
    error: data?.status === "error" ? data.message : null,
    onOpenChange: (nextOpen: boolean) => nextOpen ? discover() : cancel(),
    retry: () => discover(true),
  }
}
