"use client"

import { common_filter_all } from "#paraglide/messages/common_filter_all"
import { community_channels_forum_archive_post } from "#paraglide/messages/community_channels_forum_archive_post"
import { community_channels_forum_archived } from "#paraglide/messages/community_channels_forum_archived"
import { community_channels_forum_clear_filter } from "#paraglide/messages/community_channels_forum_clear_filter"
import { community_channels_forum_delete_post } from "#paraglide/messages/community_channels_forum_delete_post"
import {
  community_channels_forum_delete_post_desc,
} from "#paraglide/messages/community_channels_forum_delete_post_desc"
import {
  community_channels_forum_delete_post_title,
} from "#paraglide/messages/community_channels_forum_delete_post_title"
import { community_channels_forum_edit_tags } from "#paraglide/messages/community_channels_forum_edit_tags"
import {
  community_channels_forum_filter_posts_aria,
} from "#paraglide/messages/community_channels_forum_filter_posts_aria"
import {
  community_channels_forum_filter_posts_placeholder,
} from "#paraglide/messages/community_channels_forum_filter_posts_placeholder"
import {
  community_channels_forum_loading_tags_aria,
} from "#paraglide/messages/community_channels_forum_loading_tags_aria"
import {
  community_channels_forum_new_post_placeholder,
} from "#paraglide/messages/community_channels_forum_new_post_placeholder"
import { community_channels_forum_retry_tags } from "#paraglide/messages/community_channels_forum_retry_tags"
import {
  community_channels_forum_tag_filters_aria,
} from "#paraglide/messages/community_channels_forum_tag_filters_aria"
import { community_channels_forum_unarchive_post } from "#paraglide/messages/community_channels_forum_unarchive_post"
import { community_members_perm_read_only } from "#paraglide/messages/community_members_perm_read_only"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { memo, useCallback, useMemo, useRef, useState } from "react"
import { ArchiveRestore, Archive, PencilOff, Plus, Search, Tag, Trash2, X } from "@/components/icons/lucide";
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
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
import { ForumPostList } from "./forum-post-list"
import {
  FORUM_CONTROLS_CLASS,
  FORUM_SEARCH_FIELD_CLASS,
  FORUM_TAG_RAIL_WRAP_CLASS,
  FORUM_TOOLBAR_CLASS,
  FORUM_TOOLBAR_CONTAINER_CLASS,
  ForumListSkeleton,
} from "./forum-view-skeleton"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useSuppressHydratedSkeleton } from "@/hooks/use-pending-skeleton-host"
import type { ConversationListScope } from "@/lib/community/navigation/conversation-qualification"
import { useCanonicalIdentitiesByUserId } from "@/lib/community-db/projections"
import { useHorizontalOverflowRail } from "@/components/layout/horizontal-overflow-rail"

export { ForumPostSkeleton, ForumViewSkeleton } from "./forum-view-skeleton"

const POST_ACTION_CLASS = "grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50"

export function toggleForumArchivedStatus(tags: string[]): string[] {
  const ordinaryTags = tags.filter((tag) => tag !== FORUM_ARCHIVE_TAG)
  return tags.includes(FORUM_ARCHIVE_TAG)
    ? ordinaryTags
    : [...ordinaryTags, FORUM_ARCHIVE_TAG]
}

