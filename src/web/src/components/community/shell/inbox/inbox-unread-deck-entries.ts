import type {
  InboxTodo,
  InboxUnreadMessagesInput,
  Marked,
  Mention,
  UnreadChannel,
  UnreadChild,
  UnreadDm,
  UnreadServer,
} from "@/lib/community/models/inbox"

export type UnreadRowEntry =
  | { kind: "todo"; key: string; todo: InboxTodo }
  | { kind: "dm"; key: string; dm: UnreadDm }
  | { kind: "channel"; key: string; server: UnreadServer; channel: UnreadChannel }
  | { kind: "child"; key: string; server: UnreadServer; channel: UnreadChannel; child: UnreadChild }

export type UnreadDeckEntry = UnreadRowEntry

export function unreadEntryChannelId(entry: UnreadDeckEntry): string {
  switch (entry.kind) {
    case "dm": return entry.dm.channelId
    case "channel": return entry.channel.channelId
    case "child": return entry.child.channelId
    case "todo": return entry.todo.channelId
  }
}

export function resolveMarkableUnreadTarget(
  entry: UnreadDeckEntry | null | undefined,
): { channelId: string; throughSeq: number } | null {
  if (!entry) return null
  if (entry.kind === "dm") return { channelId: entry.dm.channelId, throughSeq: entry.dm.lastUnreadSeq ?? 0 }
  if (entry.kind === "channel") return { channelId: entry.channel.channelId, throughSeq: entry.channel.lastUnreadSeq ?? 0 }
  if (entry.kind === "child") return { channelId: entry.child.channelId, throughSeq: entry.child.lastUnreadSeq ?? 0 }
  return null
}

export function groupInboxMentionsByChannel(mentions: readonly Mention[]): Map<string, Mention[]> {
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
}

export function groupInboxTodos(todos: readonly InboxTodo[]): {
  todosByMessageId: Map<string, InboxTodo>
  todosByChannel: Map<string, InboxTodo[]>
} {
  const todosByMessageId = new Map<string, InboxTodo>()
  const todosByChannel = new Map<string, InboxTodo[]>()
  for (const todo of todos) {
    if (!todo.m.decisionCard) continue
    todosByMessageId.set(todo.messageId, todo)
    let list = todosByChannel.get(todo.channelId)
    if (!list) {
      list = []
      todosByChannel.set(todo.channelId, list)
    }
    list.push(todo)
  }
  return { todosByMessageId, todosByChannel }
}

function isChannelCoveredOnlyByTodos(
  todosByChannel: ReadonlyMap<string, InboxTodo[]>,
  channelId: string,
  unreadCount: number | undefined,
  lastUnreadSeq: number | undefined,
): boolean {
  const channelTodos = todosByChannel.get(channelId)
  if (!channelTodos || channelTodos.length === 0) return false
  if (unreadCount === undefined || unreadCount <= 0 || unreadCount > channelTodos.length) return false
  if (lastUnreadSeq === undefined) return false
  return channelTodos.some((todo) => todo.m.seq === lastUnreadSeq)
}

