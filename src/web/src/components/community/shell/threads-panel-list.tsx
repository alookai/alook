"use client"

import { common_label_pinned } from "#paraglide/messages/common_label_pinned"
import { community_shell_threads_count } from "#paraglide/messages/community_shell_threads_count"
import { community_shell_threads_empty } from "#paraglide/messages/community_shell_threads_empty"
import {
  community_shell_threads_message_count_time,
} from "#paraglide/messages/community_shell_threads_message_count_time"
import { EmptyState } from "../empty-state"
import { MessagesSquare, Pin } from "@/components/icons/lucide"
import { formatRelativeTime } from "@/lib/community/format-time"
import type { Thread } from "@/lib/community/models/message"
import type { CommunityProfile } from "@/lib/community/models/people"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { threadWarmProps } from "@/lib/community/navigation/navigation-metadata"
import { tid } from "@/lib/community/testids"

export function ThreadsPanelList({
  threads,
  threadsKnown = true,
  profilesByUserId,
  onOpenThread,
}: {
  threads: Thread[]
  threadsKnown?: boolean
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  onOpenThread: (threadId: string) => void
}) {
  const registry = useOptionalCommunityDbRegistry()
  return (
    <>
      {threadsKnown
        ? threads.length === 0
          ? <EmptyState icon={MessagesSquare} label={community_shell_threads_empty()} />
          : <div className="mb-2 text-xs text-muted-foreground">
              {community_shell_threads_count({ count: threads.length })}
            </div>
        : null}
      <div className="space-y-1">
        {threads.map((thread) => {
          const author = thread.parent.authorId
            ? readCommunityProfile(
                profilesByUserId.get(thread.parent.authorId),
                thread.parent.authorId,
              )
            : null
          return (
            <button
              key={thread.id}
              {...threadWarmProps(registry, thread.id)}
              onClick={() => onOpenThread(thread.id)}
              className="flex w-full items-start gap-3 rounded-md px-2 py-2 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            >
              <MessagesSquare className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="min-w-0 truncate text-sm font-medium">{thread.name}</span>
                  {thread.pinnedAt && (
                    <Pin
                      data-testid={tid.threadsPanelPinnedBadge(thread.id)}
                      aria-label={common_label_pinned()}
                      className="size-3 shrink-0 text-primary"
                    />
                  )}
                </div>
                <div className="truncate text-xs text-muted-foreground">
                  <span className="font-medium text-foreground/80">
                    {author?.name ?? thread.parent.authorName}
                  </span>{" "}
                  {thread.parent.text}
                </div>
                <div className="mt-1 text-xs text-muted-foreground" suppressHydrationWarning>
                  {community_shell_threads_message_count_time({
                    count: thread.messageCount,
                    time: formatRelativeTime(thread.lastMessageAt),
                  })}
                </div>
              </div>
            </button>
          )
        })}
      </div>
    </>
  )
}