export function filterForumPosts(posts: ForumThread[], query: string): ForumThread[] {
  const q = query.trim().toLowerCase()
  if (!q) return posts
  return posts.filter((post) =>
    post.name.toLowerCase().includes(q)
    || (post.preview ?? "").toLowerCase().includes(q)
    || post.tags.some((tag) => tag.toLowerCase().includes(q))
  )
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
  onDeleteClick: (post: ForumThread) => void
}) {
  const archived = post.tags.includes(FORUM_ARCHIVE_TAG)
  const actions = canEdit || canDelete ? (
    <div
      className={cn(postActionsClassName, actionsVisible && "opacity-100")}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {canEdit && (
        <IconButton variant="ghost" size="icon"
          type="button"
          data-testid={tid.forumThreadTagBtn(post.id)}
          onClick={(event) => {
            event.stopPropagation()
            onEditTagsClick(post.id, event.currentTarget)
          }}
          className={cn(POST_ACTION_CLASS, "hover:bg-accent hover:text-foreground")}
          tooltip={community_channels_forum_edit_tags()}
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
          tooltip={archived ? community_channels_forum_unarchive_post() : community_channels_forum_archive_post()}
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
          tooltip={community_channels_forum_delete_post()}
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
  channelRefCandidates,
  channelRefCandidateSource,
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
  channelRefCandidates?: ComposerProps["channelRefCandidates"]
  channelRefCandidateSource?: ComposerProps["channelRefCandidateSource"]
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
  const desktopActions = useHydratedClient() && getClientPlatform() === "desktop"
  const suppressSkeleton = useSuppressHydratedSkeleton()
  const postActionsClassName = cn(
    "col-start-2 row-start-1 z-10 flex self-center items-center gap-0.5",
    desktopActions && "opacity-0 group-focus-within/card:opacity-100 group-hover/card:opacity-100",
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
  const [composing, setComposing] = useState(false)
  if (composing && readOnly) {
    setComposing(false)
  }
  const [searchQuery, setSearchQuery] = useAtom(useCreateAtom(""))
  const hasSearchQuery = searchQuery.trim().length > 0
  const visiblePosts = useMemo(() => filterForumPosts(posts, searchQuery), [posts, searchQuery])
  const [deletingForId, setDeletingForId] = useAtom(useCreateAtom<string | null>(null))
  const [editingTagsState, setEditingTagsState] = useState<{ postId: string; anchor: HTMLElement | null } | null>(null)
  const deletingFor = posts.find((post) => post.id === deletingForId) ?? null
  const editingTagsCandidate = editingTagsState ? (posts.find((post) => post.id === editingTagsState.postId) ?? null) : null
  const editingTagsFor = editingTagsCandidate
    && (savingTagsFor === editingTagsCandidate.id || !canEditPostTags || canEditPostTags(editingTagsCandidate) !== false)
    ? editingTagsCandidate
    : null
  if (editingTagsState !== null && editingTagsFor === null) {
    setEditingTagsState(null)
  }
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
  const { displayFilterTags, filterTagKey } = useMemo(() => {
    const uniqueTags = [...new Set(availableTags)]
    const hasArchived = uniqueTags.includes(FORUM_ARCHIVE_TAG)
    return {
      displayFilterTags: [
        ...uniqueTags.filter((candidate) => candidate !== FORUM_ARCHIVE_TAG),
        ...(hasArchived ? [FORUM_ARCHIVE_TAG] : []),
      ],
      filterTagKey: uniqueTags.join("\0"),
    }
  }, [availableTags])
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
      {composing && !readOnly ? (
        <CreateForumThread
          forumChannelId={forumChannelId}
          members={members}
          mentionCandidates={mentionCandidates}
          channelRefCandidates={channelRefCandidates}
          channelRefCandidateSource={channelRefCandidateSource}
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
          data-testid={suppressSkeleton ? undefined : tid.forumFilterBar}
          className={FORUM_TOOLBAR_CONTAINER_CLASS}
        >
          <div className={FORUM_TOOLBAR_CLASS}>
            <div className={FORUM_TAG_RAIL_WRAP_CLASS}>
              <div
                ref={tagScrollerRef}
                data-testid={suppressSkeleton ? undefined : tid.forumTagScroller}
                role="region"
                aria-label={community_channels_forum_tag_filters_aria()}
                tabIndex={0}
                onKeyDown={onTagRailKeyDown}
                className="flex w-full min-w-0 flex-nowrap items-center gap-2 overflow-x-auto overscroll-x-contain snap-x snap-proximity rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring scroll-fade-x scroll-fade-4 scroll-px-4 px-4 thin-scrollbar scrollbar-none [&_button]:focus-visible:ring-inset"
              >
                {!tagsKnown ? tagsError ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    type="button"
                    className="h-auto min-h-7 shrink-0 rounded-lg px-2.75 py-1 text-[0.8125rem] leading-snug text-muted-foreground hover:text-foreground"
                    onClick={onRetryTags}
                  >
                    {community_channels_forum_retry_tags()}
                  </Button>
                ) : (
                  <div
                    role="status"
                    aria-label={community_channels_forum_loading_tags_aria()}
                    className="flex h-7 shrink-0 items-center gap-2"
                  >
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
                        "shrink-0 rounded-lg px-2.75 py-1 text-[0.8125rem] leading-snug transition-colors",
                        tag === "All" ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                      )}
                      onClick={() => onTagChange("All")}
                    >
                      {common_filter_all()}
                    </Button>
                    {displayFilterTags.map((t) => (
                      <Button variant="ghost" size="sm"
                        key={t}
                        aria-pressed={tag === t}
                        ref={tag === t ? activeFilterRef : undefined}
                        type="button"
                        style={tagColorStyle(t)}
                        className={cn(
                          "shrink-0 rounded-lg px-2.75 py-1 text-[0.8125rem] leading-snug transition-opacity",
                          tagColorClassName,
                          tag === t ? "opacity-100 ring-1 ring-inset ring-current/20" : "opacity-95 hover:opacity-100",
                        )}
                        data-testid={tid.forumTagChip(t)}
                        onClick={() => onTagChange(t)}
                      >
                        {t === FORUM_ARCHIVE_TAG ? community_channels_forum_archived() : `#${t}`}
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
                  placeholder={community_channels_forum_filter_posts_placeholder()}
                  aria-label={community_channels_forum_filter_posts_aria()}
                  className={cn("h-8 pl-7 text-xs sm:text-xs", searchQuery ? "pr-7" : "pr-2.5")}
                />
                {searchQuery && (
                  <IconButton
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    tooltip={community_channels_forum_clear_filter()}
                    onClick={() => setSearchQuery("")}
                    className="absolute right-1 top-1/2 size-5 -translate-y-1/2 rounded text-muted-foreground hover:text-foreground"
                  >
                    <X className="size-3" />
                  </IconButton>
                )}
              </div>
              {readOnly ? (
                <span
                  data-testid={tid.channelReadOnlyBanner}
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md bg-muted px-2.5 text-xs font-medium text-muted-foreground"
                >
                  <PencilOff className="size-3.5 shrink-0" aria-hidden="true" />
                  {community_members_perm_read_only()}
                </span>
              ) : (
                <Button
                  data-testid={tid.forumNewPost}
                  size="sm"
                  ref={newPostTriggerRef}
                  onClick={() => setComposing(true)}
                >
                  <Plus className="size-4" /> {community_channels_forum_new_post_placeholder()}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}

      <ForumPostList
        key={forumChannelId}
        forumChannelId={forumChannelId}
        tag={tag}
        hasSearchQuery={hasSearchQuery}
        readOnly={readOnly}
        onResetFilter={(hasSearchQuery || (Boolean(tag) && tag !== "All")) ? () => {
          if (hasSearchQuery) setSearchQuery("")
          if (tag && tag !== "All") onTagChange("All")
        } : undefined}
        posts={visiblePosts} loading={loading} positionScope={positionScope}
        hasMore={hasSearchQuery ? false : hasMore} loadingMore={loadingMore} isFetching={isFetching} isError={isError}
        onLoadMore={hasSearchQuery ? undefined : onLoadMore} onScrollRoot={onScrollRoot} onOpenPost={onOpenPost} loadingContent={<ForumListSkeleton />}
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
              actionsVisible={deletingForId === p.id || editingTagsFor?.id === p.id}
              editingTagsOpen={editingTagsFor?.id === p.id}
              postActionsClassName={postActionsClassName}
              onEditTagsClick={handleEditTagsClick}
              onToggleArchive={handleToggleArchive}
              onTogglePin={onTogglePinPost}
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
          title={community_channels_forum_delete_post_title()}
          description={community_channels_forum_delete_post_desc({ name: deletingFor.name })}
          confirmLabel={community_channels_forum_delete_post()}
          onConfirm={() => { const post = deletingFor; setDeletingFor(null); onDeletePost?.(post) }}
        />
      )}
    </>
  )
}
