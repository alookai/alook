"use client"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { memo, useCallback, useMemo, useRef } from "react"
import { PinOff } from "lucide-react"
import { ArchiveRestore, Archive, ListFilter, PencilOff, Pin, Plus, Search, Tag, Trash2, X } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { CreateForumThread, type NewForumThread } from "./create-forum-thread"
import type { ComposerProps } from "../../messages/composer/composer"
import { PostTagDialog } from "./post-tag-dialog"
import { ForumPostItem } from "./forum-post-item"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { tid } from "@/lib/community/testids"
import type { ForumThread } from "@/lib/community/models/message"
import type { CommunityProfile, Member } from "@/lib/community/models/people"
import { tagColorClassName, tagColorStyle } from "@/lib/community/channels/tag-color"
import { cn } from "@/lib/utils"
import { FORUM_ARCHIVE_TAG, getClientPlatform } from "@alook/shared"
import { FORUM_LIST_SPACING_CLASS, ForumPostList, ForumPostListItem } from "./forum-post-list"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import type { ConversationListScope } from "@/lib/community/navigation/conversation-qualification"
import { useCanonicalIdentitiesByUserId } from "@/lib/community-db/projections"
import { useHorizontalOverflowRail } from "@/components/layout/horizontal-overflow-rail"

const FORUM_TOOLBAR_CONTAINER_CLASS = "@container/forum-toolbar min-w-0 shrink-0 overflow-hidden border-b border-border"
const FORUM_TOOLBAR_CLASS = "flex min-w-0 flex-col gap-2 px-4 py-2 @min-[560px]/forum-toolbar:flex-row @min-[560px]/forum-toolbar:items-center"
const FORUM_TAG_RAIL_WRAP_CLASS = "relative order-2 -mx-4 min-w-0 overflow-x-clip @min-[560px]/forum-toolbar:order-1 @min-[560px]/forum-toolbar:mx-0 @min-[560px]/forum-toolbar:flex-1"
const FORUM_CONTROLS_CLASS = "order-1 flex w-full min-w-0 items-center gap-1.5 @min-[560px]/forum-toolbar:order-2 @min-[560px]/forum-toolbar:w-auto @min-[560px]/forum-toolbar:shrink-0"
const FORUM_SEARCH_FIELD_CLASS = "relative min-w-0 flex-1 @min-[560px]/forum-toolbar:w-36 @min-[560px]/forum-toolbar:flex-none @min-[768px]/forum-toolbar:w-44"

const POST_ACTION_CLASS = "grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"
const POST_ROW_CLASS = "px-4 py-0"

export type ForumSortOrder = "recent" | "newest"

export function toggleForumArchivedStatus(tags: string[]): string[] {
  const ordinaryTags = tags.filter((tag) => tag !== FORUM_ARCHIVE_TAG)
  return tags.includes(FORUM_ARCHIVE_TAG)
    ? ordinaryTags
    : [...ordinaryTags, FORUM_ARCHIVE_TAG]
}

export function filterAndSortForumPosts(
  posts: readonly ForumThread[],
  query: string,
  sortOrder: ForumSortOrder,
): ForumThread[] {
  const q = query.trim().toLowerCase()
  const filtered = q
    ? posts.filter((post) =>
      post.name.toLowerCase().includes(q)
      || (post.preview ?? "").toLowerCase().includes(q)
      || post.tags.some((t) => t.toLowerCase().includes(q))
    )
    : posts
  if (sortOrder === "recent") return q ? [...filtered] : (posts as ForumThread[])
  return [...filtered].sort((a, b) => {
    const leftPinned = a.pinnedAt ?? null
    const rightPinned = b.pinnedAt ?? null
    if (leftPinned !== null && rightPinned !== null) {
      return (rightPinned > leftPinned ? 1 : rightPinned < leftPinned ? -1 : 0) || (b.id > a.id ? 1 : b.id < a.id ? -1 : 0)
    }
    if (leftPinned !== null) return -1
    if (rightPinned !== null) return 1
    return (Date.parse(b.openerCreatedAt ?? "") || 0) - (Date.parse(a.openerCreatedAt ?? "") || 0)
  })
}

