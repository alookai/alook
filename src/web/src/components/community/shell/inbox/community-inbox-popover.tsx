
import { CheckCheck } from "lucide-react"
import { AlertCircle, ArrowUpRight, Bookmark, Check, Inbox, LoaderCircle, X } from "@/components/icons/lucide";
import { messagePreviewText, type CommunityChannelResource } from "@alook/shared"
import { toast } from "sonner"
import { EntityIcon } from "../../entity-icon"
import { ServerIcon } from "../../server-icon"
import { Tabs, TabsList, TabsTrigger, TabsCount, TabsContent } from "@/components/ui/tabs"
import { Skeleton } from "@/components/ui/skeleton"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { IconButton } from "@/components/ui/icon-button"
import { CommunityNavigationLink } from "../community-navigation-link"
import { InboxInlineReply } from "./inbox-inline-reply"
import { InboxMessagePreview, InboxTodoReferenceRow } from "./inbox-message-preview"
import { InboxReplyComposer } from "./inbox-reply-composer"
import { InboxUnreadCardDeck } from "./inbox-unread-card-deck"
import { InboxUnreadOverflowIcon, useRetainedInboxCount } from "./inbox-unread-indicator"
import type { ComposerHandle } from "../../messages/composer/composer"
import { DecisionCard } from "../../messages/decision-card"
import { MessageOverlayHostProvider } from "../../messages/message-overlay-host"
import type { OpenProfile } from "../../social/profile-types"
import { Avatar } from "../../community-avatar"
import { GroupDmAvatar } from "../../group-dm-avatar"
import type {
  InboxChannelReplyOptions,
  InboxFriendRequest,
  InboxMessageReplyTarget,
  InboxReplyJumpTarget,
  InboxTodo,
  InboxUnreadMessagesInput,
  Marked,
  Mention,
  UnreadChannel,
  UnreadChild,
  UnreadDm,
  UnreadServer,
} from "@/lib/community/models/inbox"
import type { FileAttachment, ImagePreview, RenderMsg } from "@/lib/community/models/message"
import type { AlookPageOpenTarget } from "@/lib/community/media/open-artifact"
import type { MentionContext } from "@/lib/community/messages/mention-extension"
import { formatMessageTime } from "@/lib/community/format-time"
import type { ActionableFriendRequest } from "@/hooks/community/use-friend-request-action-state"
import type { InboxChannelReadAction } from "@/hooks/community/use-inbox-channel-messages"
import { selectUnreadPresentation } from "@/lib/community/navigation/unread-presentation"
import { tid } from "@/lib/community/testids"
import type { CommunityProfile, GroupDmMemberPreview } from "@/lib/community/models/people"
import { useCanonicalCategoriesById, useCanonicalIdentitiesByUserId, useCanonicalServersById, useChannelsByIds, useDmProjection } from "@/lib/community-db/projections"
import type { EntityKind } from "@/lib/community/models/navigation"
import { cn } from "@/lib/utils"
import { readCommunityProfile } from "@/lib/community/social/profile-read"
import { avatarInitial } from "@/lib/community/media/avatar"
import { flattenMessageItems } from "@/lib/community/messages/message-list-items"
import { useInboxCardExit } from "@/hooks/community/use-inbox-card-exit"
import { useInboxCardScrollMemory } from "@/hooks/community/use-inbox-card-scroll-memory"
import styles from "./community-inbox-popover.module.css"
import {
  memo,
  useCallback,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react"

const EMPTY_MENTIONS: Mention[] = []

export type InboxTab = "unreads" | "marked"

function InboxDeckCountPill({ count }: { count: number }) {
  const displayCount = useRetainedInboxCount(count)
  if (count <= 0) return null
  const label = `${count} unread ${count === 1 ? "message" : "messages"}`
  return (
    <span
      role="img"
      aria-label={label}
      data-slot="inbox-card-unread-count"
      className="inline-flex h-6 min-w-6 shrink-0 items-center justify-center rounded-full bg-foreground/7 px-2 text-xs font-medium leading-none tabular-nums text-muted-foreground dark:bg-white/8"
    >
      {displayCount > 99 ? <InboxUnreadOverflowIcon /> : displayCount}
    </span>
  )
}

const identityActionClassName = "group/inbox-identity inline-flex h-auto min-h-10 w-fit max-w-full min-w-0 shrink cursor-pointer items-center justify-start gap-2 overflow-visible px-2.5 py-1.5 text-left text-sm whitespace-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
const expandedIdentityActionClassName = ""
const identityStickerStyle = { rotate: "-1deg" } as const
const cardActionClassName = "size-11 shrink-0 sm:size-8"

function InboxIconAction({ children, className, compact, ...props }:
  Omit<ComponentProps<typeof IconButton>, "className" | "size" | "variant"> & { className?: string; compact?: boolean }
) {
  return (
    <IconButton {...props} variant="ghost" size="icon" className={cn(
      compact ? "size-11 shrink-0 bg-transparent!" : `${cardActionClassName} rounded-full max-sm:bg-transparent! hover:bg-foreground/7 dark:hover:bg-foreground/9`,
      "focus-visible:ring-inset",
      className,
    )}>
      <span aria-hidden="true" data-slot="inbox-action-visual" className={cn(
        "pointer-events-none grid place-items-center rounded-full transition-colors duration-150 motion-reduce:transition-none",
        compact ? "size-7 group-hover/button:bg-accent" : "max-sm:size-7 max-sm:group-hover/button:bg-foreground/10",
      )}>
        {children}
      </span>
    </IconButton>
  )
}

function useInboxCardDirectory(channelIds: readonly string[]) {
  const directChannels = useChannelsByIds(channelIds, channelIds.length > 0)
  const parentIds = useMemo(() => {
    const ids = new Set<string>()
    for (const channel of directChannels.values()) {
      if (channel.parentChannelId && !directChannels.has(channel.parentChannelId)) ids.add(channel.parentChannelId)
    }
    return [...ids]
  }, [directChannels])
  const parentChannels = useChannelsByIds(parentIds, parentIds.length > 0)
  const channels = useMemo(() => {
    if (parentChannels.size === 0) return directChannels
    const merged = new Map(directChannels)
    for (const [id, row] of parentChannels) merged.set(id, row)
    return merged
  }, [directChannels, parentChannels])
  const categories = useCanonicalCategoriesById()
  const servers = useCanonicalServersById()
  const dms = useDmProjection({ includePresence: false })
  return useMemo(() => ({ channels, categories, servers, dms }), [categories, channels, dms, servers])
}

type InboxCardDirectory = ReturnType<typeof useInboxCardDirectory>

function channelLocation(directory: InboxCardDirectory, channelId: string, parentChannelId?: string | null) {
  const channel = directory.channels.get(channelId)
  const parent = channel?.parentChannelId ?? parentChannelId
  if (parent) return directory.channels.get(parent)?.name
  return channel?.categoryId ? directory.categories.get(channel.categoryId)?.name : undefined
}

function entityIconClassName(kind?: EntityKind) {
  return kind === "forum" || kind === "thread" ? "size-3.5 shrink-0" : "h-3.5 w-auto shrink-0"
}

function InboxServerCardIdentity({ server, name, kind, location, showJumpCue }: {
  server: Pick<UnreadServer, "serverId" | "serverName" | "serverIcon">
  name: string
  kind?: EntityKind
  location?: string | null
  showJumpCue?: boolean
}) {
  const context = location ? `${server.serverName} › ${location}` : server.serverName
  return (
    <>
      <ServerIcon id={server.serverId} name={server.serverName} initial={avatarInitial(server.serverName)}
        icon={server.serverIcon} size={32} className="shrink-0 rounded-lg" />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1 text-sm font-medium leading-snug text-foreground">
          {kind === "forum" || kind === "thread" ? (
            <span className="grid size-4 shrink-0 place-items-center text-muted-foreground">
              <EntityIcon kind={kind} className="size-3.5" />
            </span>
          ) : (
            <EntityIcon kind={kind} className="h-3.5 w-auto shrink-0 text-muted-foreground" />
          )}
          <span className="truncate" title={name}>{name}</span>
          {showJumpCue && (
            <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-hover/inbox-identity:translate-x-0.5 group-hover/inbox-identity:-translate-y-0.5 group-hover/inbox-identity:text-foreground group-focus-visible/inbox-identity:text-foreground motion-reduce:transition-none" />
          )}
        </span>
        <span className="block truncate text-xs font-normal leading-snug text-muted-foreground" title={context}>{context}</span>
      </span>
    </>
  )
}

function InboxDmCardIdentity({ name, avatar, userId, discriminator, groupMembers, showJumpCue }: {
  name: string
  avatar: string
  userId: string
  discriminator?: string
  groupMembers?: GroupDmMemberPreview[]
  showJumpCue?: boolean
}) {
  return (
    <>
      {groupMembers ? (
        <GroupDmAvatar members={groupMembers} size={32} />
      ) : (
        <Avatar label={avatar} seed={userId} size={32} />
      )}
      <span className="flex min-w-0 flex-1 items-baseline gap-1">
        <span className="min-w-0 truncate text-sm font-medium leading-snug text-foreground" title={name}>
          {name}{!groupMembers && discriminator && <span className="ml-1 text-xs font-normal text-muted-foreground">#{discriminator}</span>}
        </span>
        {showJumpCue && (
          <ArrowUpRight aria-hidden="true" className="size-3.5 shrink-0 self-center text-muted-foreground transition-transform duration-150 group-hover/inbox-identity:translate-x-0.5 group-hover/inbox-identity:-translate-y-0.5 group-hover/inbox-identity:text-foreground group-focus-visible/inbox-identity:text-foreground motion-reduce:transition-none" />
        )}
      </span>
    </>
  )
}

function copyInboxMessageText(message: RenderMsg, selectedText?: string) {
  const content = selectedText ?? message.content ?? ""
  if (!content) return
  void navigator.clipboard?.writeText(content)
  toast("Copied to clipboard")
}

function InboxUnreadMessagesSlot({
  renderUnreadMessages,
  ...input
}: InboxUnreadMessagesInput & {
  renderUnreadMessages: (input: InboxUnreadMessagesInput) => ReactNode
}) {
  return renderUnreadMessages(input)
}

function UnreadDeckCard({
  channelId,
  serverId,
  parentChannelId,
  isPrivateChannel,
  viewerUserId,
  name,
  channelType,
  mentionContext,
  identityTestId,
  identityHref,
  onOpen,
  throughSeq = 0,
  unreadCount = 0,
  mentions,
  isActive,
  isPreviewOnly,
  renderUnreadMessages,
  onMarkChannelRead,
  onToggleReaction,
  onReact,
  onCopyMessage,
  onOpenReplyTarget,
  read,
  replyPlaceholder,
  onReply,
  getScrollOffset,
  onScrollOffsetChange,
  children,
}: {
  channelId: string
  serverId?: string
  parentChannelId?: string | null
  isPrivateChannel?: boolean
  viewerUserId?: string | null
  name: string
  channelType?: CommunityChannelResource["type"]
  mentionContext: MentionContext
  identityTestId: string
  identityHref?: string
  onOpen: () => void
  throughSeq?: number
  unreadCount?: number
  mentions: Mention[]
  isActive: boolean
  isPreviewOnly: boolean
  renderUnreadMessages: (input: InboxUnreadMessagesInput) => ReactNode
  onMarkChannelRead?: (channelId: string, throughSeq: number) => Promise<unknown>
  onToggleReaction?: (messageId: string, emoji: string) => void
  onReact?: (messageId: string, emoji: string) => void
  onCopyMessage?: (message: RenderMsg, selectedText?: string) => void
  onOpenReplyTarget?: (messageId: string) => void
  read?: InboxChannelReadAction
  replyPlaceholder?: string
  onReply?: (content: string, nonce: string, options?: InboxChannelReplyOptions) => Promise<unknown>
  getScrollOffset?: () => number
  onScrollOffsetChange?: (scrollTop: number) => void
  children: ReactNode
}) {
  const [replyingTo, setReplyingTo] = useState<InboxMessageReplyTarget | null>(null)
  const composerRef = useRef<ComposerHandle | null>(null)
  const { viewportRef, handleScroll } = useInboxCardScrollMemory({
    active: isActive && !isPreviewOnly,
    getSavedOffset: getScrollOffset,
    onSaveOffset: onScrollOffsetChange,
  })
  const handleReplyMessage = useCallback((target: InboxMessageReplyTarget) => {
    setReplyingTo({ ...target })
    composerRef.current?.focusEditor()
  }, [])
  const handleCancelReply = useCallback(() => {
    setReplyingTo(null)
  }, [])
  const identityProps = {
    "data-testid": identityTestId,
    tabIndex: isActive ? undefined : -1,
  }
  const identity = (
    <Badge
      variant="outline"
      style={identityStickerStyle}
      className={cn(identityActionClassName, expandedIdentityActionClassName)}
      render={identityHref
        ? <CommunityNavigationLink {...identityProps} href={identityHref} onActivate={onOpen} />
        : <button {...identityProps} type="button" onClick={onOpen} />}
    >
      {children}
    </Badge>
  )
  const pending = read?.status === "pending"
  const mark = (seq: number) => {
    if (!pending) void onMarkChannelRead?.(channelId, seq).catch(() => undefined)
  }

  return (
    <article
      data-testid={tid.inboxUnreadCard(channelId)}
      data-slot="inbox-deck-card"
      className={cn(
        "flex h-full min-h-0 flex-col overflow-hidden rounded-3xl text-card-foreground",
        styles.deckCard,
      )}
    >
      <header
        data-slot="inbox-card-header"
        data-expanded="true"
        className="flex min-w-0 shrink-0 items-center justify-between gap-2 px-3.5 pt-2.5 pb-1.5"
      >
        <div className="min-w-0 flex-1">{identity}</div>
        <div className="flex shrink-0 items-center gap-1.5">
          <InboxDeckCountPill count={unreadCount} />
          <IconButton
            variant="secondary"
            size="icon"
            tabIndex={isActive ? undefined : -1}
            className="relative size-8 shrink-0 rounded-full focus-visible:ring-inset"
            data-testid={tid.inboxMarkChannelRead(channelId)}
            tooltip={`Mark ${name} read`}
            disabled={!onMarkChannelRead || throughSeq <= 0 || pending}
            onClick={() => mark(throughSeq)}
          >
            {pending ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" /> : <Check className="size-4" />}
          </IconButton>
        </div>
      </header>
      {read?.status === "error" && (
        <div
          role="alert"
          className="mx-3.5 mb-1 flex shrink-0 items-center justify-between gap-2 rounded-xl bg-destructive/10 px-3 py-1.5 text-xs text-destructive"
        >
          <span>Couldn&apos;t update read status</span>
          <Button
            variant="ghost"
            size="sm"
            tabIndex={isActive ? undefined : -1}
            className="h-7 px-2 text-xs text-destructive hover:bg-destructive/12 hover:text-destructive"
            aria-label={`Retry marking ${name} read`}
            onClick={() => mark(read.throughSeq)}
          >
            Retry
          </Button>
        </div>
      )}
      <ScrollAreaRoot
        data-slot="inbox-card-preview"
        className="min-h-0 flex-1 overflow-hidden"
      >
        <ScrollAreaViewport
          ref={viewportRef}
          onScroll={handleScroll}
          className={cn(
            "h-full overflow-x-hidden overflow-y-auto",
            styles.deckCardScroll,
          )}
        >
          <ScrollAreaContent className="px-3.5 py-1.5">
            {!isPreviewOnly && (
              <section aria-label={`Unread messages in ${name}`} className="min-w-0">
                <InboxUnreadMessagesSlot
                  renderUnreadMessages={renderUnreadMessages}
                  channelId={channelId}
                  throughSeq={throughSeq}
                  mentions={mentions}
                  onToggleReaction={onToggleReaction}
                  onReact={onReact}
                  onCopyMessage={onCopyMessage}
                  onReplyMessage={onReply ? handleReplyMessage : undefined}
                  onOpenReplyTarget={onOpenReplyTarget}
                />
              </section>
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        {isActive && <ScrollBar orientation="vertical" className="right-1 py-2" />}
      </ScrollAreaRoot>
      {onReply && (
        <div
          data-slot="inbox-card-footer"
          className="min-w-0 shrink-0 px-3 pt-1 pb-3"
        >
          {isActive ? (
            <InboxReplyComposer
              ref={composerRef}
              channel={name}
              channelId={channelId}
              serverId={serverId}
              parentChannelId={parentChannelId}
              isPrivateChannel={isPrivateChannel}
              viewerUserId={viewerUserId}
              channelType={channelType}
              context={mentionContext}
              placeholder={replyPlaceholder ?? `Reply in /${name}…`}
              inputTestId={tid.inboxReplyInput(channelId)}
              sendTestId={tid.inboxReplySend(channelId)}
              attachTestId={tid.inboxReplyAttach(channelId)}
              fileInputTestId={tid.inboxReplyFileInput(channelId)}
              replyingTo={replyingTo}
              onCancelReply={handleCancelReply}
              disabled={false}
              onSend={(content, nonce, options) => onReply(content, nonce, options)}
            />
          ) : (
            <div
              aria-hidden="true"
              className="h-12 rounded-(--community-composer-top-radius) bg-muted ring-1 ring-border/40"
            />
          )}
        </div>
      )}
    </article>
  )
}

function InboxEmptyCard({
  icon: Icon,
  label,
  description,
}: {
  icon: typeof Inbox
  label: string
  description: string
}) {
  return (
    <div data-fanned="false" className={cn(styles.deckRoot, "pointer-events-none relative flex min-h-0 flex-col overflow-visible")}>
      <div
        className={cn(
          "pointer-events-none relative flex min-h-0 flex-col overflow-visible",
          styles.deckContainer,
        )}
      >
        <div className={cn(styles.deckViewport, "pointer-events-none min-h-0 w-full shrink")}>
          <div
            data-slot="inbox-empty-card"
            className={cn(
              "pointer-events-auto relative flex h-full w-full flex-col rounded-3xl text-left",
              styles.deckTailCard,
              styles.emptyPillReveal,
            )}
          >
            <span
              className={cn(
                "flex w-full items-center gap-2.5 px-4 pt-3.5 pb-2",
                styles.deckTailHeader,
              )}
            >
              <span
                className={cn(
                  "font-brand shrink-0 text-xl font-semibold leading-none tracking-tight whitespace-nowrap",
                  styles.deckTailScript,
                )}
              >
                {label}
              </span>
            </span>
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 pb-6 text-center">
              <Icon aria-hidden="true" strokeWidth={1.5} className="size-10 shrink-0 opacity-60" />
              <p className="max-w-56 text-sm leading-relaxed text-balance opacity-80">
                {description}
              </p>
            </div>
          </div>
        </div>
      </div>
      <div className={cn("pointer-events-none flex min-h-10 shrink-0 items-center justify-center gap-2 pt-2 pb-0.5", styles.deckDotsRow)} />
    </div>
  )
}

function AttentionLoadError({
  onRetry,
  retrying = false,
}: {
  onRetry?: () => void
  retrying?: boolean
}) {
  return (
    <div data-fanned="false" className={cn(styles.deckRoot, "pointer-events-none relative flex min-h-0 flex-col overflow-visible")}>
      <div
        className={cn(
          "pointer-events-none relative flex min-h-0 flex-col overflow-visible",
          styles.deckContainer,
        )}
      >
        <div className={cn(styles.deckViewport, "pointer-events-none min-h-0 w-full shrink")}>
          <div
            role="alert"
            className={cn(
              "pointer-events-auto flex h-full w-full flex-col rounded-3xl text-left",
              styles.deckTailCard,
            )}
          >
            <span
              className={cn(
                "flex w-full items-center gap-2.5 px-4 pt-3.5 pb-2",
                styles.deckTailHeader,
              )}
            >
              <span className="font-brand shrink-0 text-xl font-semibold leading-none tracking-tight text-destructive whitespace-nowrap">
                Couldn&apos;t load Inbox
              </span>
            </span>
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 pb-6 text-center">
              <AlertCircle aria-hidden="true" strokeWidth={1.5} className="size-10 shrink-0 text-destructive/80" />
              {onRetry && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={retrying}
                  aria-label={retrying ? "Retrying…" : undefined}
                  onClick={onRetry}
                  className="h-8 rounded-full px-3 text-xs font-semibold text-destructive hover:bg-destructive/10 hover:text-destructive"
                >
                  {retrying ? <LoaderCircle className="size-3.5 animate-spin motion-reduce:animate-none" /> : "Retry"}
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
      <div className={cn("pointer-events-none flex min-h-10 shrink-0 items-center justify-center gap-2 pt-2 pb-0.5", styles.deckDotsRow)} />
    </div>
  )
}

function UnreadsTab({
  friendRequests,
  todos,
  servers,
  dms,
  loading,
  error,
  retrying,
  onRetry,
  onOpenFriendRequests,
  onAcceptFriendRequest,
  onRejectFriendRequest,
  onRetryFriendRequest,
  onOpenChannel,
  onOpenThread,
  onOpenDm,
  onOpenTodo,
  onOpenReplyTarget,
  onSubmitTodo,
  onReplyTodo,
  onDismissTodo,
  onOpenProfile,
  renderUnreadMessages,
  onMarkChannelRead,
  onReplyChannel,
  onToggleReactionMessage,
  onReactMessage,
  onCopyMessage,
  onSubmitDecisionCard,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  viewerUserId,
  channelReadActions,
  mentions,
  profilesByUserId,
  directory,
  getScrollOffset,
  onScrollOffsetChange,
}: {
  friendRequests: Array<ActionableFriendRequest<InboxFriendRequest>>
  todos: InboxTodo[]
  servers: UnreadServer[]
  dms: UnreadDm[]
  loading?: boolean
  error?: boolean
  retrying?: boolean
  onRetry?: () => void
  onOpenFriendRequests?: () => void
  onAcceptFriendRequest?: (request: ActionableFriendRequest<InboxFriendRequest>) => void
  onRejectFriendRequest?: (request: ActionableFriendRequest<InboxFriendRequest>) => void
  onRetryFriendRequest?: (request: ActionableFriendRequest<InboxFriendRequest>) => void
  onOpenChannel?: (
    server: UnreadServer,
    channel: UnreadChannel,
    directUnreadVisible: boolean,
  ) => void
  onOpenThread: (server: UnreadServer, parent: UnreadChannel, child: UnreadChild) => void
  onOpenDm?: (dm: UnreadDm) => void
  onOpenTodo?: (todo: InboxTodo) => void
  onOpenReplyTarget?: (target: InboxReplyJumpTarget) => void
  onSubmitTodo?: (todo: InboxTodo, content: string, nonce: string) => Promise<{ replyToId: string | null }>
  onReplyTodo?: (todo: InboxTodo, content: string, nonce: string) => Promise<{ replyToId: string | null }>
  onDismissTodo?: (todo: InboxTodo) => void
  onOpenProfile?: OpenProfile
  renderUnreadMessages?: (input: InboxUnreadMessagesInput) => ReactNode
  onMarkChannelRead?: (channelId: string, throughSeq: number) => Promise<unknown>
  onReplyChannel?: (
    channelId: string,
    content: string,
    nonce: string,
    options?: InboxChannelReplyOptions,
  ) => Promise<unknown>
  onToggleReactionMessage?: (channelId: string, isDm: boolean, messageId: string, emoji: string) => void
  onReactMessage?: (channelId: string, isDm: boolean, messageId: string, emoji: string) => void
  onCopyMessage?: (message: RenderMsg, selectedText?: string) => void
  onSubmitDecisionCard?: (channelId: string, messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null }>
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  viewerUserId?: string | null
  channelReadActions?: ReadonlyMap<string, InboxChannelReadAction>
  mentions: Mention[]
  profilesByUserId: ReadonlyMap<string, CommunityProfile>
  directory: InboxCardDirectory
  getScrollOffset?: (cardKey?: string) => number
  onScrollOffsetChange?: (scrollTop: number, cardKey?: string) => void
}) {
  const [selection, setSelection] = useState<{
    key: string | null
    fallbackIndex: number
    promotedKey: string | null
    seenErrorKeys: readonly string[]
  }>({
    key: null,
    fallbackIndex: 0,
    promotedKey: null,
    seenErrorKeys: [],
  })
  const peersByChannel = useMemo(() => new Map(directory.dms?.map(dm => [dm.id, dm])), [directory.dms])
  const replyTodoHandler = onReplyTodo ?? onSubmitTodo
  const copyMessageHandler = onCopyMessage ?? copyInboxMessageText
  const { todosByMessageId, todosByChannel } = useMemo(() => {
    const byMessage = new Map<string, InboxTodo>()
    const byChannel = new Map<string, InboxTodo[]>()
    for (const todo of todos) {
      if (!todo.m.decisionCard) continue
      byMessage.set(todo.messageId, todo)
      let list = byChannel.get(todo.channelId)
      if (!list) {
        list = []
        byChannel.set(todo.channelId, list)
      }
      list.push(todo)
    }
    return { todosByMessageId: byMessage, todosByChannel: byChannel }
  }, [todos])
  const isCoveredOnlyByTodos = useCallback((channelId: string, unreadCount: number | undefined, lastUnreadSeq: number | undefined) => {
    const channelTodos = todosByChannel.get(channelId)
    if (!channelTodos || channelTodos.length === 0) return false
    if (unreadCount === undefined || unreadCount <= 0 || unreadCount > channelTodos.length) return false
    if (lastUnreadSeq === undefined) return false
    return channelTodos.some((todo) => todo.m.seq === lastUnreadSeq)
  }, [todosByChannel])
  const mentionsByChannel = useMemo(() => {
    const map = new Map<string, Mention[]>()
    for (const mention of mentions) {
      if (!mention.channelId) continue
      let bucket = map.get(mention.channelId)
      if (!bucket) {
        bucket = []
        map.set(mention.channelId, bucket)
      }
      bucket.push(mention)
    }
    return map
  }, [mentions])
  const renderMessages = renderUnreadMessages ?? ((input: InboxUnreadMessagesInput) => {
    const flattened = flattenMessageItems(input.mentions.map(mention => mention.m), undefined, false, false, false)
      .filter((item): item is Extract<ReturnType<typeof flattenMessageItems>[number], { kind: "message" }> => item.kind === "message")
    const mentionByMessageId = new Map(input.mentions.map(mention => [mention.m.id, mention]))
    return (
      <div data-testid={tid.inboxUnreadMessages(input.channelId)}>
        {flattened.length === 0
          ? <p className="py-1.5 text-sm text-muted-foreground">No unread messages</p>
          : <MessageOverlayHostProvider>
              <div data-slot="inbox-card-messages" className={cn("flex min-w-0 flex-col gap-1", styles.messagesReveal)}>
                {flattened.map((item, index) => {
                  const activeTodo = item.m.decisionCard ? input.activeTodosByMessageId?.get(item.m.id) : undefined
                  if (activeTodo) {
                    return (
                      <InboxTodoReferenceRow
                        key={item.key}
                        todo={activeTodo}
                        onSelect={input.onSelectTodo}
                        first={index === 0}
                      />
                    )
                  }
                  const mention = mentionByMessageId.get(item.m.id)
                  const resolvedAuthorName = (item.m.authorId ? profilesByUserId.get(item.m.authorId)?.name : undefined)
                    ?? item.m.authorName
                    ?? "Unknown user"
                  return <InboxMessagePreview key={mention?.id ?? item.key} message={item.m}
                    continuation={input.continuation}
                    first={index === 0}
                    viewerUserId={input.viewerUserId}
                    onSubmitDecisionCard={input.onSubmitDecisionCard
                      ? (messageId, content, nonce) => input.onSubmitDecisionCard!(input.channelId, messageId, content, nonce)
                      : undefined}
                    onToggleReaction={input.onToggleReaction ? (emoji) => input.onToggleReaction!(item.m.id, emoji) : undefined}
                    onReact={input.onReact ? (emoji) => input.onReact!(item.m.id, emoji) : undefined}
                    onCopy={input.onCopyMessage ? (selectedText) => input.onCopyMessage!(item.m, selectedText) : undefined}
                    onReply={input.onReplyMessage ? () => input.onReplyMessage!({
                      id: item.m.id,
                      ...(item.m.authorId ? { authorId: item.m.authorId } : {}),
                      authorName: resolvedAuthorName,
                      text: messagePreviewText(item.m),
                    }) : undefined}
                    onJumpReply={input.onOpenReplyTarget && item.m.replyTo && !item.m.replyTo.deleted
                      ? () => input.onOpenReplyTarget!(item.m.replyTo!.id)
                      : undefined}
                    onPreviewImage={input.onPreviewImage}
                    onPreviewAttachment={input.onPreviewAttachment}
                    onOpenPage={input.onOpenPage}
                    paddingTop={item.paddingTop}
                    paddingBottom={item.paddingBottom}
                    testId={mention ? tid.inboxMention(mention.id) : undefined} />
                })}
              </div>
            </MessageOverlayHostProvider>}
      </div>
    )
  })
  type UnreadRowEntry =
    | { kind: "todo"; key: string; todo: InboxTodo }
    | { kind: "dm"; key: string; dm: UnreadDm }
    | { kind: "channel"; key: string; server: UnreadServer; channel: UnreadChannel }
    | { kind: "child"; key: string; server: UnreadServer; channel: UnreadChannel; child: UnreadChild }
  const unreadEntries = useMemo<UnreadRowEntry[]>(() => {
    const entries: UnreadRowEntry[] = []
    for (const todo of todos) {
      if (!todo.m.decisionCard) continue
      entries.push({ kind: "todo", key: todo.id, todo })
    }
    for (const dm of dms) {
      if (isCoveredOnlyByTodos(dm.channelId, dm.unreadCount, dm.lastUnreadSeq)) continue
      entries.push({ kind: "dm", key: `dm:${dm.channelId}`, dm })
    }
    for (const server of servers) {
      for (const channel of server.channels) {
        const directVisible = channel.hasDirectUnread !== false
          && !isCoveredOnlyByTodos(channel.channelId, channel.unreadCount, channel.lastUnreadSeq)
        const visibleChildren = channel.children.filter(
          (child) => !isCoveredOnlyByTodos(child.channelId, child.unreadCount, child.lastUnreadSeq),
        )
        if (!directVisible && visibleChildren.length === 0) continue
        if (directVisible) {
          entries.push({ kind: "channel", key: `ch:${channel.channelId}`, server, channel })
        }
        for (const child of visibleChildren) {
          entries.push({ kind: "child", key: `child:${child.channelId}`, server, channel, child })
        }
      }
    }
    return entries
  }, [dms, isCoveredOnlyByTodos, servers, todos])

  const errorKeys: string[] = []
  let rollbackIndex = -1
  if (channelReadActions && channelReadActions.size > 0) {
    for (let index = 0; index < unreadEntries.length; index += 1) {
      const entry = unreadEntries[index]!
      const entryChannelId = entry.kind === "dm"
        ? entry.dm.channelId
        : entry.kind === "channel"
          ? entry.channel.channelId
          : entry.kind === "child"
            ? entry.child.channelId
            : entry.todo.channelId
      if (channelReadActions.get(entryChannelId)?.status === "error") {
        errorKeys.push(entry.key)
        if (rollbackIndex === -1 && !selection.seenErrorKeys.includes(entry.key)) {
          rollbackIndex = index
        }
      }
    }
  }
  const seenErrorKeysChanged = errorKeys.length !== selection.seenErrorKeys.length
    || errorKeys.some((key, index) => selection.seenErrorKeys[index] !== key)
  const matchedIndex = selection.key
    ? unreadEntries.findIndex((entry) => entry.key === selection.key)
    : -1
  const activeIndex = unreadEntries.length === 0
    ? 0
    : rollbackIndex !== -1
      ? rollbackIndex
      : matchedIndex !== -1
        ? matchedIndex
        : Math.max(0, Math.min(selection.fallbackIndex, unreadEntries.length - 1))
  const activeEntry = unreadEntries[activeIndex] ?? null
  if (unreadEntries.length === 0) {
    if (
      selection.key !== null
      || selection.fallbackIndex !== 0
      || selection.promotedKey !== null
      || selection.seenErrorKeys.length > 0
    ) {
      setSelection({ key: null, fallbackIndex: 0, promotedKey: null, seenErrorKeys: [] })
    }
  } else if (activeEntry) {
    if (rollbackIndex !== -1) {
      setSelection({
        key: activeEntry.key,
        fallbackIndex: rollbackIndex,
        promotedKey: null,
        seenErrorKeys: errorKeys,
      })
    } else if (selection.key === null) {
      setSelection({ key: activeEntry.key, fallbackIndex: activeIndex, promotedKey: null, seenErrorKeys: errorKeys })
    } else if (matchedIndex === -1) {
      setSelection({
        key: activeEntry.key,
        fallbackIndex: activeIndex,
        promotedKey: activeEntry.key,
        seenErrorKeys: errorKeys,
      })
    } else if (selection.fallbackIndex !== matchedIndex || seenErrorKeysChanged) {
      setSelection({
        key: activeEntry.key,
        fallbackIndex: matchedIndex,
        promotedKey: selection.promotedKey,
        seenErrorKeys: errorKeys,
      })
    }
  }
  const promotedKey = activeEntry && selection.promotedKey === activeEntry.key
    ? activeEntry.key
    : null

  const handleActiveIndexChange = useCallback((nextIndex: number) => {
    const clamped = Math.max(0, Math.min(nextIndex, Math.max(0, unreadEntries.length - 1)))
    const nextEntry = unreadEntries[clamped]
    setSelection((current) => ({
      key: nextEntry?.key ?? null,
      fallbackIndex: clamped,
      promotedKey: null,
      seenErrorKeys: current.seenErrorKeys,
    }))
  }, [unreadEntries])

  const handleSelectTodo = useCallback((todoId: string) => {
    const targetIndex = unreadEntries.findIndex((entry) => entry.kind === "todo" && entry.key === todoId)
    if (targetIndex !== -1) handleActiveIndexChange(targetIndex)
  }, [handleActiveIndexChange, unreadEntries])

  const latchActiveSelection = useCallback(() => {
    if (activeEntry) {
      setSelection((current) => ({
        key: activeEntry.key,
        fallbackIndex: activeIndex,
        promotedKey: null,
        seenErrorKeys: current.seenErrorKeys,
      }))
    }
  }, [activeEntry, activeIndex])

  const handleMarkChannelRead = useCallback((channelId: string, throughSeq: number) => {
    latchActiveSelection()
    return onMarkChannelRead
      ? onMarkChannelRead(channelId, throughSeq)
      : Promise.resolve(undefined)
  }, [latchActiveSelection, onMarkChannelRead])

  const handleReplyChannel = useCallback((
    channelId: string,
    content: string,
    nonce: string,
    options?: InboxChannelReplyOptions,
  ) => {
    latchActiveSelection()
    if (!onReplyChannel) return Promise.resolve(undefined)
    return options
      ? onReplyChannel(channelId, content, nonce, options)
      : onReplyChannel(channelId, content, nonce)
  }, [latchActiveSelection, onReplyChannel])

  const nothingUnread = friendRequests.length === 0 && unreadEntries.length === 0
  const unreadsHostRef = useRef<HTMLDivElement>(null)
  const getUnreadEntryKey = useCallback((entry: UnreadRowEntry) => entry.key, [])
  const bindActiveUnreadSlot = useInboxCardExit({
    hostRef: unreadsHostRef,
    items: unreadEntries,
    getKey: getUnreadEntryKey,
    activeKey: activeEntry?.key ?? null,
  })

  const renderUnreadEntry = (
    entry: UnreadRowEntry,
    meta: { isActive: boolean; isPreviewOnly: boolean },
  ) => (
    entry.kind === "todo" ? (() => {
      const { todo } = entry
      const card = todo.m.decisionCard
      if (!card) return null
      const channel = directory.channels.get(todo.channelId)
      const server = todo.serverId ? directory.servers.get(todo.serverId) : undefined
      const peer = peersByChannel.get(todo.parentChannelId ?? todo.channelId)
      const isGroupDmThread = !todo.serverId && Boolean(todo.parentChannelId || channel?.type === "thread")
      const isGroupDm = !todo.serverId && (isGroupDmThread || peer?.kind === "group_dm" || channel?.type === "group_dm")
      const channelName = isGroupDmThread
        ? (channel?.name ?? todo.channel)
        : (peer?.name ?? channel?.name ?? todo.channel)
      const serverName = server?.name ?? todo.server
      const location = todo.serverId ? channelLocation(directory, todo.channelId, todo.parentChannelId) : undefined
      const context = todo.serverId
        ? (location ? `${serverName} › ${location}` : serverName)
        : isGroupDmThread
          ? (peer?.name ?? (todo.server || "Group chat"))
          : isGroupDm
            ? "Group chat"
            : "Direct Messages"
      const authorProfile = todo.m.authorId ? profilesByUserId.get(todo.m.authorId) : undefined
      const authorName = authorProfile?.name ?? todo.m.authorName ?? ""
      const timestamp = todo.m.createdAt ? formatMessageTime(todo.m.createdAt) : ""
      const open = onOpenTodo ? () => onOpenTodo(todo) : undefined
      const channelKind = channel?.type === "dm" || channel?.type === "group_dm" || channel?.type === "work_thread" ? undefined : channel?.type
      return (
        <article
          data-testid={tid.inboxTodoCard(todo.messageId)}
          data-slot="inbox-deck-card"
          className={cn(
            "flex h-full min-h-0 flex-col overflow-hidden rounded-3xl",
            styles.deckCard,
          )}
        >
          <header className="flex shrink-0 items-center justify-between gap-2 px-3.5 pt-2.5 pb-1.5">
            <div className="min-w-0 flex-1">
              <Badge
                variant={open ? "outline" : "ghost"}
                style={open ? identityStickerStyle : undefined}
                className={open
                  ? "group/todo-source inline-flex h-auto min-h-10 w-fit max-w-full min-w-0 shrink cursor-pointer items-center justify-start gap-2 overflow-visible px-2.5 py-1.5 text-left text-sm whitespace-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                  : "group/todo-source inline-flex h-auto min-h-10 w-fit max-w-full min-w-0 shrink items-center justify-start gap-2 overflow-visible px-0 py-1 text-left text-sm whitespace-normal sm:min-h-8"}
                render={(
                  <button
                    type="button"
                    data-testid={tid.inboxTodoOpen(todo.messageId)}
                    tabIndex={meta.isActive ? undefined : -1}
                    onClick={open}
                    disabled={!open}
                  />
                )}
              >
                {todo.serverId ? (
                  <ServerIcon
                    id={todo.serverId}
                    name={serverName}
                    initial={avatarInitial(serverName)}
                    icon={server?.icon}
                    size={32}
                    className="shrink-0 rounded-lg"
                  />
                ) : isGroupDm ? (
                  <GroupDmAvatar members={peer?.memberPreviews ?? []} size={32} />
                ) : (
                  <Avatar
                    label={peer?.avatar ?? avatarInitial(channelName)}
                    seed={peer?.userId ?? todo.channelId}
                    size={32}
                  />
                )}
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-1 text-sm font-semibold leading-snug text-foreground">
                    {todo.serverId && (
                      <EntityIcon
                        kind={channelKind}
                        className={cn(entityIconClassName(channelKind), "text-muted-foreground")}
                      />
                    )}
                    <span className="truncate" title={channelName}>{channelName}</span>
                    {(todo.serverId || isGroupDm) && authorName && (
                      <>
                        <span aria-hidden="true" className="shrink-0 text-xs font-normal text-muted-foreground">·</span>
                        <span className="truncate text-xs font-normal text-muted-foreground" title={authorName}>{authorName}</span>
                      </>
                    )}
                    {open && (
                      <ArrowUpRight
                        aria-hidden="true"
                        className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-hover/todo-source:translate-x-0.5 group-hover/todo-source:-translate-y-0.5 group-hover/todo-source:text-foreground motion-reduce:transition-none"
                      />
                    )}
                  </span>
                  <span className="flex min-w-0 items-center gap-1 text-xs font-normal leading-snug text-muted-foreground">
                    <span className="truncate" title={context}>{context}</span>
                    {timestamp && (
                      <>
                        <span aria-hidden="true" className="shrink-0">·</span>
                        <span className="shrink-0" suppressHydrationWarning>{timestamp}</span>
                      </>
                    )}
                  </span>
                </span>
              </Badge>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <span className="inline-flex h-6 shrink-0 items-center rounded-full bg-foreground/6 px-2 text-xs font-medium text-muted-foreground dark:bg-white/10">
                Question
              </span>
              {onDismissTodo && (
                <IconButton
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  tabIndex={meta.isActive ? undefined : -1}
                  data-testid={tid.inboxTodoDismiss(todo.messageId)}
                  aria-label="Dismiss question"
                  tooltip="Dismiss"
                  onClick={() => {
                    latchActiveSelection()
                    onDismissTodo(todo)
                  }}
                  className="size-8 shrink-0 rounded-full text-muted-foreground hover:bg-accent/80 hover:text-foreground focus-visible:ring-inset"
                >
                  <X className="size-4" />
                </IconButton>
              )}
            </div>
          </header>
          <ScrollAreaRoot
            data-slot="inbox-card-preview"
            className="min-h-0 flex-1 overflow-hidden"
          >
            <ScrollAreaViewport
              className={cn(
                "h-full overflow-x-hidden overflow-y-auto",
                styles.deckCardScroll,
              )}
            >
              <ScrollAreaContent className="px-3.5 py-2">
                {!meta.isPreviewOnly && (
                  <DecisionCard
                    embedded
                    messageId={todo.messageId}
                    card={card}
                    authorId={todo.m.authorId}
                    viewerUserId={viewerUserId ?? undefined}
                    onSubmit={onSubmitTodo
                      ? (_messageId, content, nonce) => {
                        latchActiveSelection()
                        return onSubmitTodo(todo, content, nonce)
                      }
                      : undefined}
                    onOpenProfile={onOpenProfile}
                  />
                )}
              </ScrollAreaContent>
            </ScrollAreaViewport>
            {meta.isActive && <ScrollBar orientation="vertical" className="right-1 py-2" />}
          </ScrollAreaRoot>
          {replyTodoHandler && (
            <div
              data-slot="inbox-card-footer"
              className="min-w-0 shrink-0 px-3 pt-1 pb-3"
            >
              <InboxInlineReply
                placeholder="Or reply directly…"
                inputLabel="Reply directly to question"
                inputTestId={tid.inboxTodoReplyInput(todo.messageId)}
                sendTestId={tid.inboxTodoReplySend(todo.messageId)}
                disabled={!meta.isActive}
                onSend={async (content, nonce) => {
                  latchActiveSelection()
                  const receipt = await replyTodoHandler(todo, content, nonce)
                  if (receipt.replyToId !== todo.messageId) {
                    return {
                      accepted: false,
                      error: "Your reply couldn't be attached to this question. Refresh the page and try again.",
                    }
                  }
                }}
              />
            </div>
          )}
        </article>
      )
    })() : entry.kind === "dm" ? (() => {
      const dm = entry.dm
      const isGroupDmThread = dm.kind === "group_dm_thread" || Boolean(dm.parentChannelId)
      const isGroupDm = dm.kind === "group_dm" || isGroupDmThread
      const peer = isGroupDm ? peersByChannel.get(dm.parentChannelId ?? dm.channelId) : undefined
      const profile = isGroupDm ? null : readCommunityProfile(profilesByUserId.get(dm.otherUserId), dm.otherUserId)
      const parentName = isGroupDm ? (peer?.name || dm.otherUserName) : profile!.name
      const displayName = isGroupDmThread
        ? `${parentName} · ${dm.threadName || "Thread"}`
        : parentName
      const groupMembers = isGroupDm ? (dm.memberPreviews ?? peer?.memberPreviews ?? []) : undefined
      return (
        <UnreadDeckCard
          channelId={dm.channelId}
          viewerUserId={viewerUserId}
          name={displayName}
          channelType={isGroupDmThread ? "thread" : isGroupDm ? "group_dm" : "dm"}
          mentionContext={isGroupDm ? "channel" : "dm"}
          throughSeq={dm.lastUnreadSeq}
          unreadCount={dm.unreadCount}
          identityTestId={tid.inboxUnreadDm(dm.channelId)}
          identityHref={`/c/me/${encodeURIComponent(dm.channelId)}`}
          onOpen={() => onOpenDm?.(dm)}
          mentions={mentionsByChannel.get(dm.channelId) ?? EMPTY_MENTIONS}
          isActive={meta.isActive}
          isPreviewOnly={meta.isPreviewOnly}
          renderUnreadMessages={input => renderMessages({
            ...input,
            continuation: !isGroupDm,
            viewerUserId,
            onSubmitDecisionCard,
            onPreviewImage,
            onPreviewAttachment,
            onOpenPage,
            activeTodosByMessageId: todosByMessageId,
            onSelectTodo: handleSelectTodo,
          })}
          onMarkChannelRead={onMarkChannelRead ? handleMarkChannelRead : undefined}
          onToggleReaction={onToggleReactionMessage ? (messageId, emoji) => onToggleReactionMessage(dm.channelId, true, messageId, emoji) : undefined}
          onReact={onReactMessage ? (messageId, emoji) => onReactMessage(dm.channelId, true, messageId, emoji) : undefined}
          onCopyMessage={copyMessageHandler}
          onOpenReplyTarget={onOpenReplyTarget
            ? (messageId) => onOpenReplyTarget({ channelId: dm.channelId, serverId: null, messageId })
            : undefined}
          read={channelReadActions?.get(dm.channelId)}
          replyPlaceholder={isGroupDm ? `Reply in ${displayName}…` : `Reply to ${displayName}…`}
          onReply={onReplyChannel ? (content, nonce, options) => handleReplyChannel(dm.channelId, content, nonce, options) : undefined}
          getScrollOffset={getScrollOffset ? () => getScrollOffset(entry.key) : undefined}
          onScrollOffsetChange={onScrollOffsetChange ? (scrollTop) => onScrollOffsetChange(scrollTop, entry.key) : undefined}
        >
          <InboxDmCardIdentity
            name={displayName}
            avatar={profile?.avatar ?? dm.otherUserAvatar}
            userId={dm.otherUserId}
            discriminator={profile?.discriminator}
            groupMembers={groupMembers}
            showJumpCue
          />
        </UnreadDeckCard>
      )
    })() : entry.kind === "channel" ? (() => {
      const { server, channel } = entry
      const channelRow = directory.channels.get(channel.channelId)
      const isPrivateChannel = Boolean(channelRow?.categoryId && directory.categories.get(channelRow.categoryId)?.private)
      return (
        <UnreadDeckCard
          channelId={channel.channelId}
          serverId={server.serverId}
          isPrivateChannel={isPrivateChannel}
          viewerUserId={viewerUserId}
          name={channel.channelName}
          channelType={channel.type === "forum" ? "forum" : channel.type === "thread" ? "thread" : "text"}
          mentionContext="channel"
          throughSeq={channel.lastUnreadSeq}
          unreadCount={channel.unreadCount}
          identityTestId={tid.inboxUnreadChannel(channel.channelId)}
          onOpen={() => onOpenChannel?.(server, channel, true)}
          mentions={mentionsByChannel.get(channel.channelId) ?? EMPTY_MENTIONS}
          isActive={meta.isActive}
          isPreviewOnly={meta.isPreviewOnly}
          renderUnreadMessages={input => renderMessages({
            ...input,
            viewerUserId,
            onSubmitDecisionCard,
            onPreviewImage,
            onPreviewAttachment,
            onOpenPage,
            activeTodosByMessageId: todosByMessageId,
            onSelectTodo: handleSelectTodo,
            openForumPosts: channel.forumOpeners?.length ? new Map(channel.forumOpeners.map(opener => [
              opener.openerMessageId, () => onOpenThread(server, channel, opener),
            ])) : undefined,
          })}
          onMarkChannelRead={onMarkChannelRead ? handleMarkChannelRead : undefined}
          onToggleReaction={onToggleReactionMessage ? (messageId, emoji) => onToggleReactionMessage(channel.channelId, false, messageId, emoji) : undefined}
          onReact={onReactMessage ? (messageId, emoji) => onReactMessage(channel.channelId, false, messageId, emoji) : undefined}
          onCopyMessage={copyMessageHandler}
          onOpenReplyTarget={onOpenReplyTarget
            ? (messageId) => onOpenReplyTarget({ channelId: channel.channelId, serverId: server.serverId, messageId })
            : undefined}
          read={channelReadActions?.get(channel.channelId)}
          replyPlaceholder={`Reply in /${channel.channelName}…`}
          onReply={onReplyChannel && channel.type !== "forum" ? (content, nonce, options) => handleReplyChannel(channel.channelId, content, nonce, options) : undefined}
          getScrollOffset={getScrollOffset ? () => getScrollOffset(entry.key) : undefined}
          onScrollOffsetChange={onScrollOffsetChange ? (scrollTop) => onScrollOffsetChange(scrollTop, entry.key) : undefined}
        >
          <InboxServerCardIdentity server={server} name={channel.channelName} kind={channel.type}
            location={channelLocation(directory, channel.channelId)} showJumpCue />
        </UnreadDeckCard>
      )
    })() : (() => {
      const { server, channel, child } = entry
      const parentId = child.parentChannelId ?? channel.channelId
      const parentRow = directory.channels.get(parentId)
      const isPrivateChannel = Boolean(parentRow?.categoryId && directory.categories.get(parentRow.categoryId)?.private)
      return (
        <UnreadDeckCard
          channelId={child.channelId}
          serverId={server.serverId}
          parentChannelId={parentId}
          isPrivateChannel={isPrivateChannel}
          viewerUserId={viewerUserId}
          name={child.channelName}
          channelType="thread"
          mentionContext="channel"
          throughSeq={child.lastUnreadSeq}
          unreadCount={child.unreadCount}
          identityTestId={tid.inboxUnreadChild(child.channelId)}
          onOpen={() => onOpenThread(server, channel, child)}
          mentions={mentionsByChannel.get(child.channelId) ?? EMPTY_MENTIONS}
          isActive={meta.isActive}
          isPreviewOnly={meta.isPreviewOnly}
          renderUnreadMessages={input => renderMessages({
            ...input,
            viewerUserId,
            onSubmitDecisionCard,
            onPreviewImage,
            onPreviewAttachment,
            onOpenPage,
            activeTodosByMessageId: todosByMessageId,
            onSelectTodo: handleSelectTodo,
          })}
          onMarkChannelRead={onMarkChannelRead ? handleMarkChannelRead : undefined}
          onToggleReaction={onToggleReactionMessage ? (messageId, emoji) => onToggleReactionMessage(child.channelId, false, messageId, emoji) : undefined}
          onReact={onReactMessage ? (messageId, emoji) => onReactMessage(child.channelId, false, messageId, emoji) : undefined}
          onCopyMessage={copyMessageHandler}
          onOpenReplyTarget={onOpenReplyTarget
            ? (messageId) => onOpenReplyTarget({ channelId: child.channelId, serverId: server.serverId, messageId })
            : undefined}
          read={channelReadActions?.get(child.channelId)}
          replyPlaceholder={`Reply in /${child.channelName}…`}
          onReply={onReplyChannel ? (content, nonce, options) => handleReplyChannel(child.channelId, content, nonce, options) : undefined}
          getScrollOffset={getScrollOffset ? () => getScrollOffset(entry.key) : undefined}
          onScrollOffsetChange={onScrollOffsetChange ? (scrollTop) => onScrollOffsetChange(scrollTop, entry.key) : undefined}
        >
          <InboxServerCardIdentity server={server} name={child.channelName} kind={child.type} location={channel.channelName} showJumpCue />
        </UnreadDeckCard>
      )
    })()
  )

  return (
    <div ref={unreadsHostRef} data-testid={tid.inboxTabScroll("unreads")} className="pointer-events-none relative flex min-h-0 flex-col justify-end overflow-visible">
      {friendRequests.length > 0 && (
        <ScrollAreaRoot className="pointer-events-auto mb-2 max-h-36 shrink-0 overflow-hidden">
          <ScrollAreaViewport className="max-h-36 overflow-x-hidden overflow-y-auto overscroll-contain">
            <ScrollAreaContent className="flex flex-col gap-1.5 px-1.5 py-1">
              <div className={cn("w-fit rounded-full px-2.5 py-0.5 text-xs font-medium text-muted-foreground", styles.floatingPill)}>
                Friend requests — {friendRequests.length}
              </div>
              {friendRequests.map((item) => {
                const request = item.row
                if (request.pendingIdentity) {
                  return (
                    <div key={request.id} data-testid={tid.inboxFriendRequest(request.id)} className={cn("flex items-center gap-2 rounded-2xl px-3 py-2 sm:px-3.5", styles.floatingPill)}>
                      <Skeleton className="size-8 shrink-0 rounded-full" />
                      <div className="flex min-w-0 flex-1 flex-col gap-2">
                        <Skeleton className="h-3.5 w-28 rounded" />
                      </div>
                    </div>
                  )
                }
                const profile = readCommunityProfile(
                  profilesByUserId.get(request.userId),
                  request.userId,
                )
                const pending = item.status === "pending"
            return (
              <div
                key={request.id}
                data-testid={tid.inboxFriendRequest(request.id)}
                aria-busy={pending || undefined}
                className={cn("rounded-2xl px-3 py-1.5 transition-colors duration-150 motion-reduce:transition-none sm:px-3.5 sm:py-2", styles.floatingPill)}
              >
                <div className="flex items-center gap-2">
                  <button
                    data-testid={tid.inboxFriendRequestOpen(request.id)}
                    onClick={onOpenFriendRequests}
                    className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-lg text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
                  >
                    <Avatar label={profile.avatar} seed={request.userId} size={32} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium">{profile.name}{profile.discriminator && <span className="ml-1 text-xs font-normal tracking-wide text-muted-foreground">#{profile.discriminator}</span>}</span>
                    </span>
                  </button>
                  <div className="-me-1.5 flex shrink-0 gap-0.5 sm:-me-1">
                    <InboxIconAction compact
                      data-testid={tid.inboxFriendRequestAccept(request.id)}
                      disabled={pending}
                      onClick={() => onAcceptFriendRequest?.(item)}
                      tooltip="Accept"
                      aria-label={`Accept ${profile.name}'s friend request`}
                      className="text-muted-foreground"
                    >
                      {pending && item.action === "accept"
                        ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
                        : <Check className={pending ? "size-4" : "size-4 text-status-online"} />}
                    </InboxIconAction>
                    <InboxIconAction compact
                      data-testid={tid.inboxFriendRequestReject(request.id)}
                      disabled={pending}
                      onClick={() => onRejectFriendRequest?.(item)}
                      tooltip="Reject"
                      aria-label={`Reject ${profile.name}'s friend request`}
                      className="text-muted-foreground"
                    >
                      {pending && item.action === "reject"
                        ? <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" />
                        : <X className="size-4 text-destructive" />}
                    </InboxIconAction>
                  </div>
                </div>
                {item.error && (
                  <div role="status" aria-live="polite" className="mt-1 flex items-center justify-end gap-2 text-xs text-destructive">
                    <span>{item.error}</span>
                    <Button variant="ghost" size="sm" className="min-h-11 min-w-11 font-medium underline sm:min-h-0 sm:min-w-0" onClick={() => onRetryFriendRequest?.(item)}>Retry</Button>
                  </div>
                )}
              </div>
            )
          })}
            </ScrollAreaContent>
          </ScrollAreaViewport>
          <ScrollBar orientation="vertical" className="right-0.5" />
        </ScrollAreaRoot>
      )}
      {loading && nothingUnread && <InboxUnreadsSkeleton />}
      {error && nothingUnread && (
        <AttentionLoadError onRetry={onRetry} retrying={retrying} />
      )}
      {!loading && !error && nothingUnread && (
        <InboxEmptyCard
          icon={Check}
          label="Caught up"
          description="New mentions and replies land here."
        />
      )}
      {unreadEntries.length > 0 && (
        <InboxUnreadCardDeck
          items={unreadEntries}
          getKey={getUnreadEntryKey}
          activeIndex={activeIndex}
          onActiveIndexChange={handleActiveIndexChange}
          promotedKey={promotedKey}
          activeSlotRef={bindActiveUnreadSlot}
          renderCard={(entry, meta) => renderUnreadEntry(entry, {
            isActive: meta.isActive,
            isPreviewOnly: meta.isPreviewOnly,
          })}
        />
      )}
    </div>
  )
}

function MarkedDeckCard({
  mk,
  meta,
  directory,
  peer,
  onOpenMarked,
  onOpenReplyTarget,
  onUnmark,
  viewerUserId,
  onSubmitDecisionCard,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  getScrollOffset,
  onScrollOffsetChange,
}: {
  mk: Marked
  meta: { isActive: boolean; isPreviewOnly: boolean }
  directory: InboxCardDirectory
  peer: ReturnType<typeof useInboxCardDirectory>["dms"] extends Array<infer T> | undefined ? T | undefined : undefined
  onOpenMarked?: (m: Marked) => void
  onOpenReplyTarget?: (target: InboxReplyJumpTarget) => void
  onUnmark?: (messageId: string) => void
  viewerUserId?: string | null
  onSubmitDecisionCard?: (channelId: string, messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null }>
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  getScrollOffset?: () => number
  onScrollOffsetChange?: (scrollTop: number) => void
}) {
  const { viewportRef, handleScroll } = useInboxCardScrollMemory({
    active: meta.isActive && !meta.isPreviewOnly,
    getSavedOffset: getScrollOffset,
    onSaveOffset: onScrollOffsetChange,
  })
  const channel = directory.channels.get(mk.channelId)
  const server = mk.serverId ? directory.servers.get(mk.serverId) : undefined
  const isGroupDmThread = !mk.serverId && Boolean(mk.parentChannelId || channel?.type === "thread")
  const isGroupDm = !mk.serverId && (isGroupDmThread || peer?.kind === "group_dm" || channel?.type === "group_dm")
  const name = isGroupDmThread
    ? `${peer?.name ?? (mk.server || "Group chat")} · ${channel?.name ?? mk.channel}`
    : (peer?.name ?? channel?.name ?? mk.channel)
  const open = onOpenMarked ? () => onOpenMarked(mk) : undefined
  const isOtherAuthorInDm = !mk.serverId && Boolean(peer?.userId && mk.m.authorId && mk.m.authorId !== peer.userId)
  const continuation = !mk.serverId && !isGroupDm && !isOtherAuthorInDm
  return (
    <article
      data-testid={tid.inboxMarkedCard(mk.id)}
      data-slot="inbox-deck-card"
      className={cn(
        "flex h-full min-h-0 flex-col overflow-hidden rounded-3xl text-card-foreground",
        styles.deckCard,
      )}
    >
      <header
        data-slot="inbox-card-header"
        data-expanded="true"
        className="flex min-w-0 shrink-0 items-center justify-between gap-2 px-3.5 pt-3 pb-2.5"
      >
        <div className="min-w-0 flex-1">
          <Badge
            variant={open ? "outline" : "ghost"}
            style={open ? identityStickerStyle : undefined}
            className={cn(identityActionClassName, expandedIdentityActionClassName, !open && "cursor-default px-0")}
            render={<button type="button" tabIndex={meta.isActive ? undefined : -1} onClick={open} disabled={!open} />}
          >
            {mk.serverId
              ? <InboxServerCardIdentity name={name} kind={channel?.type === "dm" || channel?.type === "group_dm" || channel?.type === "work_thread" ? undefined : channel?.type}
                  location={channelLocation(directory, mk.channelId, mk.parentChannelId)}
                  server={{ serverId: mk.serverId, serverName: server?.name ?? mk.server, serverIcon: server?.icon }}
                  showJumpCue={Boolean(open)} />
              : <InboxDmCardIdentity name={name} avatar={peer?.avatar ?? avatarInitial(name)}
                  userId={peer?.userId ?? mk.channelId} discriminator={peer?.discriminator}
                  groupMembers={isGroupDm ? (peer?.memberPreviews ?? []) : undefined}
                  showJumpCue={Boolean(open)} />}
          </Badge>
        </div>
        {onUnmark && (
          <IconButton
            variant="secondary"
            size="icon"
            tabIndex={meta.isActive ? undefined : -1}
            tooltip="Unmark"
            data-testid={tid.inboxUnmark(mk.m.id)}
            className="relative size-8 shrink-0 rounded-full text-muted-foreground hover:text-foreground focus-visible:ring-inset"
            onClick={() => onUnmark(mk.m.id)}
          >
            <X className="size-4" />
          </IconButton>
        )}
      </header>
      <ScrollAreaRoot
        data-slot="inbox-card-preview"
        className="min-h-0 flex-1 overflow-hidden"
      >
        <ScrollAreaViewport
          ref={viewportRef}
          onScroll={handleScroll}
          className={cn(
            "h-full overflow-x-hidden overflow-y-auto",
            styles.deckCardScroll,
          )}
        >
          <ScrollAreaContent className="px-3.5 pt-0.5 pb-2">
            {!meta.isPreviewOnly && (
              <div data-slot="inbox-card-messages" className="min-w-0">
                <InboxMessagePreview
                  message={{ ...mk.m, grouped: false }}
                  continuation={continuation}
                  first
                  onOpen={open}
                  onJumpReply={onOpenReplyTarget && mk.m.replyTo && !mk.m.replyTo.deleted
                    ? () => onOpenReplyTarget({ channelId: mk.channelId, serverId: mk.serverId, messageId: mk.m.replyTo!.id })
                    : undefined}
                  viewerUserId={viewerUserId}
                  onSubmitDecisionCard={onSubmitDecisionCard
                    ? (messageId, content, nonce) => onSubmitDecisionCard(mk.channelId, messageId, content, nonce)
                    : undefined}
                  onPreviewImage={onPreviewImage}
                  onPreviewAttachment={onPreviewAttachment}
                  onOpenPage={onOpenPage}
                />
              </div>
            )}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        {meta.isActive && <ScrollBar orientation="vertical" className="right-1 py-2" />}
      </ScrollAreaRoot>
    </article>
  )
}

function MarkedTab({
  marked,
  loading,
  error,
  retrying,
  onRetry,
  onOpenMarked,
  onOpenReplyTarget,
  onUnmark,
  viewerUserId,
  onSubmitDecisionCard,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  directory,
  getScrollOffset,
  onScrollOffsetChange,
}: {
  marked: Marked[]
  loading?: boolean
  error?: boolean
  retrying?: boolean
  onRetry?: () => void
  onOpenMarked?: (m: Marked) => void
  onOpenReplyTarget?: (target: InboxReplyJumpTarget) => void
  onUnmark?: (messageId: string) => void
  viewerUserId?: string | null
  onSubmitDecisionCard?: (channelId: string, messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null }>
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  directory: InboxCardDirectory
  getScrollOffset?: (cardKey?: string) => number
  onScrollOffsetChange?: (scrollTop: number, cardKey?: string) => void
}) {
  const [selection, setSelection] = useState<{
    key: string | null
    fallbackIndex: number
    promotedKey: string | null
  }>({
    key: null,
    fallbackIndex: 0,
    promotedKey: null,
  })
  const peersByChannel = useMemo(() => new Map(directory.dms?.map(dm => [dm.id, dm])), [directory.dms])
  const matchedIndex = selection.key
    ? marked.findIndex((item) => item.id === selection.key)
    : -1
  const activeIndex = marked.length === 0
    ? 0
    : matchedIndex !== -1
      ? matchedIndex
      : Math.max(0, Math.min(selection.fallbackIndex, marked.length - 1))
  const activeEntry = marked[activeIndex] ?? null
  if (marked.length === 0) {
    if (selection.key !== null || selection.fallbackIndex !== 0 || selection.promotedKey !== null) {
      setSelection({ key: null, fallbackIndex: 0, promotedKey: null })
    }
  } else if (activeEntry) {
    if (selection.key === null) {
      setSelection({ key: activeEntry.id, fallbackIndex: activeIndex, promotedKey: null })
    } else if (matchedIndex === -1) {
      setSelection({ key: activeEntry.id, fallbackIndex: activeIndex, promotedKey: activeEntry.id })
    } else if (selection.fallbackIndex !== matchedIndex) {
      setSelection({ key: activeEntry.id, fallbackIndex: matchedIndex, promotedKey: selection.promotedKey })
    }
  }
  const promotedKey = activeEntry && selection.promotedKey === activeEntry.id ? activeEntry.id : null
  const markedHostRef = useRef<HTMLDivElement>(null)
  const getMarkedKey = useCallback((item: Marked) => item.id, [])
  const bindActiveMarkedSlot = useInboxCardExit({
    hostRef: markedHostRef,
    items: marked,
    getKey: getMarkedKey,
    activeKey: activeEntry?.id ?? null,
  })

  const handleActiveIndexChange = useCallback((nextIndex: number) => {
    const clamped = Math.max(0, Math.min(nextIndex, Math.max(0, marked.length - 1)))
    const nextEntry = marked[clamped]
    setSelection({
      key: nextEntry?.id ?? null,
      fallbackIndex: clamped,
      promotedKey: null,
    })
  }, [marked])

  const renderMarkedCard = (mk: Marked, meta: { isActive: boolean; isPreviewOnly: boolean }) => (
    <MarkedDeckCard
      mk={mk}
      meta={meta}
      directory={directory}
      peer={peersByChannel.get(mk.parentChannelId ?? mk.channelId)}
      onOpenMarked={onOpenMarked}
      onOpenReplyTarget={onOpenReplyTarget}
      onUnmark={onUnmark}
      viewerUserId={viewerUserId}
      onSubmitDecisionCard={onSubmitDecisionCard}
      onPreviewImage={onPreviewImage}
      onPreviewAttachment={onPreviewAttachment}
      onOpenPage={onOpenPage}
      getScrollOffset={getScrollOffset ? () => getScrollOffset(mk.id) : undefined}
      onScrollOffsetChange={onScrollOffsetChange ? (scrollTop) => onScrollOffsetChange(scrollTop, mk.id) : undefined}
    />
  )

  return (
    <div ref={markedHostRef} data-testid={tid.inboxTabScroll("marked")} className="pointer-events-none relative flex min-h-0 flex-col justify-end overflow-visible">
      {loading && marked.length === 0 && <InboxUnreadsSkeleton showComposer={false} />}
      {error && marked.length === 0 && (
        <AttentionLoadError onRetry={onRetry} retrying={retrying} />
      )}
      {!loading && !error && marked.length === 0 && (
        <InboxEmptyCard
          icon={Bookmark}
          label="No marked messages"
          description="Mark any message to keep it handy."
        />
      )}
      {marked.length > 0 && (
        <InboxUnreadCardDeck
          items={marked}
          getKey={getMarkedKey}
          activeIndex={activeIndex}
          onActiveIndexChange={handleActiveIndexChange}
          promotedKey={promotedKey}
          activeSlotRef={bindActiveMarkedSlot}
          itemLabel="marked message"
          renderCard={(mk, meta) => renderMarkedCard(mk, {
            isActive: meta.isActive,
            isPreviewOnly: meta.isPreviewOnly,
          })}
        />
      )}
    </div>
  )
}

export const InboxPopover = memo(function InboxPopover({
  friendRequests = [],
  unreads,
  unreadDms,
  mentions,
  todos = [],
  todosTruncated = false,
  marked,
  markedLoading,
  markedError,
  markedRetrying,
  onRetryMarked,
  loading,
  attentionError,
  attentionRetrying,
  onRetryAttention,
  hasProjectedUnreads,
  hasProjectedMentions,
  hasOutstandingFriendRequest = friendRequests.length > 0,
  viewerUserId,
  onOpenFriendRequests,
  onAcceptFriendRequest,
  onRejectFriendRequest,
  onRetryFriendRequest,
  onOpenChannel,
  onOpenThread,
  onOpenDm,
  onOpenTodo,
  onSubmitTodo,
  onReplyTodo,
  onDismissTodo,
  onOpenProfile,
  onOpenMarked,
  onOpenReplyTarget,
  onUnmark,
  onMarkedTabSelected,
  onMarkAllRead,
  activeTab,
  onActiveTabChange,
  getScrollOffset,
  onScrollOffsetChange,
  renderUnreadMessages,
  onMarkChannelRead,
  onReplyChannel,
  onToggleReactionMessage,
  onReactMessage,
  onCopyMessage,
  onSubmitDecisionCard,
  onPreviewImage,
  onPreviewAttachment,
  onOpenPage,
  channelReadActions,
  surface = "desktop",
  showBackdrop = true,
}: {
  friendRequests?: Array<ActionableFriendRequest<InboxFriendRequest>>
  unreads: UnreadServer[]
  unreadDms: UnreadDm[]
  mentions: Mention[]
  todos?: InboxTodo[]
  todosTruncated?: boolean
  marked: Marked[]
  markedLoading?: boolean
  markedError?: boolean
  markedRetrying?: boolean
  onRetryMarked?: () => void
  loading?: boolean
  attentionError?: boolean
  attentionRetrying?: boolean
  onRetryAttention?: () => void
  hasProjectedUnreads: boolean
  hasProjectedMentions: boolean
  hasOutstandingFriendRequest?: boolean
  viewerUserId?: string | null
  onOpenFriendRequests?: () => void
  onAcceptFriendRequest?: (request: ActionableFriendRequest<InboxFriendRequest>) => void
  onRejectFriendRequest?: (request: ActionableFriendRequest<InboxFriendRequest>) => void
  onRetryFriendRequest?: (request: ActionableFriendRequest<InboxFriendRequest>) => void
  onOpenChannel?: (
    server: UnreadServer,
    channel: UnreadChannel,
    directUnreadVisible: boolean,
  ) => void
  onOpenThread?: (server: UnreadServer, parent: UnreadChannel, child: UnreadChild) => void
  onOpenDm?: (dm: UnreadDm) => void
  onOpenTodo?: (todo: InboxTodo) => void
  onSubmitTodo?: (todo: InboxTodo, content: string, nonce: string) => Promise<{ replyToId: string | null }>
  onReplyTodo?: (todo: InboxTodo, content: string, nonce: string) => Promise<{ replyToId: string | null }>
  onDismissTodo?: (todo: InboxTodo) => void
  onOpenProfile?: OpenProfile
  onOpenMarked?: (m: Marked) => void
  onOpenReplyTarget?: (target: InboxReplyJumpTarget) => void
  onUnmark?: (messageId: string) => void

  onMarkedTabSelected?: () => void
  onMarkAllRead?: () => void
  activeTab?: InboxTab
  onActiveTabChange?: (tab: InboxTab) => void
  getScrollOffset?: (tab: InboxTab, cardKey?: string) => number
  onScrollOffsetChange?: (tab: InboxTab, scrollTop: number, cardKey?: string) => void
  renderUnreadMessages?: (input: InboxUnreadMessagesInput) => ReactNode
  onMarkChannelRead?: (channelId: string, throughSeq: number) => Promise<unknown>
  onReplyChannel?: (
    channelId: string,
    content: string,
    nonce: string,
    options?: InboxChannelReplyOptions,
  ) => Promise<unknown>
  onToggleReactionMessage?: (channelId: string, isDm: boolean, messageId: string, emoji: string) => void
  onReactMessage?: (channelId: string, isDm: boolean, messageId: string, emoji: string) => void
  onCopyMessage?: (message: RenderMsg, selectedText?: string) => void
  onSubmitDecisionCard?: (channelId: string, messageId: string, content: string, nonce: string) => Promise<{ replyToId: string | null }>
  onPreviewImage?: (image: ImagePreview) => void
  onPreviewAttachment?: (attachment: FileAttachment) => void
  onOpenPage?: (page: AlookPageOpenTarget) => void
  channelReadActions?: ReadonlyMap<string, InboxChannelReadAction>
  surface?: "desktop" | "mobile" | "extension"
  showBackdrop?: boolean
}) {
  const channelIds = useMemo(() => {
    const ids = new Set<string>()
    for (const server of unreads) {
      for (const channel of server.channels) {
        ids.add(channel.channelId)
        for (const child of channel.children) {
          ids.add(child.channelId)
          if (child.parentChannelId) ids.add(child.parentChannelId)
        }
        for (const opener of channel.forumOpeners ?? []) {
          ids.add(opener.channelId)
          if (opener.parentChannelId) ids.add(opener.parentChannelId)
        }
      }
    }
    for (const dm of unreadDms) ids.add(dm.channelId)
    for (const mention of mentions) if (mention.channelId) ids.add(mention.channelId)
    for (const todo of todos) {
      ids.add(todo.channelId)
      if (todo.parentChannelId) ids.add(todo.parentChannelId)
    }
    for (const item of marked) {
      ids.add(item.channelId)
      if (item.parentChannelId) ids.add(item.parentChannelId)
    }
    return [...ids]
  }, [marked, mentions, todos, unreadDms, unreads])
  const profileIds = useMemo(() => {
    const ids = new Set<string>()
    for (const req of friendRequests) if (req.row.userId) ids.add(req.row.userId)
    for (const dm of unreadDms) if (dm.otherUserId) ids.add(dm.otherUserId)
    for (const mention of mentions) if (mention.m.authorId) ids.add(mention.m.authorId)
    for (const todo of todos) if (todo.m.authorId) ids.add(todo.m.authorId)
    for (const item of marked) if (item.m.authorId) ids.add(item.m.authorId)
    return [...ids]
  }, [friendRequests, marked, mentions, todos, unreadDms])
  const profilesByUserId = useCanonicalIdentitiesByUserId(profileIds, profileIds.length > 0)
  const directory = useInboxCardDirectory(channelIds)
  const hasUnreads = hasProjectedUnreads
  const hasMentions = hasProjectedMentions
  const showUnreadDot = selectUnreadPresentation({
    accountUnread: hasUnreads || hasOutstandingFriendRequest || todos.length > 0,
  }).showDot
  const hasMessageUnread = hasUnreads || hasMentions
  const [internalTab, setInternalTab] = useState<InboxTab>(activeTab ?? "unreads")
  const currentTab = activeTab ?? internalTab
  const showMarkAllRead = currentTab === "unreads" && Boolean(onMarkAllRead) && hasMessageUnread
  const selectTab = useCallback((tab: InboxTab) => {
    if (activeTab === undefined) setInternalTab(tab)
    onActiveTabChange?.(tab)
    if (tab === "marked") onMarkedTabSelected?.()
  }, [activeTab, onActiveTabChange, onMarkedTabSelected])
  return (
    <Tabs
      value={currentTab}
      onValueChange={(value) => {
        selectTab(value as InboxTab)
      }}
      className={cn(
        "pointer-events-none relative flex min-h-0 w-full flex-col justify-end gap-1",
        surface === "desktop" && "max-h-200",
      )}
    >
      {showBackdrop && (
        <div aria-hidden="true" data-slot="inbox-backdrop" className={styles.cardHalo} />
      )}
      <TabsContent value="unreads" className="pointer-events-none flex min-h-0 w-full flex-col justify-end">
        <UnreadsTab
          friendRequests={friendRequests}
          todos={todos}
          servers={unreads}
          dms={unreadDms}
          mentions={mentions}
          renderUnreadMessages={renderUnreadMessages}
          onMarkChannelRead={onMarkChannelRead}
          onReplyChannel={onReplyChannel}
          onToggleReactionMessage={onToggleReactionMessage}
          onReactMessage={onReactMessage}
          onCopyMessage={onCopyMessage}
          onSubmitDecisionCard={onSubmitDecisionCard}
          onPreviewImage={onPreviewImage}
          onPreviewAttachment={onPreviewAttachment}
          onOpenPage={onOpenPage}
          onOpenTodo={onOpenTodo}
          onOpenReplyTarget={onOpenReplyTarget}
          onSubmitTodo={onSubmitTodo}
          onReplyTodo={onReplyTodo}
          onDismissTodo={onDismissTodo}
          onOpenProfile={onOpenProfile}
          viewerUserId={viewerUserId}
          channelReadActions={channelReadActions}
          loading={loading}
          error={attentionError}
          retrying={attentionRetrying}
          onRetry={onRetryAttention}
          onOpenFriendRequests={onOpenFriendRequests}
          onAcceptFriendRequest={onAcceptFriendRequest}
          onRejectFriendRequest={onRejectFriendRequest}
          onRetryFriendRequest={onRetryFriendRequest}
          onOpenChannel={onOpenChannel}
          onOpenThread={onOpenThread ?? (() => {})}
          onOpenDm={onOpenDm}
          profilesByUserId={profilesByUserId}
          directory={directory}
          getScrollOffset={getScrollOffset ? (cardKey) => getScrollOffset("unreads", cardKey) : undefined}
          onScrollOffsetChange={onScrollOffsetChange ? (scrollTop, cardKey) => onScrollOffsetChange("unreads", scrollTop, cardKey) : undefined}
        />
      </TabsContent>
      <TabsContent value="marked" className="pointer-events-none flex min-h-0 w-full flex-col justify-end">
        <MarkedTab
          marked={marked}
          loading={markedLoading}
          error={markedError}
          retrying={markedRetrying}
          onRetry={onRetryMarked}
          onOpenMarked={onOpenMarked}
          onOpenReplyTarget={onOpenReplyTarget}
          onUnmark={onUnmark}
          viewerUserId={viewerUserId}
          onSubmitDecisionCard={onSubmitDecisionCard}
          onPreviewImage={onPreviewImage}
          onPreviewAttachment={onPreviewAttachment}
          onOpenPage={onOpenPage}
          directory={directory}
          getScrollOffset={getScrollOffset ? (cardKey) => getScrollOffset("marked", cardKey) : undefined}
          onScrollOffsetChange={onScrollOffsetChange ? (scrollTop, cardKey) => onScrollOffsetChange("marked", scrollTop, cardKey) : undefined}
        />
      </TabsContent>
      <div
        data-slot="inbox-header"
        className={cn(
          "pointer-events-auto relative mx-auto flex w-fit max-w-full shrink-0 items-center gap-2.5 rounded-full py-1 pl-3.5 pr-1.5",
          styles.inboxHeader,
          styles.floatingPill,
        )}
      >
        <div className="flex shrink-0 items-center gap-1.5">
          <Inbox className="size-4 shrink-0 text-muted-foreground" />
          <h2 className="text-sm font-semibold leading-none tracking-tight text-foreground">Inbox</h2>
        </div>
        <TabsList
          data-testid={tid.inboxTabList}
          variant="default"
          className={cn(styles.headerTabs, "min-w-0 shrink")}
        >
          <TabsTrigger value="unreads">
            <span className="inline-flex items-center gap-1.5">
              Unreads
              {todos.length > 0 ? (
                <TabsCount
                  aria-label={`${todos.length}${todosTruncated ? "+" : ""} pending ${todos.length === 1 && !todosTruncated ? "question" : "questions"}`}
                >
                  {todosTruncated ? `${todos.length}+` : todos.length}
                </TabsCount>
              ) : showUnreadDot ? (
                <span className="size-1.5 rounded-full bg-primary" />
              ) : null}
            </span>
          </TabsTrigger>
          <TabsTrigger value="marked">Marked</TabsTrigger>
        </TabsList>
        {showMarkAllRead && (
          <IconButton
            variant="ghost"
            size="icon-sm"
            tooltip="Mark all read"
            onClick={onMarkAllRead}
            className="relative size-8 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/7 hover:text-foreground dark:hover:bg-foreground/9 after:absolute after:-inset-1.5 after:rounded-full sm:after:hidden"
          >
            <CheckCheck aria-hidden="true" className="size-4" />
          </IconButton>
        )}
      </div>
    </Tabs>
  )
})

function InboxUnreadsSkeleton({ showComposer = true }: { showComposer?: boolean }) {
  return (
    <div
      role="status"
      aria-label="Loading unread channels"
      data-fanned="false"
      className={cn(styles.deckRoot, "pointer-events-none relative flex min-h-0 flex-col overflow-visible")}
    >
      <div className={cn("relative flex min-h-0 flex-col", styles.deckContainer)}>
        <div className={cn(styles.deckViewport, "min-h-0 w-full shrink")}>
          <div
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-0 overflow-hidden rounded-3xl",
              styles.deckCard,
              styles.deckSkeletonFar,
            )}
          />
          <div
            aria-hidden="true"
            className={cn(
              "pointer-events-none absolute inset-0 overflow-hidden rounded-3xl",
              styles.deckCard,
              styles.deckSkeletonBack,
            )}
          />
          <div
            className={cn(
              "pointer-events-auto relative flex h-full min-h-0 flex-col overflow-hidden rounded-3xl",
              styles.deckCard,
            )}
          >
            <div className="flex shrink-0 items-center gap-2 px-3.5 pt-2.5 pb-1.5">
              <Skeleton className="size-8 shrink-0 rounded-lg" />
              <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                <Skeleton className="h-3.5 w-2/5 rounded" />
                <Skeleton className="h-2.5 w-1/4 rounded opacity-70" />
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <Skeleton className="h-6 w-6 rounded-full" />
                <Skeleton className="size-8 rounded-full" />
              </div>
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-3.5 py-2.5">
              <div className="flex items-start gap-2">
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-3 w-24 rounded" />
                    <Skeleton className="h-2.5 w-10 rounded opacity-65" />
                  </div>
                  <Skeleton className="h-3.5 w-11/12 rounded" />
                  <Skeleton className="h-3.5 w-4/5 rounded" />
                </div>
              </div>
              <div className="flex items-start gap-2 opacity-70">
                <Skeleton className="size-8 shrink-0 rounded-full" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <div className="flex items-center gap-2">
                    <Skeleton className="h-3 w-20 rounded" />
                    <Skeleton className="h-2.5 w-9 rounded opacity-65" />
                  </div>
                  <Skeleton className="h-3.5 w-5/6 rounded" />
                  <Skeleton className="h-3.5 w-3/5 rounded" />
                </div>
              </div>
              <div className="flex items-start gap-2 opacity-40">
                <div className="w-8 shrink-0" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <Skeleton className="h-3.5 w-1/2 rounded" />
                </div>
              </div>
            </div>
            {showComposer && (
              <div className="shrink-0 px-3 pt-1 pb-3">
                <Skeleton className="h-11 w-full rounded-full opacity-75" />
              </div>
            )}
          </div>
        </div>
      </div>
      <div aria-hidden="true" className={cn("flex min-h-10 shrink-0 items-center justify-center pt-2 pb-0.5", styles.deckDotsRow)}>
        <div className={cn("inline-flex items-center gap-1.5 rounded-full px-3 py-2", styles.floatingPill)}>
          <Skeleton className="size-1.5 rounded-full" />
          <Skeleton className="size-1.5 rounded-full opacity-50" />
          <Skeleton className="size-1.5 rounded-full opacity-35" />
        </div>
      </div>
    </div>
  )
}
