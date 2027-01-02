"use client"

import { ConversationResolutionErrorFrame } from "../conversation-resolution-error-frame"
import { DmHeaderSkeleton } from "./dm-header-skeleton"
import { ComposerSkeleton } from "@/components/community/messages/composer/composer"

export function DmRouteErrorFrame({
  onRetry,
  retrying,
  reserveBackSlot = false,
  error,
  source = "dm_route",
}: {
  onRetry: () => void
  retrying: boolean
  reserveBackSlot?: boolean
  error?: unknown
  source?: string
}) {
  return (
    <>
      <DmHeaderSkeleton titleState="unavailable" onBack={reserveBackSlot ? () => {} : undefined} />
      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ConversationResolutionErrorFrame as="div" source={source} error={error} onRetry={onRetry} retrying={retrying} />
        <ComposerSkeleton />
      </main>
    </>
  )
}