const ForumViewPostRow = memo(function ForumViewPostRow({
  post,
  profilesByUserId,
  onOpenPost,
  canEdit,
  canDelete,
  savingTags,
  deleting,
  actionsVisible,
  editingTagsOpen,
  postActionsClassName,
  onEditTagsClick,
  onToggleArchive,
  onTogglePin,
  showInlinePinAction,
  onDeleteClick,
}: {
  post: ForumThread
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  onOpenPost: (id: string) => void
  canEdit: boolean
  canDelete: boolean
  savingTags: boolean
  deleting: boolean
  actionsVisible: boolean
  editingTagsOpen: boolean
  postActionsClassName: string
  onEditTagsClick: (postId: string, anchor: HTMLElement) => void
  onToggleArchive: (post: ForumThread) => void
  onTogglePin?: (post: ForumThread) => void
  showInlinePinAction: boolean
  onDeleteClick: (post: ForumThread) => void
}) {
  const archived = post.tags.includes(FORUM_ARCHIVE_TAG)
  const isPinned = Boolean(post.pinnedAt)
  const canInlinePin = showInlinePinAction && Boolean(onTogglePin) && !archived
  const actions = canInlinePin || canEdit || canDelete ? (
    <div
      className={cn(postActionsClassName, actionsVisible && "opacity-100")}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {canInlinePin && (
        <IconButton variant="ghost" size="icon"
          type="button"
          data-testid={tid.forumPostPinToggle(post.id)}
          aria-pressed={isPinned}
          onClick={(event) => {
            event.stopPropagation()
            if (event.detail > 0) event.currentTarget.blur()
            onTogglePin?.(post)
          }}
          className={cn(
            POST_ACTION_CLASS,
            isPinned
              ? "text-primary/80 hover:bg-accent hover:text-primary"
              : "hover:bg-accent hover:text-foreground",
          )}
          tooltip={isPinned ? "Unpin from top" : "Pin to top"}
        >
          {isPinned
            ? <PinOff aria-hidden="true" className="size-4" />
            : <Pin aria-hidden="true" className="size-4" />}
        </IconButton>
      )}
      {canEdit && (
        <IconButton variant="ghost" size="icon"
          type="button"
          data-testid={tid.forumThreadTagBtn(post.id)}
          onClick={(event) => {
            event.stopPropagation()
            onEditTagsClick(post.id, event.currentTarget)
          }}
          className={cn(POST_ACTION_CLASS, "hover:bg-accent hover:text-foreground")}
          tooltip="Edit tags"
          aria-expanded={editingTagsOpen}
        >
          <Tag className="size-4" />
        </IconButton>
      )}
      {canEdit && (
        <IconButton variant="ghost" size="icon"
          type="button"
          data-testid={tid.forumThreadArchiveBtn(post.id)}
          disabled={savingTags}
          onClick={(event) => {
            event.stopPropagation()
            onToggleArchive(post)
          }}
          className={cn(POST_ACTION_CLASS, "hover:bg-accent hover:text-foreground")}
          tooltip={archived ? "Unarchive post" : "Archive post"}
          aria-pressed={archived}
        >
          {archived
            ? <ArchiveRestore aria-hidden="true" className="size-4" />
            : <Archive aria-hidden="true" className="size-4" />}
        </IconButton>
      )}
      {canDelete && (
        <IconButton variant="ghost" size="icon"
          type="button"
          data-testid={tid.forumThreadDeleteBtn(post.id)}
          disabled={deleting}
          onClick={(event) => {
            event.stopPropagation()
            onDeleteClick(post)
          }}
          className={cn(POST_ACTION_CLASS, "hover:bg-accent hover:text-destructive")}
          tooltip="Delete post"
        >
          <Trash2 className="size-4" />
        </IconButton>
      )}
    </div>
  ) : undefined
  return (
    <ForumPostItem
      post={post}
      profilesByUserId={profilesByUserId}
      onOpen={onOpenPost}
      onTogglePin={onTogglePin}
      actions={actions}
    />
  )
})

