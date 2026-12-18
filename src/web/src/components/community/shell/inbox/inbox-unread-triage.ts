import { useSyncExternalStore } from "react"
import { formatCanonicalRef, formatHandle, isPresenceOnline } from "@alook/shared"
import type { MachineSummary } from "@/lib/community/bots/machines"
import {
  readNavigationMemory,
  subscribeNavigationMemory,
  writeNavigationMemory,
} from "@/lib/community/navigation/navigation-memory"
import type { UnreadRowEntry } from "./inbox-unread-deck-entries"

export const INBOX_TRIAGE_MIN_UNREAD_CARDS = 8
export const INBOX_TRIAGE_ENTRY_KEY = "__inbox_triage__"
const INBOX_TRIAGE_MUTED_PREFIX = "community:inboxTriageMuted:"
export const INBOX_TRIAGE_THREAD_TITLE = "Sort out my inbox"
export const INBOX_TRIAGE_MAX_PROMPT_ENTRIES = 30

const PROMPT_HEADER =
  "Sort out my unread Alook conversations listed below. Put anything urgent or needing my reply or decision at the top, group the rest into a quick FYI summary, and keep clickable refs so I can jump straight in:"

const PROMPT_FOOTER =
  "Don't mark anything read or send any replies until I confirm."

const PROMPT_FALLBACK =
  "Sort out my unread Alook conversations. Put anything urgent or needing my reply or decision at the top, group the rest into a quick FYI summary, and keep clickable refs so I can jump straight in. Don't mark anything read or send any replies until I confirm."

export type InboxTriageProps = {
  available: boolean
  pending?: boolean
  error?: string | null
  onAccept?: () => void
  onDismiss?: () => void
  onMute?: () => void
}

type KeyedLookup<V> = {
  get(key: string): V | undefined
}

export type InboxTriagePromptContext = {
  servers?: KeyedLookup<{ name: string; discriminator?: string | null }>
  channels?: KeyedLookup<{
    type?: string
    name?: string | null
    parentChannelId?: string | null
    openerSeq?: number
  }>
  profiles?: KeyedLookup<{ name?: string | null; discriminator?: string | null }>
  readStates?: KeyedLookup<{ lastReadSeq?: number }>
  dms?: KeyedLookup<{
    kind?: "dm" | "group_dm"
    name?: string | null
    userId?: string | null
    discriminator?: string | null
  }>
}

