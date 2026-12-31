"use client"
import { community_shell_inbox_no_unread_items } from "#paraglide/messages/community_shell_inbox_no_unread_items"
import { community_shell_inbox_unread_sr_count } from "#paraglide/messages/community_shell_inbox_unread_sr_count"
import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useLayoutEffect, useMemo, type ComponentProps, type CSSProperties, type ReactNode, type Ref } from "react"


import { ArrowUpRight, Inbox } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { IconButton } from "@/components/ui/icon-button"
import { NumberTicker } from "@/components/ui/number-ticker"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import {
  useCanonicalCategoriesById,
  useCanonicalServersById,
  useChannelsByIds,
  useDmProjection,
} from "@/lib/community-db/projections"
import { avatarInitial } from "@/lib/community/media/avatar"
import { formatDirectThreadTitle, normalizeSidechatTopic } from "@/lib/community/channels/dm-cache"
import type { UnreadServer } from "@/lib/community/models/inbox"
import type { EntityKind } from "@/lib/community/models/navigation"
import type { GroupDmMemberPreview } from "@/lib/community/models/people"
import { cn } from "@/lib/utils"
import { Avatar } from "../../community-avatar"
import { EntityIcon } from "../../entity-icon"
import { GroupDmAvatar } from "../../group-dm-avatar"
import { ServerIcon } from "../../server-icon"
import { CommunityNavigationLink } from "../community-navigation-link"
import styles from "./inbox-unread-indicator.module.css"
import popoverStyles from "./community-inbox-popover.module.css"

const INBOX_IDENTITY_ACTION_CLASS_NAME = "group/inbox-identity inline-flex h-auto min-h-10 w-fit max-w-full min-w-0 shrink cursor-pointer items-center justify-start gap-2 overflow-visible px-2.5 py-1.5 text-left text-sm whitespace-normal focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
const INBOX_IDENTITY_STICKER_STYLE = { rotate: "-1deg" } as const
const CARD_ACTION_CLASS_NAME = "size-11 shrink-0 sm:size-8"

export function resolveIsPrivateChannel(directory: InboxCardDirectory, channelId: string): boolean | null {
  const row = directory.channels.get(channelId)
  if (!row) return null
  return row.categoryId ? (directory.categories.get(row.categoryId)?.private ?? null) : false
}

export function InboxIconAction({ children, className, compact, ...props }:
  Omit<ComponentProps<typeof IconButton>, "className" | "size" | "variant"> & { className?: string; compact?: boolean }
) {
  return (
    <IconButton
      {...props}
      variant="ghost"
      size="icon"
      className={cn(
        compact
          ? "size-11 shrink-0 bg-transparent!"
          : cn(
              CARD_ACTION_CLASS_NAME,
              "rounded-full max-sm:bg-transparent! hover:bg-foreground/7 dark:hover:bg-foreground/9",
            ),
        "focus-visible:ring-inset",
        className,
      )}
    >
      <span
        aria-hidden="true"
        data-slot="inbox-action-visual"
        className={cn(
          "pointer-events-none grid place-items-center rounded-full",
          "transition-colors duration-150 motion-reduce:transition-none",
          compact ? "size-7 group-hover/button:bg-accent" : "max-sm:size-7 max-sm:group-hover/button:bg-foreground/10",
        )}
      >
        {children}
      </span>
    </IconButton>
  )
}

function entityIconClassName(kind?: EntityKind) {
  return kind === "forum" || kind === "thread" ? "size-3.5 shrink-0" : "h-3.5 w-auto shrink-0"
}

export function resolveInboxChannelLocation(
  directory: {
    channels: ReadonlyMap<string, { parentChannelId?: string | null; categoryId?: string | null; name?: string | null }>
    categories: ReadonlyMap<string, { name: string }>
  },
  channelId: string,
  parentChannelId?: string | null,
) {
  const channel = directory.channels.get(channelId)
  const parent = channel?.parentChannelId ?? parentChannelId
  if (parent) return directory.channels.get(parent)?.name ?? undefined
  return channel?.categoryId ? directory.categories.get(channel.categoryId)?.name : undefined
}

