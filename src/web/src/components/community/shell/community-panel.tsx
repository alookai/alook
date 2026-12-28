"use client"

import { useMemo, useState } from "react"
import { MessagesSquare, Pin, Users } from "@/components/icons/lucide"
import type { CommunityRole as Role } from "@alook/shared"

import { PinnedMessagesBody, type PinnedFeedProps } from "@/components/community/channels/channel-pinned-bar"
import { MemberList } from "@/components/community/members/member-list"
import type { ReadOnlyPostersConfig } from "@/hooks/community/use-channel-posters"
import { CommunitySheet } from "@/components/community/shell/community-sheet"
import { Skeleton } from "@/components/ui/skeleton"
import { Button } from "@/components/ui/button"
import type { MemberManageContext } from "@/components/community/members/member-management-types"
import type { RightPanel } from "@/components/community/shell/panel-types"
import type { Thread } from "@/lib/community/models/message"
import type { Member } from "@/lib/community/models/people"
import type { CommunityProfile } from "@/lib/community/models/people"
import { useCanonicalIdentitiesByUserId } from "@/lib/community-db/projections"
import { ThreadsPanelList } from "./threads-panel-list"

export type CommunityPanelProps = PinnedFeedProps & {
  open: boolean
  onOpenChange: (open: boolean) => void
  kind: RightPanel
  members: Member[]
  memberScopeId?: string
  membersLoading?: boolean
  membersKnown?: boolean
  memberActionsEnabled?: boolean
  membersFailed?: boolean
  membersRefreshing?: boolean
  onRetryMembers?: () => void
  membersLoadingMore?: boolean
  membersHasMore?: boolean
  onLoadMoreMembers?: () => void
  onSearchMembers?: (query: string) => void
  onAddMember?: () => void
  manageContext?: MemberManageContext
  readOnlyPosters?: ReadOnlyPostersConfig
  threads: Thread[]
  threadsLoading?: boolean
  threadsKnown?: boolean
  threadsError?: boolean
  onRetryThreads?: () => unknown
  onOpenThread: (id: string) => void
  onSetRole?: (memberId: string, role: Role) => void
  onKickMember?: (memberId: string) => Promise<unknown> | void
  myRole?: Role
  currentUserId?: string
  hiddenBotIds?: ReadonlySet<string>
}

const EMPTY_PROFILES: ReadonlyMap<string, CommunityProfile> = new Map()

export function CommunityPanel(props: CommunityPanelProps) {
  const { kind } = props
  const [retained, setRetained] = useState(kind)
  if (kind && retained !== kind) setRetained(kind)
  const displayed = kind ?? retained
  if (!displayed) return null
  return <CommunityPanelSheet {...props} displayed={displayed} onClearRetained={() => setRetained(null)} />
}

function CommunityPanelSheet({
  displayed,
  onClearRetained,
  ...props
}: CommunityPanelProps & {
  displayed: Exclude<RightPanel, null>
  onClearRetained: () => void
}) {
  const { open, onOpenChange, pinned, threads } = props
  const authorIds = useMemo(() => {
    if (displayed === "members") return []
    const ids = new Set<string>()
    if (displayed === "pinned") {
      for (const message of pinned) if (message.authorId) ids.add(message.authorId)
    } else {
      for (const thread of threads) if (thread.parent.authorId) ids.add(thread.parent.authorId)
    }
    return [...ids]
  }, [displayed, pinned, threads])
  const profilesByUserId = useCanonicalIdentitiesByUserId(authorIds, displayed !== "members" && authorIds.length > 0)
  const { icon: Icon, label } = panelHeading(displayed)

  return (
    <CommunitySheet
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(nowOpen) => { if (!nowOpen) onClearRetained() }}
      title={(
        <span className="flex min-w-0 items-center gap-2">
          <Icon className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate">{label}</span>
        </span>
      )}
      desktopWidth={displayed === "members" ? 380 : undefined}
      bodyClassName={displayed === "members" ? "h-full p-0 sm:p-0" : "flex flex-col"}
      bodyViewportClassName={displayed === "members" ? "overflow-hidden" : undefined}
      bodyScrollable={displayed !== "members"}
    >
      {renderCommunityPanelBody({ ...props, kind: displayed }, displayed === "members" ? EMPTY_PROFILES : profilesByUserId)}
    </CommunitySheet>
  )
}

