"use client"

import * as m from "#paraglide/messages"
import { useCallback, useMemo, useRef } from "react"
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query"
import {
  isPresenceOnline,
  isReactiveOnlyAccountPool,
  MACHINE_ACCOUNTS_CAPABILITY,
  MACHINE_ACCOUNTS_REACTIVE_CAPABILITY,
  resolveMachineAccountPoolId,
  type MachineAccountPoolState,
  type MachineAccountsOperation,
} from "@alook/shared"
import { toast } from "sonner"
import { ApiError } from "@/lib/errors"
import type { MachineWithOptionalCapabilities } from "@/lib/community/bots/runtime-updates"
import {
  formatMachineAccountsError,
  parseMachineAccountsErrorCode,
  type MachineAccountPoolActions,
  type MachineAccountsCacheEntry,
} from "@/lib/community/ws/machine-accounts-events"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityWsStore } from "@/stores/community/ws"
import { useMachineCommandRpc } from "./use-machine-command-rpc"
import { webSdk } from "@/lib/alook-sdk"
import { isOwnerSignCancelled, withOwnerSign } from "@/lib/owner-auth/egress-stub"

export function hasMachineAccountsCapability(capabilities: readonly string[] | undefined): boolean {
  return capabilities === undefined || capabilities.includes(MACHINE_ACCOUNTS_CAPABILITY)
}

export function hasReactiveAccountsCapability(capabilities: readonly string[] | undefined): boolean {
  return capabilities === undefined || capabilities.includes(MACHINE_ACCOUNTS_REACTIVE_CAPABILITY)
}

function extractApiErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  const structured = "code" in error && typeof error.code === "string" ? parseMachineAccountsErrorCode(error.code) : undefined
  if (structured) return structured
  const fromMessage = parseMachineAccountsErrorCode(error.message)
  if (fromMessage) return fromMessage
  if (error instanceof ApiError) {
    if (error.status === 429) return "RATE_LIMITED"
    if (error.status === 503) return "ACCOUNTS_UNAVAILABLE"
  }
  return undefined
}