export function InboxIdentityBadge({
  href,
  onOpen,
  onIntent,
  testId,
  isActive,
  className,
  children,
}: {
  href?: string
  onOpen?: () => void
  onIntent?: () => void
  testId?: string
  isActive: boolean
  className?: string
  children: ReactNode
}) {
  const interactive = Boolean(onOpen)
  const intentProps = onIntent
    ? {
        onPointerEnter: onIntent,
        onFocus: onIntent,
        onPointerDown: (event: { pointerType: string }) => { if (event.pointerType === "touch") onIntent() },
      }
    : {}
  return (
    <Badge
      variant={interactive ? "outline" : "ghost"}
      style={interactive ? INBOX_IDENTITY_STICKER_STYLE : undefined}
      className={className ?? cn(INBOX_IDENTITY_ACTION_CLASS_NAME, !interactive && "cursor-default px-0")}
      render={interactive && href ? (
        <CommunityNavigationLink data-testid={testId} tabIndex={isActive ? undefined : -1} href={href} onActivate={onOpen!} {...intentProps} />
      ) : (
        <button data-testid={testId} type="button" tabIndex={isActive ? undefined : -1} disabled={!interactive} onClick={onOpen} {...(interactive ? intentProps : {})} />
      )}
    >
      {children}
    </Badge>
  )
}

const REAR_PREVIEW_SILHOUETTES = [
  { opacity: 0.94, toneVar: "var(--r-w)", nameWidth: "34%", lines: ["94%", "78%"] },
  { opacity: 0.8, toneVar: "var(--r-c)", nameWidth: "28%", lines: ["90%", "96%", "66%"] },
  { opacity: 0.64, toneVar: "var(--r-s)", nameWidth: "38%", lines: ["92%", "82%"] },
  { opacity: 0.44, toneVar: "var(--r-w)", nameWidth: "30%", lines: ["88%", "72%"] },
  { opacity: 0.24, toneVar: "var(--r-c)", nameWidth: "36%", lines: ["94%", "60%"] },
] as const

export function InboxDeckCardScrollPreview({
  isActive,
  isPreviewOnly,
  viewportRef,
  onScroll,
  contentClassName,
  children,
}: {
  isActive: boolean
  isPreviewOnly: boolean
  viewportRef?: Ref<HTMLDivElement>
  onScroll?: ComponentProps<"div">["onScroll"]
  contentClassName: string
  children: ReactNode
}) {
  if (isPreviewOnly) {
    return (
      <div
        data-slot="inbox-card-preview"
        data-preview-frosted="true"
        aria-hidden="true"
        className={cn("min-h-0 flex-1 overflow-hidden px-3.5 pt-2.5", popoverStyles.deckCardFrostedBody)}
      >
        <div className="flex flex-col gap-4">
          {REAR_PREVIEW_SILHOUETTES.map((row, index) => (
            <div
              key={index}
              data-row-index={index}
              className="flex items-start gap-2.5"
              style={{ opacity: row.opacity }}
            >
              <span
                className={cn("size-8 shrink-0 rounded-full", popoverStyles.rearSilhouetteAvatar)}
                style={{ "--r-at": row.toneVar } as CSSProperties}
              />
              <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                <span
                  className={cn("block h-3 rounded-full", popoverStyles.rearSilhouetteBar)}
                  style={{ width: row.nameWidth, "--r-bi": "var(--r-i)" } as CSSProperties}
                />
                {row.lines.map((width, lineIndex) => (
                  <span
                    key={lineIndex}
                    className={cn("block h-3 rounded-full", popoverStyles.rearSilhouetteBar)}
                    style={{ width }}
                  />
                ))}
              </span>
            </div>
          ))}
        </div>
      </div>
    )
  }
  return (
    <ScrollAreaRoot data-slot="inbox-card-preview" className="min-h-0 flex-1 overflow-hidden">
      <ScrollAreaViewport ref={viewportRef} onScroll={onScroll} className={cn("h-full overflow-x-hidden overflow-y-auto scroll-fade-y scroll-fade-4", popoverStyles.deckCardScroll)}>
        <ScrollAreaContent className={cn(contentClassName, "pb-4")}>{children}</ScrollAreaContent>
      </ScrollAreaViewport>
      {isActive && <ScrollBar orientation="vertical" className="right-1 py-2" />}
    </ScrollAreaRoot>
  )
}

