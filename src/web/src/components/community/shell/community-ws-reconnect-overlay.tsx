"use client"

import { useCallback, useSyncExternalStore, type ReactNode } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { common_action_retry } from "#paraglide/messages/common_action_retry"
import { community_shell_reconnect_cached_hint } from "#paraglide/messages/community_shell_reconnect_cached_hint"
import {
  community_shell_reconnect_connection_lost,
} from "#paraglide/messages/community_shell_reconnect_connection_lost"
import { community_shell_reconnect_refresh_failed } from "#paraglide/messages/community_shell_reconnect_refresh_failed"
import { WifiOff } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { tid } from "@/lib/community/testids"
import { useCommunityWsStore } from "@/stores/community/ws"
import { hasFailedMessageRepairs, retryFailedMessageRepairs, subscribeFailedMessageRepairs } from "@/lib/community/messages/message-reconcile"

export function CommunityWsReconnectBoundary({ children }: { children: ReactNode }) {
  const connectionStatus = useCommunityWsStore((state) => state.connectionStatus)
  const reconnectNow = useCommunityWsStore((state) => state.reconnectNow)
  const queryClient = useQueryClient()
  const subscribe = useCallback((notify: () => void) => subscribeFailedMessageRepairs(queryClient, notify), [queryClient])
  const snapshot = useCallback(() => hasFailedMessageRepairs(queryClient), [queryClient])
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
          className="alook-float-up-enter fixed top-[calc(var(--app-shell-top)+0.75rem)] inset-x-0 mx-auto z-50 flex w-[min(22rem,calc(var(--app-safe-width)-2rem))] items-center gap-3 rounded-lg border bg-popover p-3 text-popover-foreground shadow-(--e2)"
        >
          <div className="min-w-0 flex-1">
            <p className="font-heading text-sm font-medium">
              {community_shell_reconnect_refresh_failed()}
            </p>
            <p className="text-xs text-muted-foreground">
              {community_shell_reconnect_cached_hint()}
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="lg"
            data-testid={tid.messageRepairRetry}
            onClick={() => { void retryFailedMessageRepairs(queryClient).catch(() => undefined) }}
            className="shrink-0"
          >
            {common_action_retry()}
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
          className="alook-float-up-enter fixed top-[calc(var(--app-shell-top)+0.75rem)] inset-x-0 mx-auto z-50 flex w-[min(22rem,calc(var(--app-safe-width)-2rem))] items-center gap-3 rounded-lg border bg-popover p-3 text-popover-foreground shadow-(--e2)"
        >
          <div aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-md bg-warning/10 text-warning">
            <WifiOff className="size-4" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="font-heading text-sm font-medium">
              {community_shell_reconnect_connection_lost()}
            </p>
            <p className="text-xs text-muted-foreground">
              {community_shell_reconnect_cached_hint()}
            </p>
          </div>
          <Button
            type="button"
            variant="secondary"
            size="lg"
            data-testid={tid.wsRetry}
            onClick={reconnectNow}
            className="shrink-0"
          >
            {common_action_retry()}
          </Button>
        </div>
      )}
    </>
  )
}
