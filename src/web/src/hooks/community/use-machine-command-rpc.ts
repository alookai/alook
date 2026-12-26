"use client"

import { useCallback, useEffect, useRef } from "react"
import { hashKey, useQueryClient, type QueryKey } from "@tanstack/react-query"
import type { ApiRequestOptions } from "@/lib/api/client"
import { isAbortError } from "@/lib/errors"
import { useCommunityMutationOrigin } from "./community-origin"
import { useCommunityViewSource } from "./use-community-view-source"

type Settlement = "pending" | "success" | "failed"

interface MachineCommandRpcConfig<TState, TOperation> {
  scopeKey: string
  queryKey: QueryKey
  dispatch: (requestId: string, operation: TOperation, options: ApiRequestOptions) => Promise<unknown>
  active: boolean
  timeoutMs?: number
  canStart?: (current: TState | undefined, operation: TOperation) => boolean
  onStart: (requestId: string, operation: TOperation) => void
  classify: (current: TState | undefined, requestId: string) => Settlement
  onSettled?: (outcome: "success" | "failed", current: TState | undefined, requestId: string) => void
  onFail: (requestId: string, operation: TOperation, reason: "timeout" | "request", error?: unknown) => void
  onAbort: (requestId: string) => void
}

export function useMachineCommandRpc<TState, TOperation>(
  config: MachineCommandRpcConfig<TState, TOperation>,
) {
  const client = useQueryClient()
  const origin = useCommunityMutationOrigin()
  const source = useCommunityViewSource(config.scopeKey, config.active)
  const configRef = useRef(config)
  useEffect(() => {
    configRef.current = config
  }, [config])

  return useCallback(
    async (operation: TOperation): Promise<boolean> => {
      const cfg = configRef.current
      if (!cfg.active) return false
      if (cfg.canStart && !cfg.canStart(client.getQueryData<TState>(cfg.queryKey), operation)) return false
      let assert: ReturnType<typeof source.capture>
      let token: ReturnType<typeof origin.begin>["token"]
      try {
        assert = source.capture()
        token = origin.begin().token
        assert()
      } catch {
        return false
      }
      const requestId = crypto.randomUUID()
      const targetHash = hashKey(cfg.queryKey)
      cfg.onStart(requestId, operation)

      return new Promise<boolean>((resolve) => {
        let done = false
        const finish = (ok: boolean) => {
          if (done) return
          done = true
          clearTimeout(timer)
          unsubscribe()
          assert.signal.removeEventListener("abort", handleAbort)
          resolve(ok)
        }
        const handleFail = (reason: "timeout" | "request", error?: unknown) => {
          if (done) return
          try { assert() } catch {
            finish(false)
            return
          }
          finish(false)
          configRef.current.onFail(requestId, operation, reason, error)
        }
        const handleAbort = () => {
          if (done) return
          finish(false)
          configRef.current.onAbort(requestId)
        }
        const unsubscribe = client.getQueryCache().subscribe((event) => {
          if (event.query.queryHash !== targetHash) return
          const current = client.getQueryData<TState>(cfg.queryKey)
          const verdict = configRef.current.classify(current, requestId)
          if (verdict === "pending") return
          configRef.current.onSettled?.(verdict, current, requestId)
          finish(verdict === "success")
        })
        const timer = setTimeout(() => handleFail("timeout"), cfg.timeoutMs ?? 45_000)
        assert.signal.addEventListener("abort", handleAbort, { once: true })
        void origin.runWith(
          token,
          (options) => cfg.dispatch(requestId, operation, options),
          { signal: assert.signal, assertActive: assert },
        ).catch((error: unknown) => {
          if (!isAbortError(error)) handleFail("request", error)
        })
      })
    },
    [client, origin, source],
  )
}