export function buildInboxUnreadEntries({
  todos,
  dms,
  servers,
  todosByChannel,
}: {
  todos: readonly InboxTodo[]
  dms: readonly UnreadDm[]
  servers: readonly UnreadServer[]
  todosByChannel: ReadonlyMap<string, InboxTodo[]>
}): UnreadRowEntry[] {
  const entries: UnreadRowEntry[] = []
  for (const todo of todos) {
    if (!todo.m.decisionCard) continue
    entries.push({ kind: "todo", key: todo.id, todo })
  }
  for (const dm of dms) {
    if (isChannelCoveredOnlyByTodos(todosByChannel, dm.channelId, dm.unreadCount, dm.lastUnreadSeq)) continue
    entries.push({ kind: "dm", key: `dm:${dm.channelId}`, dm })
  }
  for (const server of servers) {
    for (const channel of server.channels) {
      const directVisible = channel.hasDirectUnread !== false
        && !isChannelCoveredOnlyByTodos(todosByChannel, channel.channelId, channel.unreadCount, channel.lastUnreadSeq)
      const visibleChildren = channel.children.filter(
        (child) => !isChannelCoveredOnlyByTodos(todosByChannel, child.channelId, child.unreadCount, child.lastUnreadSeq),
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
}

export function selectInboxWarmupTargets(
  input: Omit<Parameters<typeof buildInboxUnreadEntries>[0], "todosByChannel">,
  limit = 2,
): Array<{ channelId: string; throughSeq: number; serverId?: string }> {
  const out: Array<{ channelId: string; throughSeq: number; serverId?: string }> = []
  const { todosByChannel } = groupInboxTodos(input.todos)
  for (const entry of buildInboxUnreadEntries({ ...input, todosByChannel })) {
    if (out.length >= limit) break
    const item = entry.kind === "dm"
      ? entry.dm
      : entry.kind === "channel" && entry.channel.type !== "forum"
        ? entry.channel
        : entry.kind === "child"
          ? entry.child
          : null
    if (!item || item.mentionsOnly || !item.lastUnreadSeq) continue
    out.push({
      channelId: item.channelId,
      throughSeq: item.lastUnreadSeq,
      ...("server" in entry ? { serverId: entry.server.serverId } : {}),
    })
  }
  return out
}

export function buildForumUnreadOpeners(
  server: UnreadServer,
  channel: UnreadChannel,
  onOpenThread: (server: UnreadServer, parent: UnreadChannel, child: UnreadChild) => void,
): Pick<InboxUnreadMessagesInput, "openForumPosts" | "onOpenForumPost"> {
  return {
    openForumPosts: channel.forumOpeners?.length
      ? new Map(channel.forumOpeners.map((opener) => [
          opener.openerMessageId,
          () => onOpenThread(server, channel, opener),
        ]))
      : undefined,
    onOpenForumPost: channel.type === "forum"
      ? (post) => onOpenThread(server, channel, {
          channelId: post.channelId,
          channelName: post.channelName,
          type: "thread",
          lastMessageAt: post.lastMessageAt,
          mentionCount: 0,
          parentChannelId: channel.channelId,
          openerMessageId: post.openerMessageId,
          ...(post.openerSeq === undefined ? {} : { openerSeq: post.openerSeq }),
          openerUnread: post.openerSeq !== undefined,
        })
      : undefined,
  }
}

export function collectInboxChannelIds({
  unreads,
  unreadDms,
  mentions,
  todos,
  marked,
}: {
  unreads: readonly UnreadServer[]
  unreadDms: readonly UnreadDm[]
  mentions: readonly Mention[]
  todos: readonly InboxTodo[]
  marked: readonly Marked[]
}): string[] {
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
}

const EMPTY_UNREADS: readonly UnreadServer[] = []
const EMPTY_UNREAD_DMS: readonly UnreadDm[] = []
const EMPTY_MENTIONS: readonly Mention[] = []
const EMPTY_TODOS: readonly InboxTodo[] = []
const EMPTY_MARKED: readonly Marked[] = []
const EMPTY_FRIEND_REQUESTS: ReadonlyArray<{ row: { userId?: string | null } }> = []
const EMPTY_STRING_ARRAY: string[] = []

export function collectInboxTabChannelIds(
  tab: "unreads" | "pinned" | "marked",
  input: Parameters<typeof collectInboxChannelIds>[0],
): string[] {
  if (tab === "unreads") return collectInboxChannelIds({ ...input, marked: EMPTY_MARKED })
  if (tab === "marked") {
    return collectInboxChannelIds({
      unreads: EMPTY_UNREADS,
      unreadDms: EMPTY_UNREAD_DMS,
      mentions: EMPTY_MENTIONS,
      todos: EMPTY_TODOS,
      marked: input.marked,
    })
  }
  return EMPTY_STRING_ARRAY
}

export function collectInboxTabProfileIds(
  tab: "unreads" | "pinned" | "marked",
  input: Parameters<typeof collectInboxProfileIds>[0],
): string[] {
  if (tab === "unreads") return collectInboxProfileIds({ ...input, marked: EMPTY_MARKED })
  if (tab === "marked") {
    return collectInboxProfileIds({
      friendRequests: EMPTY_FRIEND_REQUESTS,
      unreadDms: EMPTY_UNREAD_DMS,
      mentions: EMPTY_MENTIONS,
      todos: EMPTY_TODOS,
      marked: input.marked,
    })
  }
  return EMPTY_STRING_ARRAY
}

export function collectInboxProfileIds({
  friendRequests,
  unreadDms,
  mentions,
  todos,
  marked,
}: {
  friendRequests: ReadonlyArray<{ row: { userId?: string | null } }>
  unreadDms: readonly UnreadDm[]
  mentions: readonly Mention[]
  todos: readonly InboxTodo[]
  marked: readonly Marked[]
}): string[] {
  const ids = new Set<string>()
  for (const req of friendRequests) if (req.row.userId) ids.add(req.row.userId)
  for (const dm of unreadDms) if (dm.otherUserId) ids.add(dm.otherUserId)
  for (const mention of mentions) if (mention.m.authorId) ids.add(mention.m.authorId)
  for (const todo of todos) if (todo.m.authorId) ids.add(todo.m.authorId)
  for (const item of marked) if (item.m.authorId) ids.add(item.m.authorId)
  return [...ids]
}
