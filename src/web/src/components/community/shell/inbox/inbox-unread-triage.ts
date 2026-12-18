import { useSyncExternalStore } from "react"
import { formatCanonicalRef, formatHandle, isPresenceOnline } from "@alook/shared"
import { firstHealthyRuntimeId, normalizeRuntimes, type MachineSummary } from "@/lib/community/bots/machines"
import { readNavigationMemory, subscribeNavigationMemory, writeNavigationMemory } from "@/lib/community/navigation/navigation-memory"
import type { UnreadRowEntry } from "./inbox-unread-deck-entries"

export const INBOX_TRIAGE_MIN_UNREAD_CARDS = 8
export const INBOX_TRIAGE_ENTRY_KEY = "__inbox_triage__"
export const INBOX_TRIAGE_THREAD_TITLE = "Sort out my inbox"
const INBOX_TRIAGE_MAX_PROMPT_ENTRIES = 30
const INBOX_TRIAGE_MUTED_PREFIX = "community:inboxTriageMuted:"

const PROMPT_INSTRUCTION =
  "Put anything urgent or needing my reply or decision at the top, group the rest into a quick FYI summary, and keep clickable refs so I can jump straight in"
const PROMPT_FOOTER = "Don't mark anything read or send any replies until I confirm."

export type InboxTriageProps = {
  available: boolean
  pending?: boolean
  error?: string | null
  onAccept?: () => void
  onDismiss?: () => void
  onMute?: () => void
}

type KeyedLookup<V> = { get(key: string): V | undefined }

export type InboxTriagePromptContext = {
  servers?: KeyedLookup<{ name: string; discriminator?: string | null }>
  channels?: KeyedLookup<{ type?: string; name?: string | null; parentChannelId?: string | null; openerSeq?: number }>
  profiles?: KeyedLookup<{ name?: string | null; discriminator?: string | null }>
  readStates?: KeyedLookup<{ lastReadSeq?: number }>
  dms?: KeyedLookup<{ kind?: "dm" | "group_dm"; name?: string | null; userId?: string | null; discriminator?: string | null }>
}

const positiveSeq = (v: number | undefined): number | undefined =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined

function serverHandleOf(serverId: string | null | undefined, fallbackName: string, ctx?: InboxTriagePromptContext): string | null {
  if (!serverId) return null
  const server = ctx?.servers?.get(serverId)
  const name = server?.name || fallbackName
  return name && server?.discriminator ? formatHandle(name, server.discriminator) : null
}

const serverChannelRef = (serverHandle: string, channelType: string | undefined, name: string, seq?: number): string | null =>
  formatCanonicalRef({ type: channelType === "forum" ? "forum" : "text", serverHandle, name, seq })

function groupRef(groupId: string, isThread: boolean, channelId: string, ctx?: InboxTriagePromptContext, seq?: number): string | null {
  const rootSeq = isThread ? positiveSeq(ctx?.channels?.get(channelId)?.openerSeq) : undefined
  return rootSeq !== undefined
    ? formatCanonicalRef({ type: "thread", groupId, rootSeq, seq })
    : formatCanonicalRef({ type: "group_dm", groupId, seq: isThread ? undefined : seq })
}

const dmPeerRef = (name: string | null | undefined, disc: string | null | undefined, seq?: number): string | null =>
  name && disc ? formatCanonicalRef({ type: "dm", peerSegment: formatHandle(name, disc), seq }) : null

function formatDetails(
  parts: Array<string | null | undefined>,
  unreadCount?: number,
  channelId?: string,
  ctx?: InboxTriagePromptContext,
): string {
  const afterSeq = channelId ? positiveSeq(ctx?.readStates?.get(channelId)?.lastReadSeq) : undefined
  const filtered = [
    ...parts,
    typeof unreadCount === "number" && unreadCount > 0 ? `${unreadCount} unread` : null,
    afterSeq !== undefined ? `after #${afterSeq}` : null,
  ].filter((part): part is string => Boolean(part))
  return filtered.length > 0 ? ` (${filtered.join(", ")})` : ""
}