export function ForumView({
  forumChannelId,
  members,
  mentionCandidates,
  posts, loading, tag, availableTags = [], onTagChange, onOpenPost, readOnly = false, onCreatePost, onEditPostTags, canEditPostTags, savingTagsFor,
  tagsKnown = true, tagsError = false, onRetryTags,
  hasMore, loadingMore, isFetching, isError, onLoadMore,
  onDeletePost, canDeletePost, deletingPost, onTogglePinPost,
  onScrollRoot, positionScope,
}: {
  forumChannelId: string
  positionScope?: ConversationListScope
  members: Member[]
  mentionCandidates?: ComposerProps["mentionCandidates"]
  posts: ForumThread[]
  loading?: boolean
  tag: string
  availableTags?: string[]
  tagsKnown?: boolean
  tagsError?: boolean
  onRetryTags?: () => void
  onTagChange: (tag: string) => void
  hasMore?: boolean
  loadingMore?: boolean
  isFetching?: boolean
  isError?: boolean
  onLoadMore?: () => void
  onOpenPost: (id: string) => void
  readOnly?: boolean
  // Async — page owns the mutation + `enterThread` navigation and either
  // resolves or rejects. `CreateForumThread` catches rejection to toast and
  // preserve composer state for retry.
  onCreatePost?: (post: NewForumThread) => Promise<void>

  onEditPostTags?: (threadId: string, tags: string[]) => Promise<void> | void
  // Whether the current user may edit a given post's tags (creator or manager).
  canEditPostTags?: (post: ForumThread) => boolean | undefined

  savingTagsFor?: string | null

  onDeletePost?: (post: ForumThread) => void
  // Whether the current user may delete a given post (creator or manager).
  canDeletePost?: (post: ForumThread) => boolean | undefined

  deletingPost?: string | null
  onTogglePinPost?: (post: ForumThread) => void
  onScrollRoot?: (node: HTMLDivElement | null) => void
}) {
  const hoverCapable = useHoverCapable()
  const desktopActions = useHydratedClient() && getClientPlatform() === "desktop"
  const postActionsClassName = cn(
    "col-start-2 row-start-1 z-10 flex self-center items-center gap-0.5",
    desktopActions && "opacity-0 group-focus-within/card:opacity-100 group-hover/card:opacity-100 has-data-popup-open:opacity-100",
  )
  const profileIds = useMemo(() => {
    const ids = new Set<string>()
    for (const post of posts) {
      if (post.authorId) ids.add(post.authorId)
      for (const participant of post.participants ?? []) ids.add(participant.id)
    }
    return [...ids]
  }, [posts])
  const profilesByUserId = useCanonicalIdentitiesByUserId(profileIds, profileIds.length > 0)
  const [composing, setComposing] = useAtom(useCreateAtom(false))
  const [searchQuery, setSearchQuery] = useAtom(useCreateAtom(""))
  const [sortOrder, setSortOrder] = useAtom(useCreateAtom<ForumSortOrder>("recent"))
  const visiblePosts = useMemo(
    () => filterAndSortForumPosts(posts, searchQuery, sortOrder),
    [posts, searchQuery, sortOrder],
  )
  const [deletingForId, setDeletingForId] = useAtom(useCreateAtom<string | null>(null))
  const [editingTagsState, setEditingTagsState] = useAtom(useCreateAtom<{ postId: string; anchor: HTMLElement | null } | null>(null))
  const deletingFor = posts.find((post) => post.id === deletingForId) ?? null
  const editingTagsFor = editingTagsState ? (posts.find((post) => post.id === editingTagsState.postId) ?? null) : null
  const setDeletingFor = useCallback((post: ForumThread | null) => setDeletingForId(post?.id ?? null), [setDeletingForId])
  const handleEditTagsClick = useCallback((postId: string, anchor: HTMLElement) => {
    setEditingTagsState({ postId, anchor })
  }, [setEditingTagsState])
  const handleToggleArchive = useCallback((post: ForumThread) => {
    void Promise.resolve(
      onEditPostTags?.(post.id, toggleForumArchivedStatus(post.tags)),
    ).catch(() => undefined)
  }, [onEditPostTags])
  const newPostTriggerRef = useRef<HTMLButtonElement>(null)
  const filterTags = [...new Set(availableTags)]
  const hasArchivedPosts = filterTags.includes(FORUM_ARCHIVE_TAG)
  const displayFilterTags = [
    ...filterTags.filter((candidate) => candidate !== FORUM_ARCHIVE_TAG),
    ...(hasArchivedPosts ? [FORUM_ARCHIVE_TAG] : []),
  ]
  const filterTagKey = filterTags.join("\0")
  const {
    onKeyDown: onTagRailKeyDown,
    scrollerRef: tagScrollerRef,
    selectedRef: activeFilterRef,
  } = useHorizontalOverflowRail<HTMLDivElement, HTMLButtonElement>({
    contentKey: filterTagKey,
    selectedKey: tag,
  })

  const closeCompose = (options?: { restoreFocus?: boolean }) => {
    setComposing(false)
    if (options?.restoreFocus === false) return
    // Focus returns to the trigger so keyboard/screen-reader users don't lose
    // their place. `queueMicrotask` so the trigger has re-rendered before we
    // reach for its ref.
    queueMicrotask(() => newPostTriggerRef.current?.focus())
  }

  return (
    <>
      {/* Composer OR filter bar in the same slot — swapping (not stacking)
          keeps the post list below anchored. */}
      {composing ? (
        <CreateForumThread
          forumChannelId={forumChannelId}
          members={members}
          mentionCandidates={mentionCandidates}
          onCancel={() => closeCompose({ restoreFocus: true })}
          onCreatePost={async (post) => {
            if (!onCreatePost) return
            let closedBeforeOpen = false
            await onCreatePost({
              ...post,
              onCreated: () => {
                closedBeforeOpen = true
                post.onCreated?.()
                closeCompose({ restoreFocus: false })
              },
            })
            if (closedBeforeOpen) return
            try { post.assertActive?.() } catch { return }
            closeCompose({ restoreFocus: false })
          }}
        />
      ) : (
        <div
          data-testid={tid.forumFilterBar}
          className={FORUM_TOOLBAR_CONTAINER_CLASS}
        >
          <div className={FORUM_TOOLBAR_CLASS}>
            <div className={FORUM_TAG_RAIL_WRAP_CLASS}>
              <div
                ref={tagScrollerRef}
                data-testid={tid.forumTagScroller}
                role="region"
                aria-label="Forum tag filters"
                tabIndex={0}
                onKeyDown={onTagRailKeyDown}
                className="flex w-full min-w-0 flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain snap-x snap-proximity scroll-fade-x scroll-fade-4 scroll-px-4 px-4 thin-scrollbar scrollbar-none [&_button]:focus-visible:ring-inset"
              >
                {!tagsKnown ? tagsError ? (
                  <Button variant="ghost" size="sm" type="button" className="h-7 shrink-0 rounded-lg px-2.75 py-1 text-[13px] leading-5 text-muted-foreground hover:text-foreground" onClick={onRetryTags}>Retry tags</Button>
                ) : (
                  <div role="status" aria-label="Loading tag filters" className="flex h-7 shrink-0 items-center gap-2">
                    <Skeleton className="h-7 w-16 rounded-lg" /><Skeleton className="h-7 w-20 rounded-lg" /><Skeleton className="h-7 w-16 rounded-lg" />
                  </div>
                ) : (
                  <>
                    <Button variant="ghost" size="sm"
                      ref={tag === "All" ? activeFilterRef : undefined}
                      type="button"
                      aria-pressed={tag === "All"}
                      data-testid={tid.forumTagAll}
                      className={cn(
                        "shrink-0 rounded-lg px-2.75 py-1 text-[13px] leading-5 transition-colors",
                        tag === "All" ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                      )}
                      onClick={() => onTagChange("All")}
                    >
                      All
                    </Button>
                    {displayFilterTags.map((t) => (
                      <Button variant="ghost" size="sm"
                        key={t}
                        aria-pressed={tag === t}
                        ref={tag === t ? activeFilterRef : undefined}
                        type="button"
                        style={tagColorStyle(t)}
                        className={cn(
                          "shrink-0 rounded-lg px-2.75 py-1 text-[13px] leading-5 transition-opacity",
                          tagColorClassName,
                          tag === t ? "opacity-100 ring-1 ring-inset ring-current/20" : "opacity-95 hover:opacity-100",
                        )}
                        data-testid={tid.forumTagChip(t)}
                        onClick={() => onTagChange(t)}
                      >
                        {t === FORUM_ARCHIVE_TAG ? "Archived" : `#${t}`}
                      </Button>
                    ))}
                  </>
                )}
              </div>
            </div>
            <div className={FORUM_CONTROLS_CLASS}>
              <div className={FORUM_SEARCH_FIELD_CLASS}>
                <Search aria-hidden="true" className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="Filter posts"
                  aria-label="Filter forum posts"
                  className={cn("h-8 pl-7 text-xs sm:text-xs", searchQuery ? "pr-7" : "pr-2.5")}
                />
                {searchQuery && (
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    tooltip="Clear post filter"
                    onClick={() => setSearchQuery("")}
                    className="absolute right-1 top-1/2 size-5 -translate-y-1/2 rounded text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </IconButton>
                )}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={`Sort posts: ${sortOrder === "recent" ? "Recent activity" : "Newest first"}`}
                onClick={() => setSortOrder(sortOrder === "recent" ? "newest" : "recent")}
                className="inline-flex h-8 shrink-0 gap-1 px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <ListFilter aria-hidden="true" className="size-3.5" />
                <span>{sortOrder === "recent" ? "Recent" : "Newest"}</span>
              </Button>
              {readOnly ? (
                <span
                  data-testid={tid.channelReadOnlyBanner}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-muted px-2.5 text-xs font-medium text-muted-foreground"
                >
                  <PencilOff className="size-3.5 shrink-0" aria-hidden="true" />
                  Read-only
                </span>
              ) : (
                <Button data-testid={tid.forumNewPost} size="sm" ref={newPostTriggerRef} onClick={() => setComposing(true)}><Plus className="size-4" /> New Post</Button>
              )}
            </div>
          </div>
        </div>
      )}

      <ForumPostList
        key={forumChannelId}
        forumChannelId={forumChannelId}
        tag={tag}
        posts={visiblePosts} loading={loading} positionScope={positionScope}
        hasMore={hasMore} loadingMore={loadingMore} isFetching={isFetching} isError={isError}
        onLoadMore={onLoadMore} onScrollRoot={onScrollRoot} onOpenPost={onOpenPost} loadingContent={<ForumListSkeleton />}
        renderPost={(p) => {
          const canEdit = onEditPostTags && canEditPostTags ? canEditPostTags(p) === true : false
          const canDelete = onDeletePost && canDeletePost ? canDeletePost(p) === true : false
          return (
            <ForumViewPostRow
              key={p.id}
              post={p}
              profilesByUserId={profilesByUserId}
              onOpenPost={onOpenPost}
              canEdit={canEdit}
              canDelete={canDelete}
              savingTags={savingTagsFor === p.id}
              deleting={deletingPost === p.id}
              actionsVisible={deletingForId === p.id || editingTagsState?.postId === p.id}
              editingTagsOpen={editingTagsState?.postId === p.id}
              postActionsClassName={postActionsClassName}
              onEditTagsClick={handleEditTagsClick}
              onToggleArchive={handleToggleArchive}
              onTogglePin={onTogglePinPost}
              showInlinePinAction={desktopActions && hoverCapable}
              onDeleteClick={setDeletingFor}
            />
          )
        }}
      />

      {editingTagsFor && (
        <PostTagDialog
          key={editingTagsFor.id}
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) {
              const anchor = editingTagsState?.anchor
              setEditingTagsState(null)
              queueMicrotask(() => anchor?.focus())
            }
          }}
          anchor={editingTagsState?.anchor}
          postName={editingTagsFor.name}
          current={editingTagsFor.tags}
          allTags={availableTags}
          saving={savingTagsFor === editingTagsFor.id}
          onSave={(tags) => onEditPostTags?.(editingTagsFor.id, tags)}
        />
      )}

      {deletingFor && (
        <ConfirmDialog
          open
          onOpenChange={(v) => { if (!v) setDeletingFor(null) }}
          title="Delete post?"
          description={`This permanently deletes “${deletingFor.name}” and all of its replies. This can't be undone.`}
          confirmLabel="Delete post"
          onConfirm={() => { const post = deletingFor; setDeletingFor(null); onDeletePost?.(post) }}
        />
      )}
    </>
  )
}

