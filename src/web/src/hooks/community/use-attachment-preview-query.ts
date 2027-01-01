"use client"

import { useLayoutEffect, useRef } from "react"
import type { QueryClient } from "@tanstack/react-query"

export function useCancelAttachmentPreviewOnClose(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
  active: boolean,
): void {
  const activeKeyRef = useRef<readonly unknown[] | null>(null)
  useLayoutEffect(() => {
    if (active) {
      activeKeyRef.current = queryKey
      return
    }
    const prevKey = activeKeyRef.current
    activeKeyRef.current = null
    if (!prevKey) return
    const query = queryClient.getQueryCache().find({ queryKey: prevKey, exact: true })
    if (query?.state.fetchStatus === "fetching") {
      void queryClient.cancelQueries({ queryKey: prevKey, exact: true }, { silent: true })
    }
  }, [active, queryClient, queryKey])
}
