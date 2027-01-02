"use client"

import { community_channels_dm_retry_recipient } from "#paraglide/messages/community_channels_dm_retry_recipient"
import { RotateCcw } from "@/components/icons/lucide"
import { IconButton } from "@/components/ui/icon-button"
import { Skeleton } from "@/components/ui/skeleton"
import {
  MessageHeader,
  MessageHeaderMobileBack,
  MessageHeaderTitlePlaceholder,
  type MessageHeaderTitleState,
} from "../message-header"

export function RetryRecipient({ onRetry, retrying }: { onRetry: () => void; retrying?: boolean }) {
  return (
    <IconButton
      variant="ghost"
      size="icon-sm"
      className="size-11 sm:size-7"
      tooltip={community_channels_dm_retry_recipient()}
      disabled={retrying}
      onClick={onRetry}
    >
      <RotateCcw className="size-4" />
    </IconButton>
  )
}

export function DmHeaderSkeleton({
  onBack,
  onRetryIdentity,
  retryingIdentity,
  titleState = "pending",
}: {
  onBack?: () => void
  onRetryIdentity?: () => void
  retryingIdentity?: boolean
  titleState?: Exclude<MessageHeaderTitleState, "ready">
}) {
  return (
    <MessageHeader
      leading={onBack && onRetryIdentity ? <MessageHeaderMobileBack onNavigate={onBack} /> : onBack ? (
        <div
          data-slot="loading-mobile-leading"
          aria-hidden
          className="-ml-3 grid size-11 shrink-0 place-items-center sm:hidden"
        >
          <Skeleton className="size-6 rounded-md" />
        </div>
      ) : undefined}
      identityClassName="gap-2"
      identity={(
        <>
          <Skeleton className="size-6 rounded-full" />
          <MessageHeaderTitlePlaceholder state={titleState} />
        </>
      )}
      actions={onRetryIdentity
        ? <RetryRecipient onRetry={onRetryIdentity} retrying={retryingIdentity} />
        : <Skeleton className="size-7 rounded-md" />}
    />
  )
}