function renderCommunityPanelBody(
  props: CommunityPanelProps,
  profilesByUserId: ReadonlyMap<string, CommunityProfile>,
) {
  if (props.kind === "pinned") {
    return <PinnedMessagesBody {...props} profilesByUserId={profilesByUserId} />
  }
  const {
    kind,
    members,
    memberScopeId,
    membersLoading,
    membersKnown,
    memberActionsEnabled,
    membersFailed,
    membersRefreshing,
    onRetryMembers,
    membersLoadingMore,
    membersHasMore,
    onLoadMoreMembers,
    onSearchMembers,
    onAddMember,
    manageContext,
    readOnlyPosters,
    threads,
    threadsLoading,
    threadsKnown = true,
    threadsError,
    onRetryThreads,
    onOpenThread,
    onOpenProfile,
    onSetRole,
    onKickMember,
    myRole,
    currentUserId,
    hiddenBotIds,
  } = props
  if (kind === "members") {
    return (
      <MemberList
        scopeId={memberScopeId}
        members={members}
        loading={membersLoading}
        known={membersKnown}
        actionsEnabled={memberActionsEnabled}
        failed={membersFailed}
        retrying={membersRefreshing}
        onRetry={onRetryMembers}
        hasMore={membersHasMore}
        loadingMore={membersLoadingMore}
        onLoadMore={onLoadMoreMembers}
        onSearch={onSearchMembers}
        onAddMember={onAddMember}
        manageContext={manageContext}
        readOnlyPosters={readOnlyPosters}
        myRole={myRole}
        currentUserId={currentUserId}
        hiddenBotIds={hiddenBotIds}
        onOpenProfile={onOpenProfile}
        onSetRole={onSetRole}
        onKick={onKickMember}
      />
    )
  }

  const failure = threadsError ? (
    <div role="alert" className="mb-3 flex items-center gap-2 text-sm text-muted-foreground">
      <span>Could not {threadsKnown ? "refresh" : "load"} threads.</span>
      <Button
        type="button" variant="ghost" size="sm" aria-label="Retry threads"
        disabled={!onRetryThreads} onClick={() => { void onRetryThreads?.() }}
      >
        Retry
      </Button>
    </div>
  ) : null

  if (threadsLoading && threads.length === 0) return <ThreadListSkeleton />
  return (
    <>
      {failure}
      <ThreadsPanelList
        threads={threads}
        threadsKnown={threadsKnown}
        profilesByUserId={profilesByUserId}
        onOpenThread={onOpenThread}
      />
    </>
  )
}

function panelHeading(kind: Exclude<RightPanel, null>) {
  switch (kind) {
    case "members":
      return { icon: Users, label: "Members" }
    case "pinned":
      return { icon: Pin, label: "Pinned Messages" }
    case "threads":
      return { icon: MessagesSquare, label: "Threads" }
  }
}

function ThreadListSkeleton() {
  return (
    <div className="space-y-1">
      {Array.from({ length: 3 }).map((_, index) => (
        <div key={index} className="flex items-start gap-3 rounded-md px-2 py-2">
          <Skeleton className="mt-0.5 size-4 shrink-0 rounded" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <Skeleton className="h-3.5 w-3/5 rounded" />
            <Skeleton className="h-3 w-11/12 rounded" />
            <Skeleton className="h-3 w-2/5 rounded" />
          </div>
        </div>
      ))}
    </div>
  )
}