function formatEntryBullet(entry: UnreadRowEntry, ctx?: InboxTriagePromptContext): string {
  switch (entry.kind) {
    case "channel": {
      const serverHandle = serverHandleOf(entry.server.serverId, entry.server.serverName, ctx)
      const label = (serverHandle && serverChannelRef(serverHandle, entry.channel.type, entry.channel.channelName))
        || `${entry.server.serverName} / ${entry.channel.channelName}`
      return `- ${label}${formatDetails([], entry.channel.unreadCount, entry.channel.channelId, ctx)}`
    }
    case "child": {
      const serverHandle = serverHandleOf(entry.server.serverId, entry.server.serverName, ctx)
      const rootSeq = positiveSeq(entry.child.openerSeq ?? ctx?.channels?.get(entry.child.channelId)?.openerSeq)
      const ref = serverHandle && rootSeq !== undefined
        ? formatCanonicalRef({ type: "thread", serverHandle, parentName: entry.channel.channelName, rootSeq })
        : null
      const parentRef = !ref && serverHandle ? serverChannelRef(serverHandle, entry.channel.type, entry.channel.channelName) : null
      const label = ref ?? `${parentRef ?? `${entry.server.serverName} / ${entry.channel.channelName}`} — ${entry.child.channelName}`
      return `- ${label}${formatDetails([ref && entry.child.channelName ? `"${entry.child.channelName}"` : null], entry.child.unreadCount, entry.child.channelId, ctx)}`
    }
    case "dm": {
      const { dm } = entry
      const isGroupThread = dm.kind === "group_dm_thread" || Boolean(dm.parentChannelId)
      if (dm.kind === "group_dm" || isGroupThread) {
        const ref = groupRef(dm.parentChannelId ?? dm.channelId, isGroupThread, dm.channelId, ctx)
        const title = isGroupThread && dm.threadName ? `${dm.otherUserName} · ${dm.threadName}` : dm.otherUserName
        return `- ${ref ?? title}${formatDetails([title ? `"${title}"` : null], dm.unreadCount, dm.channelId, ctx)}`
      }
      const profile = ctx?.profiles?.get(dm.otherUserId)
      const peerName = profile?.name || dm.otherUserName
      const ref = dmPeerRef(peerName, profile?.discriminator || dm.otherUserDiscriminator)
      return `- ${ref ?? peerName}${formatDetails([], dm.unreadCount, dm.channelId, ctx)}`
    }
    case "todo": {
      const { todo } = entry
      const msgSeq = positiveSeq(todo.m.seq)
      const channelRow = ctx?.channels?.get(todo.channelId)
      let ref: string | null = null
      if (todo.serverId) {
        const serverHandle = serverHandleOf(todo.serverId, todo.server, ctx)
        const parentId = todo.parentChannelId ?? channelRow?.parentChannelId
        const parentRow = parentId ? ctx?.channels?.get(parentId) : undefined
        const rootSeq = parentId ? positiveSeq(channelRow?.openerSeq) : undefined
        if (serverHandle && parentRow?.name && rootSeq !== undefined) {
          ref = formatCanonicalRef({ type: "thread", serverHandle, parentName: parentRow.name, rootSeq, seq: msgSeq })
        } else if (serverHandle && !parentId) {
          ref = serverChannelRef(serverHandle, channelRow?.type, channelRow?.name || todo.channel, msgSeq)
        } else if (parentId && serverHandle && parentRow?.name) {
          const parentRef = serverChannelRef(serverHandle, parentRow.type, parentRow.name)
          if (parentRef) ref = `${parentRef} — ${todo.channel}`
        }
      } else {
        const peer = ctx?.dms?.get(todo.parentChannelId ?? todo.channelId)
        const isGroupThread = Boolean(todo.parentChannelId || channelRow?.type === "thread")
        if (isGroupThread || peer?.kind === "group_dm" || channelRow?.type === "group_dm") {
          ref = groupRef(todo.parentChannelId ?? todo.channelId, isGroupThread, todo.channelId, ctx, msgSeq)
        } else {
          const peerProfile = peer?.userId ? ctx?.profiles?.get(peer.userId) : undefined
          const authorProfile = todo.m.authorId ? ctx?.profiles?.get(todo.m.authorId) : undefined
          ref = dmPeerRef(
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
      return `- ${ref ?? workThread.title ?? "Workbench thread"}${formatDetails(
        [workThread.title ? `"${workThread.title}"` : null, workThread.needsInput ? "needs input" : null],
        workThread.unreadCount,
      )}`
    }
  }
}

export function buildInboxTriagePrompt(entries: readonly UnreadRowEntry[], ctx?: InboxTriagePromptContext): string {
  if (entries.length === 0) return `Sort out my unread Alook conversations. ${PROMPT_INSTRUCTION}. ${PROMPT_FOOTER}`
  const capped = entries.slice(0, INBOX_TRIAGE_MAX_PROMPT_ENTRIES)
  const lines = capped.map((entry) => formatEntryBullet(entry, ctx))
  if (entries.length > capped.length) lines.push(`- ...and ${entries.length - capped.length} more`)
  return `Sort out my unread Alook conversations listed below. ${PROMPT_INSTRUCTION}:\n\n${lines.join("\n")}\n\n${PROMPT_FOOTER}`
}

export const inboxTriageMutedKey = (accountId: string): string => `${INBOX_TRIAGE_MUTED_PREFIX}${accountId}`
export const isInboxTriageMuted = (accountId: string): boolean => !accountId || readNavigationMemory(inboxTriageMutedKey(accountId)) === "1"
export const muteInboxTriage = (accountId: string): void => { if (accountId) writeNavigationMemory(inboxTriageMutedKey(accountId), "1") }
export const useInboxTriageMuted = (accountId: string): boolean =>
  useSyncExternalStore(subscribeNavigationMemory, () => isInboxTriageMuted(accountId), () => true)

export function pickOnlineWorkMachine(machines: readonly MachineSummary[]): MachineSummary | null {
  let firstWithRuntime: MachineSummary | null = null
  let firstOnline: MachineSummary | null = null
  for (const machine of machines) {
    if (!isPresenceOnline(machine.status)) continue
    const runtimes = normalizeRuntimes(machine)
    if (firstHealthyRuntimeId(runtimes)) return machine
    if (!firstWithRuntime && runtimes.length > 0) firstWithRuntime = machine
    if (!firstOnline) firstOnline = machine
  }
  return firstWithRuntime ?? firstOnline
}