export function InboxServerCardIdentity({ server, name, kind, location, showJumpCue }: {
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

export function resolveInboxDirectCardMeta({ channel, parentChannel, peer, parentChannelId, fallbackChannel, fallbackServer }: {
  channel?: { type?: string; name?: string | null; parentChannelId?: string | null }
  parentChannel?: { type?: string; name?: string | null }
  peer?: { kind?: "dm" | "group_dm"; name?: string }
  parentChannelId?: string | null; fallbackChannel?: string; fallbackServer?: string
}) {
  const isThread = Boolean(parentChannelId ?? channel?.parentChannelId ?? (channel?.type === "thread"))
  const isDmThread = isThread && (peer?.kind === "dm" || parentChannel?.type === "dm")
  const isGroupThread = isThread && !isDmThread
  const isGroupDm = isGroupThread || (!isDmThread && (peer?.kind === "group_dm" || channel?.type === "group_dm"))
  const parentName = peer?.name ?? (isGroupThread ? (parentChannel?.name ?? (fallbackServer || "Group chat"))
    : isDmThread ? (fallbackServer || "Direct Messages") : (channel?.name ?? fallbackChannel ?? ""))
  const rawTopic = channel?.name ?? fallbackChannel
  return {
    isGroupDm,
    hasTopic: isDmThread && Boolean(normalizeSidechatTopic(rawTopic)),
    name: isThread ? formatDirectThreadTitle(parentName, rawTopic, isDmThread) : parentName,
    context: isGroupThread ? (peer?.name ?? parentChannel?.name ?? (fallbackServer || "Group chat"))
      : isGroupDm ? "Group chat" : "Direct Messages",
  }
}

export function InboxDmCardIdentity({ name, avatar, userId, discriminator, groupMembers, showJumpCue }: {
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

export function useRetainedInboxCount(count: number) {
  const [lastCount, setLastCount] = useAtom(useCreateAtom(count))
  useLayoutEffect(() => {
    if (count > 0) setLastCount(count)
  }, [count, setLastCount])
  return count > 0 ? count : lastCount
}

export function InboxUnreadOverflowIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" data-slot="inbox-unread-ellipsis">
      <circle cx="3" cy="8" r="1.5" />
      <circle cx="8" cy="8" r="1.5" />
      <circle cx="13" cy="8" r="1.5" />
    </svg>
  )
}

export function InboxDeckCountPill({ count }: { count: number }) {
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

export function useInboxCardDirectory(channelIds: readonly string[]) {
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

export type InboxCardDirectory = ReturnType<typeof useInboxCardDirectory>

export function InboxTodoIdentity({
  href,
  onOpen,
  onIntent,
  testId,
  isActive,
  serverId,
  serverName,
  serverIcon,
  isGroupDm,
  channelId,
  channelKind,
  channelName,
  authorName,
  context,
  timestamp,
  peerAvatar,
  peerUserId,
  memberPreviews,
}: {
  href: string
  onOpen?: () => void
  onIntent: () => void
  testId: string
  isActive: boolean
  serverId?: string | null
  serverName: string
  serverIcon?: string | null
  isGroupDm: boolean
  channelId: string
  channelKind?: EntityKind
  channelName: string
  authorName: string
  context?: string | null
  timestamp: string
  peerAvatar?: string | null
  peerUserId?: string | null
  memberPreviews?: readonly GroupDmMemberPreview[]
}) {
  const badgeClassName = cn(
    "group/todo-source inline-flex h-auto min-h-10 w-fit max-w-full min-w-8 shrink items-center",
    "justify-start gap-2 overflow-visible px-2.5 text-left text-sm whitespace-normal sm:min-h-8",
    "@max-[15rem]/inbox-card:justify-center @max-[15rem]/inbox-card:p-1!",
    onOpen ? "cursor-pointer py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" : "py-1",
  )
  return (
    <InboxIdentityBadge
      href={href}
      onOpen={onOpen}
      onIntent={onIntent}
      testId={testId}
      isActive={isActive}
      className={badgeClassName}
    >
      {serverId ? (
        <ServerIcon
          id={serverId}
          name={serverName}
          initial={avatarInitial(serverName)}
          icon={serverIcon}
          size={32}
          className="shrink-0 rounded-lg"
        />
      ) : isGroupDm ? (
        <span className="shrink-0">
          <GroupDmAvatar members={memberPreviews ?? []} size={32} />
        </span>
      ) : (
        <span className="shrink-0">
          <Avatar label={peerAvatar ?? avatarInitial(channelName)} seed={peerUserId ?? channelId} size={32} />
        </span>
      )}
      <span className="min-w-0 flex-1 overflow-hidden @max-[15rem]/inbox-card:hidden">
        <span className="flex min-w-0 items-center gap-1 text-sm font-semibold leading-snug text-foreground">
          {serverId && (
            <EntityIcon kind={channelKind} className={cn(entityIconClassName(channelKind), "text-muted-foreground")} />
          )}
          <span className="truncate" title={channelName}>{channelName}</span>
          {(serverId || isGroupDm) && authorName && (
            <>
              <span aria-hidden="true" className="shrink-0 text-xs font-normal text-muted-foreground">·</span>
              <span className="truncate text-xs font-normal text-muted-foreground" title={authorName}>
                {authorName}
              </span>
            </>
          )}
          {onOpen && (
            <ArrowUpRight
              aria-hidden="true"
              className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-hover/todo-source:translate-x-0.5 group-hover/todo-source:-translate-y-0.5 group-hover/todo-source:text-foreground motion-reduce:transition-none"
            />
          )}
        </span>
        <span className="flex min-w-0 items-center gap-1 text-xs font-normal leading-snug text-muted-foreground">
          {context && (
            <span className={cn("truncate", timestamp && "hidden @[22rem]/inbox-card:inline")} title={context}>
              {context}
            </span>
          )}
          {timestamp && (
            <>
              {context && <span aria-hidden="true" className="hidden shrink-0 @[22rem]/inbox-card:inline">·</span>}
              <span className="min-w-0 truncate" suppressHydrationWarning>{timestamp}</span>
            </>
          )}
        </span>
      </span>
    </InboxIdentityBadge>
  )
}

export function InboxUnreadIndicator({ count, fallbackCount = 0, partial = false, open, descriptionId, description, showOverflowCount = false }: {
  count: number
  partial?: boolean
  open: boolean
  descriptionId?: string
  description?: string
  showOverflowCount?: boolean
  fallbackCount?: number
}) {
  const total = count || fallbackCount
  const displayCount = useRetainedInboxCount(total)
  const overflow = displayCount > 99
  return (
    <>
      <span id={descriptionId} className="sr-only">
        {description ?? (
          count > 0
            ? community_shell_inbox_unread_sr_count({ count: `${count}${partial ? "+" : ""}` })
            : community_shell_inbox_no_unread_items()
        )}
      </span>
      <span className={`${styles.indicator} ${styles.motion}`} data-unread={total > 0 && !open} data-count={count} data-partial={partial} aria-hidden="true" data-slot="inbox-unread-indicator">
        <span className={`${styles.circle} ${styles.countMotion} tabular-nums`} data-slot="inbox-unread-circle">
          {overflow && showOverflowCount ? <span data-slot="inbox-unread-overflow-count">99+</span> : overflow || partial ? <InboxUnreadOverflowIcon /> : <NumberTicker value={displayCount} duration={220} />}
        </span>
        <span className={`${styles.icon} ${styles.iconMotion}`}><Inbox className="size-4.5" /></span>
      </span>
    </>
  )
}
