"use client"

import { useLayoutEffect } from "react"
import type { QueryClient } from "@tanstack/react-query"

export function useCancelAttachmentPreviewOnClose(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  active: boolean,
): void {
  useLayoutEffect(() => {
    if (!active) return
    return () => {
      const query = queryClient.getQueryCache().find({ queryKey, exact: true })
      if (!query || query.state.fetchStatus !== "fetching") return
      if (query.getObserversCount() <= 1) {
        void queryClient.cancelQueries({ queryKey, exact: true }, { silent: true })
        return
      }
      queueMicrotask(() => {
        const latest = queryClient.getQueryCache().find({ queryKey, exact: true })
        if (latest && latest.state.fetchStatus === "fetching" && !latest.isActive()) {
          void queryClient.cancelQueries({ queryKey, exact: true }, { silent: true })
        }
      })
    }
  }, [active, queryClient, queryKey])
}