export function useMachineAccounts(
  machine: MachineWithOptionalCapabilities,
  options: { enabled?: boolean; preview?: boolean } = {},
) {
  const { enabled = true, preview = false } = options
  const client = useQueryClient()
  const wsConnected = useCommunityWsStore((state) => state.connectionStatus === "connected")
  const isOnline = isPresenceOnline(machine.status)
  const capabilitySupported = hasMachineAccountsCapability(machine.capabilities)
  const reactiveCapabilitySupported = hasReactiveAccountsCapability(machine.capabilities)
  const canQuery = enabled && !preview && isOnline && wsConnected && capabilitySupported
  const key = useMemo(() => communityKeys.machineAccounts(machine.id), [machine.id])
  const { data } = useQuery<MachineAccountsCacheEntry>({ queryKey: key, queryFn: skipToken, gcTime: 5 * 60_000 })
  const silentNextRef = useRef(false)
  const silentRequestsRef = useRef(new Set<string>())

  const runRpc = useMachineCommandRpc<MachineAccountsCacheEntry, MachineAccountsOperation>({
    scopeKey: `machine-accounts:${machine.id}`,
    queryKey: key,
    dispatch: (requestId, operation, options) => webSdk.machines.runAccountsOperation(
      machine.id,
      requestId,
      operation,
      withOwnerSign(
        options,
        operation.type !== "list"
          ? {
            kind: "control", scope: "accounts:manage", machineId: machine.id,
            payload: { type: "accounts:manage", operation },
          }
          : null,
      ),
    ),
    active: canQuery,
    canStart: (current, op) => !current?.pendingRequestId || op.type === "login_cancel",
    onStart: (requestId, operation) => {
      if (silentNextRef.current) silentRequestsRef.current.add(requestId)
      silentNextRef.current = false
      client.setQueryData<MachineAccountsCacheEntry>(key, (prev) => ({
        snapshot: prev?.snapshot,
        lastEvent: prev?.lastEvent,
        ...(prev?.reactiveUpdateRequired ? { reactiveUpdateRequired: true } : {}),
        pendingRequestId: requestId,
        pendingOperation: operation.type,
      }))
    },
    classify: (current, requestId) =>
      !current
        ? "failed"
        : current.pendingRequestId === requestId
          ? "pending"
          : current.pendingRequestId || current.error
            ? "failed"
            : "success",
    onSettled: (_outcome, current, requestId) => {
      const silent = silentRequestsRef.current.delete(requestId)
      if (!silent && current?.error && !current.pendingRequestId) toast.error(current.error)
    },
    onFail: (requestId, op, reason, error) => {
      const silent = silentRequestsRef.current.delete(requestId)
      if (isOwnerSignCancelled(error)) {
        client.setQueryData<MachineAccountsCacheEntry>(key, (prev) =>
          prev?.pendingRequestId === requestId
            ? {
                snapshot: prev.snapshot,
                lastEvent: prev.lastEvent,
                ...(prev.reactiveUpdateRequired ? { reactiveUpdateRequired: true } : {}),
              }
            : prev,
        )
        return
      }
      const code = reason === "request" ? extractApiErrorCode(error) : undefined
      const isReactiveUpgradeOnly =
        code === "DAEMON_UPDATE_REQUIRED" && "poolId" in op && isReactiveOnlyAccountPool(op.poolId)
      const fallback = reason === "timeout"
        ? m.community_machines_accounts_timeout_error()
        : undefined
      const message = formatMachineAccountsError(code, fallback)
      let matched = false
      client.setQueryData<MachineAccountsCacheEntry>(key, (prev) => {
        if (prev?.pendingRequestId !== requestId) return prev
        matched = true
        return {
          snapshot: prev.snapshot,
          lastEvent: prev.lastEvent,
          error: message,
          errorCode: isReactiveUpgradeOnly ? undefined : code,
          ...(isReactiveUpgradeOnly || prev.reactiveUpdateRequired ? { reactiveUpdateRequired: true } : {}),
        }
      })
      if (!silent && matched) toast.error(message)
    },
    onAbort: (requestId) => {
      silentRequestsRef.current.delete(requestId)
      client.setQueryData<MachineAccountsCacheEntry>(key, (prev) =>
        prev?.pendingRequestId === requestId
          ? {
              snapshot: prev.snapshot,
              lastEvent: prev.lastEvent,
              ...(prev.reactiveUpdateRequired ? { reactiveUpdateRequired: true } : {}),
            }
          : prev,
      )
    },
  })

  const dispatch = useCallback(
    async (operation: MachineAccountsOperation, opts: { silentError?: boolean } = {}): Promise<boolean> => {
      if (preview || !enabled) return false
      if (!isOnline || !capabilitySupported || !wsConnected) {
        const code = !isOnline ? "MACHINE_OFFLINE" : !capabilitySupported ? "DAEMON_UPDATE_REQUIRED" : undefined
        const message = code
          ? formatMachineAccountsError(code)
          : m.community_machines_accounts_connection_lost()
        if (code) client.setQueryData<MachineAccountsCacheEntry>(key, (prev) => ({ ...prev, error: message, errorCode: code }))
        if (!opts.silentError) toast.error(message)
        return false
      }
      if ("poolId" in operation && isReactiveOnlyAccountPool(operation.poolId)) {
        const entry = client.getQueryData<MachineAccountsCacheEntry>(key)
        const snap = entry?.snapshot
        const missingFromSnapshot = Boolean(snap && snap.pools.length > 0 && !snap.pools.some((p) => p.poolId === operation.poolId))
        if (!reactiveCapabilitySupported || entry?.reactiveUpdateRequired || missingFromSnapshot) {
          const message = formatMachineAccountsError("DAEMON_UPDATE_REQUIRED")
          if (!opts.silentError) toast.error(message)
          return false
        }
      }
      silentNextRef.current = Boolean(opts.silentError)
      const ok = await runRpc(operation)
      silentNextRef.current = false
      return ok
    },
    [capabilitySupported, client, enabled, isOnline, key, preview, reactiveCapabilitySupported, runRpc, wsConnected],
  )

  const refresh = useCallback(
    (refreshQuota = false, silentError = false) => dispatch({ type: "list", refreshQuota }, { silentError }),
    [dispatch],
  )

  const getPool = useCallback(
    (runtimeId: string): MachineAccountPoolState | undefined => {
      const poolId = resolveMachineAccountPoolId(runtimeId)
      return poolId ? data?.snapshot?.pools.find((pool) => pool.poolId === poolId) : undefined
    },
    [data?.snapshot],
  )

  const getPoolActions = useCallback(
    (runtimeId: string): MachineAccountPoolActions | undefined => {
      const poolId = resolveMachineAccountPoolId(runtimeId)
      if (!poolId) return undefined
      const readPool = () => {
        const snap = client.getQueryData<MachineAccountsCacheEntry>(key)?.snapshot
        return { revision: snap?.revision ?? 0, pool: snap?.pools.find((item) => item.poolId === poolId) }
      }
      return {
        onSwitchAccount: (accountId) => {
          const { revision, pool } = readPool()
          const target = pool?.accounts.find((item) => item.id === accountId)
          return dispatch({ type: "switch", poolId, accountId: target?.isDefault ? null : accountId, expectedRevision: revision })
        },
        onSetAutoSwitch: (autoSwitchEnabled, switchThresholdPercent) =>
          dispatch({ type: "set_policy", poolId, autoSwitchEnabled, switchThresholdPercent, expectedRevision: readPool().revision }),
        onReorderAccount: (accountId, direction) => {
          const { revision, pool } = readPool()
          if (!pool) return false
          const sorted = [...pool.accounts].sort((a, b) => a.order - b.order)
          const idx = sorted.findIndex((item) => item.id === accountId)
          const swapIdx = direction === "up" ? idx - 1 : idx + 1
          if (idx < 0 || swapIdx < 0 || swapIdx >= sorted.length) return false
          ;[sorted[idx], sorted[swapIdx]] = [sorted[swapIdx]!, sorted[idx]!]
          return dispatch({ type: "reorder", poolId, accountIds: sorted.map((item) => item.id), expectedRevision: revision })
        },
        onRenameAccount: (accountId, label) =>
          dispatch({ type: "rename", poolId, accountId, label, expectedRevision: readPool().revision }),
        onRemoveAccount: (accountId) =>
          dispatch({ type: "remove", poolId, accountId, expectedRevision: readPool().revision }),
        onStartLogin: (accountId) => {
          const reauthId = accountId && accountId !== "default" ? accountId : undefined
          return dispatch({ type: "login_start", poolId, ...(reauthId ? { accountId: reauthId } : {}) })
        },
        onSubmitLoginCode: (flowId, code) => dispatch({ type: "login_submit_code", poolId, flowId, code }),
        onCancelLogin: (flowId) => {
          const activeFlowId = flowId ?? readPool().pool?.loginFlow?.flowId
          return activeFlowId ? dispatch({ type: "login_cancel", poolId, flowId: activeFlowId }) : false
        },
      }
    },
    [client, dispatch, key],
  )

  const unavailableNotice = !isOnline
    ? formatMachineAccountsError("MACHINE_OFFLINE")
    : !capabilitySupported || data?.errorCode === "DAEMON_UPDATE_REQUIRED"
      ? formatMachineAccountsError("DAEMON_UPDATE_REQUIRED")
      : !preview && !wsConnected
        ? m.community_machines_accounts_connection_lost()
        : undefined

  const getPoolUnavailableNotice = useCallback(
    (runtimeId: string): string | undefined => {
      if (unavailableNotice) return unavailableNotice
      const poolId = resolveMachineAccountPoolId(runtimeId)
      if (!poolId || !isReactiveOnlyAccountPool(poolId)) return undefined
      const snap = data?.snapshot
      const missingFromSnapshot = Boolean(snap && snap.pools.length > 0 && !snap.pools.some((p) => p.poolId === poolId))
      return !reactiveCapabilitySupported || data?.reactiveUpdateRequired || missingFromSnapshot
        ? formatMachineAccountsError("DAEMON_UPDATE_REQUIRED")
        : undefined
    },
    [data?.reactiveUpdateRequired, data?.snapshot, reactiveCapabilitySupported, unavailableNotice],
  )

  return {
    snapshot: data?.snapshot,
    busy: Boolean(data?.pendingRequestId),
    error: data?.error,
    errorCode: data?.errorCode,
    unavailableNotice,
    getPoolUnavailableNotice,
    getPool,
    getPoolActions,
    refresh,
  }
}

export type UseMachineAccountsResult = ReturnType<typeof useMachineAccounts>
