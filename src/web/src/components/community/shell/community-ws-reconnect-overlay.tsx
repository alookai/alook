"use client"

import { useCallback, useSyncExternalStore, type ReactNode } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { WifiOff } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { tid } from "@/lib/community/testids"
import { useCommunityWsStore } from "@/stores/community/ws"
import { isFailedMessageRepair, retryFailedMessageRepairs } from "@/lib/community/message-reconcile"

export function CommunityWsReconnectBoundary({ children }: { children: ReactNode }) {
  const connectionStatus = useCommunityWsStore((state) => state.connectionStatus)
  const reconnectNow = useCommunityWsStore((state) => state.reconnectNow)
  const queryClient = useQueryClient()
  const subscribe = useCallback((notify: () => void) => queryClient.getQueryCache().subscribe(notify), [queryClient])
  const snapshot = useCallback(() => queryClient.getQueryCache().getAll().some((query) => isFailedMessageRepair(queryClient, query)), [queryClient])
  const repairFailed = useSyncExternalStore(subscribe, snapshot, () => false)
  const failed = connectionStatus === "failed"

  return (
    <>
      <div className="contents">{children}</div>
      {!failed && repairFailed && (
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid={tid.messageRepairStatus}
          className="alook-float-up-enter fixed bottom-[calc(var(--app-safe-area-bottom)+1rem)] right-[calc(var(--app-safe-area-right)+1rem)] z-50 flex max-w-[min(20rem,calc(var(--app-safe-width)-2rem))] items-center gap-3 rounded-lg border bg-popover p-3 text-popover-foreground shadow-(--e2)"
        >
          <div className="min-w-0 flex-1">
            <p className="font-heading text-sm font-medium">Messages could not refresh</p>
            <p className="text-xs text-muted-foreground">You can still read messages already loaded here.</p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="lg"
            data-testid={tid.messageRepairRetry}
            onClick={() => { void retryFailedMessageRepairs(queryClient).catch(() => undefined) }}
            className="shrink-0"
          >
            Retry
          </Button>
        </div>
      )}
      {failed && (
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid={tid.wsReconnectOverlay}
          data-ws-status={connectionStatus}
          className="alook-float-up-enter fixed bottom-[calc(var(--app-safe-area-bottom)+1rem)] right-[calc(var(--app-safe-area-right)+1rem)] z-50 flex max-w-[min(20rem,calc(var(--app-safe-width)-2rem))] items-center gap-3 rounded-lg border bg-popover p-3 text-popover-foreground shadow-(--e2)"
        >
          <div aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-md bg-warning/10 text-warning">
            <WifiOff className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-heading text-sm font-medium">Connection lost</p>
            <p className="text-xs text-muted-foreground">You can still read messages already loaded here.</p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="lg"
            data-testid={tid.wsRetry}
            onClick={reconnectNow}
            className="shrink-0"
          >
            Retry
          </Button>
        </div>
      )}
    </>
  )
}
