"use client"

import { useCallback, useEffect, useMemo } from "react"
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query"
import { PII_TEXT_MAX_BYTES, utf8ByteLength, type PiiOperation, type PiiSnapshot } from "@alook/shared"
import { communityKeys } from "@/lib/query-keys"
import { useCommunityWsStore } from "@/stores/community/ws"
import { useMachineCommandRpc } from "./use-machine-command-rpc"
import { isOwnerSignCancelled } from "@/lib/owner-auth/sign-context"
import { withOwnerSign } from "@/lib/owner-auth/egress-stub"
import { webSdk } from "@/lib/alook-sdk"

export type BotPiiState = {
  requestId: string
  status: "pending" | "complete" | "error"
  snapshot?: PiiSnapshot
  error?: string
  errorCode?: string
  uncertain?: boolean
  operation?: PiiOperation["action"]
  output?: string
  triggeredFilters?: { id: string; name: string }[]
}

function piiFailureMessage(action: PiiOperation["action"], reason: "timeout" | "request", code?: string): string {
  if (reason === "request" && code === "UPGRADE_REQUIRED") return "Update Alook on this machine to manage privacy filters."
  if (reason === "request" && code === "MACHINE_OFFLINE") return "This machine is offline. Reconnect and reload filters."
  if (action === "preview") {
    return reason === "timeout"
      ? "The test timed out. Run it again when your machine is online."
      : "Could not run the test. Try again."
  }
  return action === "list"
    ? "Could not load filters. Reload to try again."
    : "Could not confirm the change. Reload filters before making another change."
}

export function useBotPii(botId: string, machineId: string, online: boolean) {
  const client = useQueryClient()
  const connected = useCommunityWsStore((state) => state.connectionStatus === "connected")
  const key = useMemo(() => communityKeys.botPii(machineId, botId), [machineId, botId])
  const { data } = useQuery<BotPiiState>({ queryKey: key, queryFn: skipToken, gcTime: 0 })

  const run = useMachineCommandRpc<BotPiiState, PiiOperation>({
    scopeKey: `pii:${machineId}:${botId}`,
    queryKey: key,
    dispatch: (requestId, operation, options) => {
      const weakening = operation.action === "remove" || (operation.action === "setEnabled" && !operation.enabled)
      const signedOpts = withOwnerSign(
        options,
        weakening
          ? {
            kind: "control", scope: "pii:manage", machineId,
            payload: { type: "pii:manage", botId, operation },
          }
          : null,
      )
      return webSdk.bots.runPiiOperation(botId, requestId, operation, signedOpts)
    },
    active: online && connected,
    canStart: (current) => current?.status !== "pending",
    onStart: (requestId, operation) => {
      const previous = client.getQueryData<BotPiiState>(key)
      client.setQueryData<BotPiiState>(key, { requestId, status: "pending", operation: operation.action, snapshot: previous?.snapshot })
    },
    classify: (current, requestId) =>
      current?.requestId !== requestId ? "failed" : current.status === "pending" ? "pending" : current.status === "complete" ? "success" : "failed",
    onFail: (requestId, operation, reason, error) => {
      const current = client.getQueryData<BotPiiState>(key)
      if (current?.requestId !== requestId || current.status !== "pending") return
      if (isOwnerSignCancelled(error)) {
        client.setQueryData<BotPiiState>(key, { requestId: "", status: "complete", snapshot: current.snapshot })
        return
      }
      const code = error instanceof Error && error.message ? error.message : undefined
      client.setQueryData<BotPiiState>(key, {
        ...current,
        status: "error",
        error: piiFailureMessage(operation.action, reason, code),
        errorCode: code,
        uncertain: operation.action === "setEnabled" || operation.action === "remove",
      })
    },
    onAbort: (requestId) => {
      if (client.getQueryData<BotPiiState>(key)?.requestId === requestId) client.removeQueries({ queryKey: key, exact: true })
    },
  })

  useEffect(() => {
    if (online && connected) void run({ action: "list" })
  }, [run, online, connected, botId, machineId])

  const clearPreview = useCallback(() => {
    const current = client.getQueryData<BotPiiState>(key)
    if (current?.operation === "preview") client.setQueryData<BotPiiState>(key, { requestId: "", status: "complete", snapshot: current.snapshot })
  }, [client, key])

  return {
    snapshot: data?.snapshot,
    pending: data?.status === "pending",
    error: data?.operation === "preview" ? undefined : data?.error,
    previewError: data?.operation === "preview" ? data.error : undefined,
    output: online && connected && data?.operation === "preview" ? data.output : undefined,
    triggeredFilters: online && connected && data?.operation === "preview" ? data.triggeredFilters : undefined,
    previewPending: data?.operation === "preview" && data.status === "pending",
    clearPreview,
    preview: (text: string) => data?.snapshot && !data.uncertain && text.trim() && utf8ByteLength(text) <= PII_TEXT_MAX_BYTES
      ? run({ action: "preview", text, expectedRevision: data.snapshot.revision }) : Promise.resolve(false),
    unavailable: !online ? "This machine is offline. Reconnect to manage filters."
      : !connected ? "Connection lost. Reconnect to manage filters."
      : data?.uncertain ? "Reload filters to check the current state." : undefined,
    machineOffline: !online || data?.errorCode === "MACHINE_OFFLINE",
    reload: () => run({ action: "list" }),
    setEnabled: (pluginId: string, enabled: boolean) => data?.snapshot && !data.uncertain
      ? run({ action: "setEnabled", pluginId, enabled, expectedRevision: data.snapshot.revision }) : Promise.resolve(false),
    remove: (pluginId: string) => data?.snapshot && !data.uncertain
      ? run({ action: "remove", pluginId, expectedRevision: data.snapshot.revision }) : Promise.resolve(false),
  }
}