function positiveSeq(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function serverHandleOf(
  serverId: string | null | undefined,
  fallbackName: string,
  context?: InboxTriagePromptContext,
): string | null {
  if (!serverId) return null
  const server = context?.servers?.get(serverId)
  const name = server?.name || fallbackName
  return name && server?.discriminator ? formatHandle(name, server.discriminator) : null
}

function formatGroupRef(
  groupId: string,
  isThread: boolean,
  channelId: string,
  context?: InboxTriagePromptContext,
  seq?: number,
): string | null {
  const rootSeq = isThread ? positiveSeq(context?.channels?.get(channelId)?.openerSeq) : undefined
  return rootSeq !== undefined
    ? formatCanonicalRef({ type: "thread", groupId, rootSeq, seq })
    : formatCanonicalRef({ type: "group_dm", groupId, seq })
}

function formatDmPeerRef(
  name: string | null | undefined,
  discriminator: string | null | undefined,
  seq?: number,
): string | null {
  if (!name || !discriminator) return null
  return formatCanonicalRef({ type: "dm", peerSegment: formatHandle(name, discriminator), seq })
}

function formatDetails(parts: Array<string | null | undefined>): string {
  const filtered = parts.filter((part): part is string => Boolean(part))
  return filtered.length > 0 ? ` (${filtered.join(", ")})` : ""
}

function unreadCountPart(count: number | undefined): string | null {
  return typeof count === "number" && count > 0 ? `${count} unread` : null
}

function afterSeqPart(channelId: string, context?: InboxTriagePromptContext): string | null {
  const seq = positiveSeq(context?.readStates?.get(channelId)?.lastReadSeq)
  return seq !== undefined ? `after #${seq}` : null
}

function formatEntryBullet(entry: UnreadRowEntry, context?: InboxTriagePromptContext): string {
  switch (entry.kind) {
    case "channel": {
      const serverHandle = serverHandleOf(entry.server.serverId, entry.server.serverName, context)
      const ref = serverHandle
        ? formatCanonicalRef({
            type: entry.channel.type === "forum" ? "forum" : "text",
            serverHandle,
            name: entry.channel.channelName,
          })
        : null
      const label = ref ?? `${entry.server.serverName} / ${entry.channel.channelName}`
      return `- ${label}${formatDetails([unreadCountPart(entry.channel.unreadCount), afterSeqPart(entry.channel.channelId, context)])}`
    }
    case "child": {
      const serverHandle = serverHandleOf(entry.server.serverId, entry.server.serverName, context)
      const rootSeq = positiveSeq(entry.child.openerSeq ?? context?.channels?.get(entry.child.channelId)?.openerSeq)
      const ref = serverHandle && rootSeq !== undefined
        ? formatCanonicalRef({ type: "thread", serverHandle, parentName: entry.channel.channelName, rootSeq })
        : null
      const parentRef = !ref && serverHandle
        ? formatCanonicalRef({
            type: entry.channel.type === "forum" ? "forum" : "text",
            serverHandle,
            name: entry.channel.channelName,
          })
        : null
      const label = ref ?? `${parentRef ?? `${entry.server.serverName} / ${entry.channel.channelName}`} — ${entry.child.channelName}`
      return `- ${label}${formatDetails([
        ref && entry.child.channelName ? `"${entry.child.channelName}"` : null,
        unreadCountPart(entry.child.unreadCount),
        afterSeqPart(entry.child.channelId, context),
      ])}`
    }
    case "dm": {
      const { dm } = entry
      const isGroupThread = dm.kind === "group_dm_thread" || Boolean(dm.parentChannelId)
      if (dm.kind === "group_dm" || isGroupThread) {
        const ref = formatGroupRef(dm.parentChannelId ?? dm.channelId, isGroupThread, dm.channelId, context)
        const title = isGroupThread && dm.threadName ? `${dm.otherUserName} · ${dm.threadName}` : dm.otherUserName
        return `- ${ref ?? title}${formatDetails([
          title ? `"${title}"` : null,
          unreadCountPart(dm.unreadCount),
          afterSeqPart(dm.channelId, context),
        ])}`
      }
      const profile = context?.profiles?.get(dm.otherUserId)
      const peerName = profile?.name || dm.otherUserName
      const ref = formatDmPeerRef(peerName, profile?.discriminator || dm.otherUserDiscriminator)
      return `- ${ref ?? peerName}${formatDetails([unreadCountPart(dm.unreadCount), afterSeqPart(dm.channelId, context)])}`
    }
    case "todo": {
      const { todo } = entry
      const msgSeq = positiveSeq(todo.m.seq)
      const channelRow = context?.channels?.get(todo.channelId)
      let ref: string | null = null
      if (todo.serverId) {
        const serverHandle = serverHandleOf(todo.serverId, todo.server, context)
        const parentId = todo.parentChannelId ?? channelRow?.parentChannelId
        const parentName = parentId ? context?.channels?.get(parentId)?.name : null
        const rootSeq = parentId ? positiveSeq(channelRow?.openerSeq) : undefined
        if (serverHandle && parentName && rootSeq !== undefined) {
          ref = formatCanonicalRef({ type: "thread", serverHandle, parentName, rootSeq, seq: msgSeq })
        } else if (serverHandle) {
          ref = formatCanonicalRef({
            type: channelRow?.type === "forum" ? "forum" : "text",
            serverHandle,
            name: channelRow?.name || todo.channel,
            seq: msgSeq,
          })
        }
      } else {
        const peer = context?.dms?.get(todo.parentChannelId ?? todo.channelId)
        const isGroupThread = Boolean(todo.parentChannelId || channelRow?.type === "thread")
        if (isGroupThread || peer?.kind === "group_dm" || channelRow?.type === "group_dm") {
          ref = formatGroupRef(todo.parentChannelId ?? todo.channelId, isGroupThread, todo.channelId, context, msgSeq)
        } else {
          const peerProfile = peer?.userId ? context?.profiles?.get(peer.userId) : undefined
          const authorProfile = todo.m.authorId ? context?.profiles?.get(todo.m.authorId) : undefined
          ref = formatDmPeerRef(
            peerProfile?.name || peer?.name || authorProfile?.name || todo.channel,
            peerProfile?.discriminator || peer?.discriminator || authorProfile?.discriminator,
            msgSeq,
          )
        }
      }
      return `- ${ref ?? (todo.serverId ? `${todo.server} / ${todo.channel}` : todo.channel)} (decision card)`
    }
    case "work_thread": {
      const { workThread } = entry
      const ref = formatCanonicalRef({ type: "work_thread", workThreadId: workThread.channelId })
      return `- ${ref ?? workThread.title ?? "Workbench thread"}${formatDetails([
        workThread.title ? `"${workThread.title}"` : null,
        workThread.needsInput ? "needs input" : null,
        unreadCountPart(workThread.unreadCount),
      ])}`
    }
  }
}

export function buildInboxTriagePrompt(
  entries: readonly UnreadRowEntry[],
  context?: InboxTriagePromptContext,
): string {
  if (entries.length === 0) return PROMPT_FALLBACK
  const capped = entries.slice(0, INBOX_TRIAGE_MAX_PROMPT_ENTRIES)
  const lines = capped.map((entry) => formatEntryBullet(entry, context))
  const overflow = entries.length - capped.length
  if (overflow > 0) lines.push(`- ...and ${overflow} more`)
  return `${PROMPT_HEADER}\n\n${lines.join("\n")}\n\n${PROMPT_FOOTER}`
}

export function inboxTriageMutedKey(accountId: string): string {
  return `${INBOX_TRIAGE_MUTED_PREFIX}${accountId}`
}

export function isInboxTriageMuted(accountId: string): boolean {
  if (!accountId) return true
  return readNavigationMemory(inboxTriageMutedKey(accountId)) === "1"
}

export function muteInboxTriage(accountId: string): void {
  if (!accountId) return
  writeNavigationMemory(inboxTriageMutedKey(accountId), "1")
}

export function useInboxTriageMuted(accountId: string): boolean {
  return useSyncExternalStore(
    subscribeNavigationMemory,
    () => isInboxTriageMuted(accountId),
    () => true,
  )
}

export function pickOnlineWorkMachine(machines: readonly MachineSummary[]): MachineSummary | null {
  let firstOnline: MachineSummary | null = null
  for (const machine of machines) {
    if (!isPresenceOnline(machine.status)) continue
    const hasRuntime = machine.availableRuntimes?.some((entry) => entry.id.length > 0)
    if (hasRuntime) return machine
    if (!firstOnline) firstOnline = machine
  }
  return firstOnline
}