export function ForumPostSkeleton({ postId }: { postId?: string }) {
  return (
    <div
      data-slot="community-forum-post-skeleton"
      data-testid={postId === undefined ? undefined : tid.forumThreadCard(postId)}
      role="status"
      aria-busy="true"
      aria-label="Loading post"
      className={cn("flex flex-col", POST_ROW_CLASS)}
    >
      <div className="flex min-h-8 items-center"><Skeleton className="h-4 w-2/3 rounded" /></div>
      <div className="mb-2 space-y-2">
        <Skeleton className="h-3 w-full rounded" />
        <Skeleton className="h-3 w-4/5 rounded" />
      </div>
      <div className="flex items-center gap-2">
        <Skeleton className="size-5 rounded-full" />
        <Skeleton className="h-3 w-28 rounded" />
        <Skeleton className="ml-auto h-3 w-10 rounded" />
      </div>
    </div>
  )
}

function ForumListSkeleton() {
  return (
    <div className="flex flex-col">
      {Array.from({ length: 3 }).map((_, i) => <ForumPostListItem key={i} first={i === 0}><ForumPostSkeleton /></ForumPostListItem>)}
    </div>
  )
}

// Full-body loading placeholder for the forum route — the filter bar + card
// list mirror <ForumView>'s outer frame so the header + filter bar don't shift
// when the real posts arrive. Used while the channel is still hydrating (i.e.
// before ForumView itself mounts).
export function ForumViewSkeleton() {
  return (
    <>
      <div
        data-testid={tid.forumFilterBar}
        className={FORUM_TOOLBAR_CONTAINER_CLASS}
      >
        <div className={FORUM_TOOLBAR_CLASS}>
          <div className={FORUM_TAG_RAIL_WRAP_CLASS}>
            <div
              aria-hidden
              className="pointer-events-none flex w-full min-w-0 flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain scroll-fade-x scroll-fade-4 scroll-px-4 px-4 thin-scrollbar scrollbar-none"
            >
              <Skeleton className="h-7 w-10 shrink-0 rounded-lg" />
              <Skeleton className="h-7 w-16 shrink-0 rounded-lg" />
              <Skeleton className="h-7 w-14 shrink-0 rounded-lg" />
              <Skeleton className="h-7 w-20 shrink-0 rounded-lg" />
            </div>
          </div>
          <div className={FORUM_CONTROLS_CLASS}>
            <Skeleton className={cn(FORUM_SEARCH_FIELD_CLASS, "h-8 rounded-md")} />
            <Skeleton className="h-8 w-18 shrink-0 rounded-md" />
            <Skeleton className="h-8 w-25 shrink-0 rounded-md" />
          </div>
        </div>
      </div>
      <ScrollAreaRoot className="relative flex min-h-0 flex-1 flex-col">
        <ScrollAreaViewport
          render={<main />}
          className={`min-h-0 flex-1 overflow-x-clip overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4 ${FORUM_LIST_SPACING_CLASS}`}
        >
          <ScrollAreaContent>
            <ForumListSkeleton />
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar orientation="vertical" />
      </ScrollAreaRoot>
    </>
  )
}
