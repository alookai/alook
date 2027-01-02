"use client"

import { useCallback, useRef, useState } from "react"
import * as m from "#paraglide/messages"
import { FORUM_ARCHIVE_TAG } from "@alook/shared/constants/community"
import { Archive, ChevronRight } from "@/components/icons/lucide"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { useUpdatePostTags } from "@/hooks/community/mutations/forum"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { toastApiError } from "@/lib/api/client"
import { CHANNEL_ERROR_MAP } from "@/lib/community/channels/channel-error-map"
import { tid } from "@/lib/community/testids"
import { getErrorMessage, isAbortError } from "@/lib/errors"
import { cn } from "@/lib/utils"

export function ArchivedPostNotice({
  canRestore = false,
  onRestore,
}: {
  canRestore?: boolean
  onRestore?: () => Promise<void> | void
}) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const restoringRef = useRef(false)
  const canClickRestore = Boolean(canRestore && onRestore)

  const handleConfirm = async () => {
    if (!onRestore || restoringRef.current) return
    restoringRef.current = true
    setRestoring(true)
    setError(null)
    try {
      await onRestore()
      trackAnalyticsEvent({
        kind: "feature",
        name: "feature.use",
        surface: "thread",
        target: "forum_post_restore",
      })
      setConfirmOpen(false)
    } catch (err) {
      if (!isAbortError(err)) {
        const fallback = m.community_channels_archived_post_restore_error()
        toastApiError(err, fallback, { map: CHANNEL_ERROR_MAP })
        setError(getErrorMessage(err, fallback, CHANNEL_ERROR_MAP))
      }
    } finally {
      restoringRef.current = false
      setRestoring(false)
    }
  }

  return (
    <div data-testid={tid.archivedPostNotice} className="flex h-full shrink-0 items-center justify-end">
      {canClickRestore ? (
        <>
          <button
            type="button"
            data-testid={tid.archivedPostRestorePill}
            onClick={() => {
              setError(null)
              setConfirmOpen(true)
            }}
            aria-label={m.community_channels_archived_post_restore_aria()}
            className={cn(
              "inline-flex h-full cursor-pointer items-center gap-1 rounded-full border border-border/80",
              "bg-popover px-2.5 text-xs font-medium leading-none text-foreground/90 shadow-(--e2)",
              "transition-colors hover:border-border hover:bg-muted hover:text-foreground",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            )}
          >
            <Archive className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{m.community_channels_archived_post_pill()}</span>
            <ChevronRight className="size-3 shrink-0 opacity-60" aria-hidden="true" />
          </button>
          <ConfirmDialog
            open={confirmOpen}
            onOpenChange={(nextOpen) => {
              if (!restoringRef.current) setConfirmOpen(nextOpen)
            }}
            title={m.community_channels_archived_post_restore_title()}
            description={m.community_channels_archived_post_restore_description()}
            cancelLabel={m.common_action_cancel()}
            confirmLabel={m.community_channels_archived_post_restore_confirm()}
            confirmVariant="default"
            confirmTestId={tid.archivedPostRestoreConfirm}
            loading={restoring}
            error={error}
            onConfirm={() => {
              void handleConfirm()
            }}
          />
        </>
      ) : (
        <span
          className={cn(
            "inline-flex h-full items-center gap-1 rounded-full bg-background px-2.5",
            "text-xs leading-none text-muted-foreground",
          )}
        >
          <Archive className="size-3 shrink-0" aria-hidden="true" />
          <span>{m.community_channels_archived_post_pill()}</span>
        </span>
      )}
    </div>
  )
}

export function ArchivedForumPostNotice({
  serverId,
  forumChannelId,
  threadId,
  openerMessageId,
  previousTags,
  canRestore,
}: {
  serverId: string | null
  forumChannelId: string | null
  threadId: string
  openerMessageId: string | null
  previousTags?: string[]
  canRestore: boolean
}) {
  const updatePostTags = useUpdatePostTags()
  const restoreView = useCommunityViewSource(JSON.stringify(["thread-restore", serverId, threadId]))
  const canExecuteRestore = Boolean(canRestore && serverId && forumChannelId && openerMessageId)
  const handleRestore = useCallback(async () => {
    if (!serverId || !forumChannelId || !openerMessageId) return
    const assertActive = restoreView.capture()
    await updatePostTags.mutateAsync({
      assertActive,
      serverId,
      forumChannelId,
      threadId,
      openerMessageId,
      previousTags: previousTags ?? [FORUM_ARCHIVE_TAG],
      removeTag: FORUM_ARCHIVE_TAG,
    })
  }, [forumChannelId, openerMessageId, previousTags, restoreView, serverId, threadId, updatePostTags])

  return (
    <ArchivedPostNotice
      canRestore={canExecuteRestore}
      onRestore={canExecuteRestore ? handleRestore : undefined}
    />
  )
}
