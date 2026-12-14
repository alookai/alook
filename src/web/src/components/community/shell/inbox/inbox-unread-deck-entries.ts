import type {
  InboxTodo,
  UnreadChannel,
  UnreadChild,
  UnreadDm,
  UnreadServer,
  UnreadWorkThread,
} from "@/lib/community/models/inbox"

export type UnreadRowEntry =
  | { kind: "work_thread"; key: string; workThread: UnreadWorkThread }
  | { kind: "todo"; key: string; todo: InboxTodo }
  | { kind: "dm"; key: string; dm: UnreadDm }
  | { kind: "channel"; key: string; server: UnreadServer; channel: UnreadChannel }
  | { kind: "child"; key: string; server: UnreadServer; channel: UnreadChannel; child: UnreadChild }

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
  workThreads,
  todos,
  dms,
  servers,
  todosByChannel,
}: {
  workThreads: readonly UnreadWorkThread[]
  todos: readonly InboxTodo[]
  dms: readonly UnreadDm[]
  servers: readonly UnreadServer[]
  todosByChannel: ReadonlyMap<string, InboxTodo[]>
}): UnreadRowEntry[] {
  const entries: UnreadRowEntry[] = []
  for (const workThread of workThreads) {
    if (workThread.needsInput) {
      entries.push({ kind: "work_thread", key: `wt:${workThread.channelId}`, workThread })
    }
  }
  for (const todo of todos) {
    if (!todo.m.decisionCard) continue
    entries.push({ kind: "todo", key: todo.id, todo })
  }
  for (const workThread of workThreads) {
    if (!workThread.needsInput) {
      entries.push({ kind: "work_thread", key: `wt:${workThread.channelId}`, workThread })
    }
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
