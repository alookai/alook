"use client"

import { useCallback, useState } from "react"
import * as m from "#paraglide/messages"
import { FORUM_ARCHIVE_TAG } from "@alook/shared"
import { Archive, ChevronRight } from "@/components/icons/lucide"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { useUpdatePostTags } from "@/hooks/community/mutations/forum"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { tid } from "@/lib/community/testids"
import { isAbortError } from "@/lib/errors"
import { cn } from "@/lib/utils"

export function ArchivedPostNotice({
  canRestore = false,
  onRestore,
  inline = false,
}: {
  canRestore?: boolean
  onRestore?: () => Promise<void> | void
  inline?: boolean
}) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const canClickRestore = Boolean(canRestore && onRestore)

  const handleConfirm = async () => {
    if (!onRestore || restoring) return
    setRestoring(true)
    setError(null)
    trackAnalyticsEvent({
      kind: "feature",
      name: "feature.use",
      surface: "thread",
      target: "forum_post_restore",
    })
    try {
      await onRestore()
      setConfirmOpen(false)
    } catch (err) {
      if (!isAbortError(err)) {
        setError(m.community_channels_archived_post_restore_error())
      }
    } finally {
      setRestoring(false)
    }
  }

  return (
    <div
      data-testid={tid.archivedPostNotice}
      className={cn(
        "flex items-center justify-end",
        inline
          ? "h-full shrink-0"
          : "pl-(--community-composer-inline-start) pr-(--community-composer-inline-end) pt-1 pb-1.5",
      )}
    >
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
              "inline-flex cursor-pointer items-center gap-1 rounded-full border border-border/80 px-2.5",
              "text-xs font-medium leading-none text-foreground/90 transition-colors",
              "hover:border-border hover:bg-muted hover:text-foreground",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              inline
                ? "h-full bg-popover shadow-(--e2) dark:bg-popover dark:hover:bg-accent"
                : "bg-muted/45 py-1",
            )}
          >
            <Archive className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span>{m.community_channels_archived_post_pill()}</span>
            <ChevronRight className="size-3 shrink-0 opacity-60" aria-hidden="true" />
          </button>
          <ConfirmDialog
            open={confirmOpen}
            onOpenChange={(nextOpen) => {
              if (!restoring) setConfirmOpen(nextOpen)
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
            "inline-flex items-center gap-1 text-xs leading-none text-muted-foreground",
            inline ? "h-full rounded-full bg-background px-2.5" : "px-1 py-1",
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
  inline = true,
}: {
  serverId: string | null
  forumChannelId: string | null
  threadId: string
  openerMessageId: string | null
  previousTags?: string[]
  canRestore: boolean
  inline?: boolean
}) {
  const updatePostTags = useUpdatePostTags()
  const restoreView = useCommunityViewSource(JSON.stringify(["thread-restore", serverId, threadId]))
  const canExecuteRestore = Boolean(canRestore && serverId && forumChannelId && openerMessageId)
  const handleRestore = useCallback(async () => {
    if (!serverId || !forumChannelId || !openerMessageId) return
    const assertActive = restoreView.capture()
    const currentTags = previousTags ?? [FORUM_ARCHIVE_TAG]
    const nextTags = currentTags.filter((tag) => tag !== FORUM_ARCHIVE_TAG)
    await updatePostTags.mutateAsync({
      assertActive,
      serverId,
      forumChannelId,
      threadId,
      openerMessageId,
      previousTags: currentTags,
      tags: nextTags,
    })
  }, [forumChannelId, openerMessageId, previousTags, restoreView, serverId, threadId, updatePostTags])

  return (
    <ArchivedPostNotice
      inline={inline}
      canRestore={canExecuteRestore}
      onRestore={canExecuteRestore ? handleRestore : undefined}
    />
  )
}
