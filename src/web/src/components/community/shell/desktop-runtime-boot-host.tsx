"use client"

import { CommunityAccountPendingFrame } from "./community-account-pending-frame"
import { DesktopRuntimeBootScreen } from "./desktop-runtime-boot-screen"
import {
  useDesktopRuntimeBoot,
  useSyncDesktopRuntimeBootBlocking,
} from "@/hooks/community/use-desktop-local-daemon"

export function DesktopRuntimeBootHost({
  accountId,
  onlineAccount,
  pathname,
  onBlockingChange,
}: {
  accountId: string
  onlineAccount: boolean
  pathname: string
  onBlockingChange: (blocking: boolean) => void
}) {
  const runtimeBoot = useDesktopRuntimeBoot({ accountId, onlineAccount })
  useSyncDesktopRuntimeBootBlocking(runtimeBoot.blocking, onBlockingChange)

  if (!runtimeBoot.blocking) return null

  return (
    <CommunityAccountPendingFrame pathname={pathname} startupSurface>
      <DesktopRuntimeBootScreen
        phase={runtimeBoot.phase}
        downloadedBytes={runtimeBoot.downloadedBytes}
        totalBytes={runtimeBoot.totalBytes}
        offline={runtimeBoot.offline}
        errorMessage={runtimeBoot.errorMessage}
        checkingRevealed={runtimeBoot.checkingRevealed}
        startingStage={runtimeBoot.startingStage}
        startingElapsedMs={runtimeBoot.startingElapsedMs}
        onRetry={runtimeBoot.onRetry}
      />
    </CommunityAccountPendingFrame>
  )
}
