import { dateKey, formatDateLabel } from "../format-time"
import { isApprovalCardMessage, type Msg, type RenderMsg } from "../models/message"
import type { PrivateEventItem } from "../private-events"
import {
  foldMergeableMessageChains,
  type MessageChainFoldOptions,
  type MessageChainParticipant,
  type MessageChainReplyTarget,
  type MessageChainRole,
} from "./message-chain-fold"

export type { MessageChainFoldOptions, MessageChainParticipant, MessageChainReplyTarget }

function messageDisplayKey(message: Msg, viewerUserId?: string | null): string {
  const nonce = message.clientNonce
  if (!viewerUserId || message.authorId !== viewerUserId || !nonce || nonce.startsWith("srv:")) return `msg:id:${message.id}`
  return `msg:client:${JSON.stringify([message.authorId, nonce])}`
}

const MESSAGE_GROUP_WINDOW_MS = 7 * 60 * 1000
export const MESSAGE_ROW_VERTICAL_PADDING_PX = 8
const MESSAGE_GROUPED_ROW_PADDING_PX = MESSAGE_ROW_VERTICAL_PADDING_PX / 2
const PRIVATE_EVENT_ROW_PADDING_PX = 2
const PRIVATE_EVENT_FOLD_THRESHOLD = 4
const PRIVATE_EVENT_VISIBLE_TAIL = 2
const BOT_ERROR_FOLD_THRESHOLD = 2
const BOT_ERROR_FOLD_BOTTOM_PADDING_PX = 2

const renderMsgCache = new WeakMap<Msg, {
  groupedTrue?: RenderMsg
  groupedFalse?: RenderMsg
  groupedTrueNoReply?: RenderMsg
  groupedFalseNoReply?: RenderMsg
}>()

function toRenderMsg(message: Msg, grouped: boolean, hideReplyPreview = false): RenderMsg {
  let entry = renderMsgCache.get(message)
  if (!entry) {
    entry = {}
    renderMsgCache.set(message, entry)
  }
  if (hideReplyPreview && message.replyTo) {
    if (grouped) {
      if (!entry.groupedTrueNoReply) entry.groupedTrueNoReply = { ...message, grouped: true, replyTo: undefined }
      return entry.groupedTrueNoReply
    }
    if (!entry.groupedFalseNoReply) entry.groupedFalseNoReply = { ...message, grouped: false, replyTo: undefined }
    return entry.groupedFalseNoReply
  }
  if (grouped) {
    if (!entry.groupedTrue) entry.groupedTrue = { ...message, grouped: true }
    return entry.groupedTrue
  }
  if (!entry.groupedFalse) entry.groupedFalse = { ...message, grouped: false }
  return entry.groupedFalse
}

export type LeadingItemState = "hidden" | "loading" | "hero"

export type FlatItem = {
  kind: "message"
  m: RenderMsg
  key: string
  chainRole?: MessageChainRole
  hasBotTask?: boolean
  paddingTop?: number
  paddingBottom?: number
} | {
  kind: "leading"
  key: string
  hidden?: boolean
  leadingState?: LeadingItemState
} | {
  kind: "trailing"
  key: string
} | {
  kind: "divider"
  key: string
  messageId: string
  dateLabel?: string
  newDivider?: boolean
} | {
  kind: "private_event"
  key: string
  event: PrivateEventItem
  paddingTop?: number
  paddingBottom?: number
} | {
  kind: "private_event_fold"
  key: string
  groupId: string
  memberGroupIds?: readonly string[]
  count: number
  expanded: boolean
  paddingTop?: number
  paddingBottom?: number
} | {
  kind: "bot_error_fold"
  key: string
  groupId: string
  count: number
  expanded: boolean
  collapseAll?: boolean
  memberIds: readonly string[]
  hiddenMessageIds: readonly string[]
  dateRangeLabel?: string
  paddingTop?: number
  paddingBottom?: number
} | {
  kind: "message_chain_fold"
  key: string
  groupId: string
  count: number
  expanded: boolean
  memberIds: readonly string[]
  hiddenMessageIds: readonly string[]
  participants: readonly MessageChainParticipant[]
  replyTo?: MessageChainReplyTarget
  paddingTop?: number
  paddingBottom?: number
}

export type FirstMessageGrouping = Readonly<{
  key: string
  grouped: boolean
}>

export function stabilizeFirstRowGrouping(
  items: FlatItem[],
  previousFirst: FirstMessageGrouping | null,
  newDividerBefore?: string,
): { items: FlatItem[]; firstMessageGrouping: FirstMessageGrouping | null } {
  const firstIndex = items.findIndex((item) => item.kind === "message")
  if (firstIndex === -1) return { items, firstMessageGrouping: null }
  const firstItem = items[firstIndex]!
  if (firstItem.kind !== "message") return { items, firstMessageGrouping: null }
  const eligible =
    firstItem.m.type === "chat"
    && !firstItem.m.botMemoryUpdate
    && !firstItem.m.replyTo
    && firstItem.m.id !== newDividerBefore
  if (
    eligible
    && previousFirst
    && previousFirst.key === firstItem.key
    && !previousFirst.grouped
    && firstItem.m.grouped
  ) {
    const stabilized = items.slice()
    stabilized[firstIndex] = {
      ...firstItem,
      m: toRenderMsg(firstItem.m, false),
    }
    return { items: stabilized, firstMessageGrouping: previousFirst }
  }
  return {
    items,
    firstMessageGrouping: { key: firstItem.key, grouped: firstItem.m.grouped },
  }
}

type PrivateEventFlatItem = Extract<FlatItem, { kind: "private_event" }>
type MutedEventFlatItem = PrivateEventFlatItem | Extract<FlatItem, { kind: "message" }>

function isSamePrivateEvent(left: PrivateEventItem, right: PrivateEventItem): boolean {
  return left.eventKind === right.eventKind
    && (left.provider ?? "") === (right.provider ?? "")
    && left.source === right.source
    && left.summary === right.summary
}

function flushMutedEventRun(
  items: FlatItem[],
  run: MutedEventFlatItem[],
  expandedPrivateEventGroups?: ReadonlySet<string>,
  disablePrivateEventFolding = false,
) {
  if (run.length === 0) return
  if (disablePrivateEventFolding || run.length < PRIVATE_EVENT_FOLD_THRESHOLD) {
    items.push(...run)
    run.length = 0
    return
  }
  const first = run[0]!
  const groupId = first.kind === "private_event" ? first.event.id : `sys:${first.m.id}`
  const memberGroupIds = run.map((item) => (item.kind === "private_event" ? item.event.id : `sys:${item.m.id}`))
  const hiddenCount = run.length - PRIVATE_EVENT_VISIBLE_TAIL
  const expanded = Boolean(memberGroupIds.some((id) => expandedPrivateEventGroups?.has(id)))
  items.push({
    kind: "private_event_fold",
    key: `private-event-fold:${groupId}`,
    groupId,
    memberGroupIds,
    count: hiddenCount,
    expanded,
    paddingTop: first.paddingTop,
    paddingBottom: PRIVATE_EVENT_ROW_PADDING_PX,
  })
  if (expanded) {
    items.push({ ...first, paddingTop: PRIVATE_EVENT_ROW_PADDING_PX }, ...run.slice(1))
  } else {
    const tailStart = run[hiddenCount]!
    items.push({ ...tailStart, paddingTop: PRIVATE_EVENT_ROW_PADDING_PX }, ...run.slice(hiddenCount + 1))
  }
  run.length = 0
}

function parseTimestamp(value: string | undefined): number {
  if (!value) return NaN
  return Date.parse(value)
}

function selectWindowPrivateEvents(
  messages: readonly Msg[],
  privateEvents: readonly PrivateEventItem[] | undefined,
  hasMoreOlder: boolean,
  hasMoreNewer: boolean,
): PrivateEventItem[] {
  if (!privateEvents?.length) return []
  if (messages.length === 0 && (hasMoreOlder || hasMoreNewer)) return []

  let minMs = -Infinity
  let maxMs = Infinity
  if (messages.length > 0) {
    if (hasMoreOlder) {
      const firstMs = parseTimestamp(messages[0]?.createdAt)
      if (Number.isFinite(firstMs)) minMs = firstMs
    }
    if (hasMoreNewer) {
      const lastMs = parseTimestamp(messages[messages.length - 1]?.createdAt)
      if (Number.isFinite(lastMs)) maxMs = lastMs
    }
  }

  return privateEvents
    .filter((event) => {
      const ms = parseTimestamp(event.createdAt)
      return Number.isFinite(ms) && ms >= minMs && ms <= maxMs
    })
    .sort((left, right) => {
      const diff = parseTimestamp(left.createdAt) - parseTimestamp(right.createdAt)
      return diff !== 0 ? diff : left.id.localeCompare(right.id)
    })
}

function isFoldableBotErrorMessage(
  message: Msg,
  unfoldableMessageIds?: ReadonlySet<string>,
): boolean {
  if (message.type !== "chat" || !message.botError) return false
  if (unfoldableMessageIds?.has(message.id)) return false
  if (message.replyTo || message.thread) return false
  if (message.reactions?.length || message.attachments?.length || message.embeds?.length || message.pages?.length) return false
  if (message.decisionCard || message.approval || message.botCreation || message.serverSetup || message.botTrigger || message.emailSendApproval) return false
  return true
}

function botErrorRunKey(message: Msg): string {
  return message.botError?.botId || message.authorId || message.authorName || ""
}

function formatBotErrorFoldDateRange(messages: readonly Msg[], anchorDay: string): string | undefined {
  let firstDay = ""
  let firstCreatedAt: string | undefined
  let lastDay = ""
  let lastCreatedAt: string | undefined
  for (const msg of messages) {
    const day = dateKey(msg.createdAt)
    if (!day || !msg.createdAt) continue
    if (!firstDay) {
      firstDay = day
      firstCreatedAt = msg.createdAt
    }
    lastDay = day
    lastCreatedAt = msg.createdAt
  }
  if (!firstDay || !firstCreatedAt || !lastCreatedAt) return undefined
  if (firstDay === anchorDay && lastDay === anchorDay) return undefined
  const firstLabel = formatDateLabel(firstCreatedAt)
  if (firstDay === lastDay) return firstLabel
  const lastLabel = formatDateLabel(lastCreatedAt)
  return firstLabel === lastLabel ? firstLabel : `${firstLabel} – ${lastLabel}`
}

export function flattenMessageItems(
  messages: Msg[],
  newDividerBefore: string | undefined,
  hasMoreOlder = false,
  showNewerLoading = false,
  showLeading: boolean | LeadingItemState = true,
  viewerUserId?: string | null,
  expandedPrivateEventGroups?: ReadonlySet<string>,
  privateEvents?: readonly PrivateEventItem[],
  hasMoreNewer = false,
  expandedBotErrorGroups?: ReadonlySet<string>,
  unfoldableMessageIds?: ReadonlySet<string>,
  disablePrivateEventFolding = false,
  messageChainFold?: MessageChainFoldOptions,
  botTaskMessageIds?: ReadonlySet<string>,
): FlatItem[] {
  const scopedEvents = selectWindowPrivateEvents(messages, privateEvents, hasMoreOlder, hasMoreNewer)
  const items: FlatItem[] = []
  const mutedEventRun: MutedEventFlatItem[] = []
  const botErrorRun: Msg[] = []
  if (messages.length > 0 || scopedEvents.length > 0) {
    const leadingState: LeadingItemState = showLeading === true
      ? "hero"
      : showLeading === false
        ? "hidden"
        : showLeading
    items.push({
      kind: "leading",
      key: "rail:leading",
      ...(leadingState === "hidden" ? { hidden: true } : {}),
      leadingState,
    })
  }

  let prevChat: Msg | null = null
  let prevChatEffectiveMs = NaN
  let prevDate = ""
  let emittedPrivateSincePrevChat = false
  let seenFirstMessage = false
  let eventIndex = 0

  const emitMessage = (
    m: Msg,
    options?: {
      forceUngrouped?: boolean
      skipNewDivider?: boolean
      paddingTopOverride?: number
    },
  ) => {
    const msgMs = parseTimestamp(m.createdAt)
    const curDate = dateKey(m.createdAt)
    const isOptimistic = m.seq === undefined
    const prevMs = isOptimistic
      ? prevChatEffectiveMs
      : parseTimestamp(prevChat?.createdAt)
    const rawElapsed = Number.isFinite(prevMs) && Number.isFinite(msgMs)
      ? msgMs - prevMs
      : NaN
    const isBackwardOptimistic = isOptimistic && Number.isFinite(rawElapsed) && rawElapsed < 0
    const effectiveDate = isBackwardOptimistic && prevDate ? prevDate : curDate
    const showDateDivider = !!(effectiveDate && effectiveDate !== prevDate)
    const isNewDivider = !options?.skipNewDivider && m.id === newDividerBefore
    const isPendingWindowFirst = !options?.forceUngrouped && !seenFirstMessage && hasMoreOlder && m.type === "chat" && !m.workTurn && !isApprovalCardMessage(m) && !m.replyTo && !isNewDivider && !emittedPrivateSincePrevChat
    const elapsed = isBackwardOptimistic ? 0 : rawElapsed
    const joinsPrevious = !options?.forceUngrouped && !!(prevChat && !emittedPrivateSincePrevChat && prevChat.type === "chat" && m.type === "chat"
      && !prevChat.botMemoryUpdate && !m.botMemoryUpdate
      && !prevChat.workTurn && !m.workTurn
      && !isApprovalCardMessage(prevChat) && !isApprovalCardMessage(m)
      && !prevChat.replyTo && !m.replyTo && !showDateDivider && !isNewDivider && m.authorId && prevChat.authorId === m.authorId
      && elapsed >= 0 && elapsed < MESSAGE_GROUP_WINDOW_MS)
    const grouped = isPendingWindowFirst || joinsPrevious

    const previousItem = items.at(-1)
    if (joinsPrevious && previousItem?.kind === "message") previousItem.paddingBottom = MESSAGE_GROUPED_ROW_PADDING_PX
    if (showDateDivider || isNewDivider) {
      items.push({
        kind: "divider",
        key: isNewDivider ? `new:${messageDisplayKey(m, viewerUserId)}` : `date:${messageDisplayKey(m, viewerUserId)}`,
        messageId: m.id,
        ...(showDateDivider ? { dateLabel: formatDateLabel(m.createdAt!) } : {}),
        ...(isNewDivider ? { newDivider: true } : {}),
      })
    }
    items.push({
      kind: "message",
      m: toRenderMsg(m, grouped),
      key: messageDisplayKey(m, viewerUserId),
      ...(botTaskMessageIds?.has(m.id) ? { hasBotTask: true } : {}),
      paddingTop: options?.paddingTopOverride !== undefined
        ? options.paddingTopOverride
        : joinsPrevious
          ? MESSAGE_GROUPED_ROW_PADDING_PX
          : MESSAGE_ROW_VERTICAL_PADDING_PX,
      paddingBottom: MESSAGE_ROW_VERTICAL_PADDING_PX,
    })
    seenFirstMessage = true
    prevChat = m
    prevChatEffectiveMs = isBackwardOptimistic ? prevChatEffectiveMs : msgMs
    if (effectiveDate) prevDate = effectiveDate
    emittedPrivateSincePrevChat = false
  }

  const flushBotErrorRun = (collapseAll = false) => {
    if (botErrorRun.length === 0) return
    if (botErrorRun.length < BOT_ERROR_FOLD_THRESHOLD) {
      emitMessage(botErrorRun[0]!)
      botErrorRun.length = 0
      return
    }
    const first = botErrorRun[0]!
    const latest = botErrorRun[botErrorRun.length - 1]!
    const foldedMessages = collapseAll ? botErrorRun.slice() : botErrorRun.slice(0, -1)
    const memberIds = botErrorRun.map((msg) => msg.id)
    const groupId = first.id
    const expanded = botErrorRun.some((msg) => Boolean(expandedBotErrorGroups?.has(msg.id)))
    const hiddenMessageIds = foldedMessages.map((msg) => msg.id)
    const firstDate = dateKey(first.createdAt)
    const latestDate = dateKey(latest.createdAt)
    const sameDayRun = firstDate === latestDate
    const dateRangeLabel = collapseAll
      ? formatBotErrorFoldDateRange(foldedMessages, sameDayRun && firstDate ? firstDate : prevDate)
      : formatBotErrorFoldDateRange(foldedMessages, latestDate)
    const startsWithNewDivider = first.id === newDividerBefore

    if (expanded) {
      if (startsWithNewDivider) {
        const showDateOnNew = !!(firstDate && firstDate !== prevDate)
        items.push({
          kind: "divider",
          key: `new:${messageDisplayKey(first, viewerUserId)}`,
          messageId: first.id,
          ...(showDateOnNew ? { dateLabel: formatDateLabel(first.createdAt!) } : {}),
          newDivider: true,
        })
        if (showDateOnNew) prevDate = firstDate
      } else if (sameDayRun && firstDate && firstDate !== prevDate) {
        items.push({
          kind: "divider",
          key: `date:${messageDisplayKey(first, viewerUserId)}`,
          messageId: first.id,
          dateLabel: formatDateLabel(first.createdAt!),
        })
        prevDate = firstDate
      }
      items.push({
        kind: "bot_error_fold",
        key: `bot-error-fold:${groupId}`,
        groupId,
        count: foldedMessages.length,
        expanded: true,
        ...(collapseAll ? { collapseAll: true } : {}),
        memberIds,
        hiddenMessageIds,
        ...(dateRangeLabel ? { dateRangeLabel } : {}),
        paddingTop: MESSAGE_ROW_VERTICAL_PADDING_PX,
        paddingBottom: BOT_ERROR_FOLD_BOTTOM_PADDING_PX,
      })
      prevChat = null
      for (let i = 0; i < botErrorRun.length; i += 1) {
        const entry = botErrorRun[i]!
        emitMessage(entry, {
          forceUngrouped: i === 0,
          skipNewDivider: startsWithNewDivider && i === 0,
          ...(i === 0 ? { paddingTopOverride: MESSAGE_GROUPED_ROW_PADDING_PX } : {}),
        })
      }
      botErrorRun.length = 0
      return
    }

    if (collapseAll) {
      if (sameDayRun && firstDate && firstDate !== prevDate) {
        items.push({
          kind: "divider",
          key: `date:${messageDisplayKey(first, viewerUserId)}`,
          messageId: first.id,
          dateLabel: formatDateLabel(first.createdAt!),
        })
        prevDate = firstDate
      }
      items.push({
        kind: "bot_error_fold",
        key: `bot-error-fold:${groupId}`,
        groupId,
        count: foldedMessages.length,
        expanded: false,
        collapseAll: true,
        memberIds,
        hiddenMessageIds,
        ...(dateRangeLabel ? { dateRangeLabel } : {}),
        paddingTop: MESSAGE_ROW_VERTICAL_PADDING_PX,
        paddingBottom: MESSAGE_ROW_VERTICAL_PADDING_PX,
      })
      prevChat = null
      if (latestDate) prevDate = latestDate
      seenFirstMessage = true
      emittedPrivateSincePrevChat = false
      botErrorRun.length = 0
      return
    }

    if (startsWithNewDivider) {
      const showDateOnNew = !!(sameDayRun && latestDate && latestDate !== prevDate)
      items.push({
        kind: "divider",
        key: `new:${messageDisplayKey(first, viewerUserId)}`,
        messageId: first.id,
        ...(showDateOnNew ? { dateLabel: formatDateLabel(latest.createdAt!) } : {}),
        newDivider: true,
      })
      if (showDateOnNew) prevDate = latestDate
    } else if (sameDayRun && latestDate && latestDate !== prevDate) {
      items.push({
        kind: "divider",
        key: `date:${messageDisplayKey(latest, viewerUserId)}`,
        messageId: latest.id,
        dateLabel: formatDateLabel(latest.createdAt!),
      })
      prevDate = latestDate
    }

    const latestShowsDateDivider = !!(latestDate && latestDate !== prevDate)
    items.push({
      kind: "bot_error_fold",
      key: `bot-error-fold:${groupId}`,
      groupId,
      count: foldedMessages.length,
      expanded: false,
      memberIds,
      hiddenMessageIds,
      ...(dateRangeLabel ? { dateRangeLabel } : {}),
      paddingTop: MESSAGE_ROW_VERTICAL_PADDING_PX,
      paddingBottom: latestShowsDateDivider
        ? MESSAGE_ROW_VERTICAL_PADDING_PX
        : BOT_ERROR_FOLD_BOTTOM_PADDING_PX,
    })
    prevChat = null
    emitMessage(latest, {
      forceUngrouped: true,
      skipNewDivider: true,
      ...(latestShowsDateDivider ? {} : { paddingTopOverride: MESSAGE_GROUPED_ROW_PADDING_PX }),
    })
    botErrorRun.length = 0
  }

  const pushPrivateEvent = (event: PrivateEventItem) => {
    flushBotErrorRun()
    const curDate = dateKey(event.createdAt)
    const showDateDivider = !!(curDate && curDate !== prevDate)
    const joinsRun = mutedEventRun.length > 0 && !showDateDivider
    if (!joinsRun) {
      flushMutedEventRun(items, mutedEventRun, expandedPrivateEventGroups, disablePrivateEventFolding)
    }
    if (showDateDivider) {
      items.push({
        kind: "divider",
        key: `date:pe:${event.id}`,
        messageId: `pe:${event.id}`,
        dateLabel: formatDateLabel(event.createdAt),
      })
    }
    if (joinsRun && mutedEventRun.length > 0) {
      const lastIndex = mutedEventRun.length - 1
      const previous = mutedEventRun[lastIndex]!
      if (previous.kind === "private_event" && isSamePrivateEvent(previous.event, event)) {
        const previousCount = previous.event.repeatCount ?? 1
        const addedCount = event.repeatCount ?? 1
        mutedEventRun[lastIndex] = {
          ...previous,
          event: {
            ...previous.event,
            createdAt: event.createdAt,
            repeatCount: previousCount + addedCount,
          },
        }
        if (curDate) prevDate = curDate
        emittedPrivateSincePrevChat = true
        return
      }
      previous.paddingBottom = PRIVATE_EVENT_ROW_PADDING_PX
    }
    mutedEventRun.push({
      kind: "private_event",
      key: `pe:${event.id}`,
      event,
      paddingTop: joinsRun
        ? PRIVATE_EVENT_ROW_PADDING_PX
        : showDateDivider
          ? MESSAGE_ROW_VERTICAL_PADDING_PX
          : MESSAGE_GROUPED_ROW_PADDING_PX,
      paddingBottom: MESSAGE_GROUPED_ROW_PADDING_PX,
    })
    if (curDate) prevDate = curDate
    emittedPrivateSincePrevChat = true
  }

  for (const m of messages) {
    const msgMs = parseTimestamp(m.createdAt)
    while (
      eventIndex < scopedEvents.length
      && Number.isFinite(msgMs)
      && parseTimestamp(scopedEvents[eventIndex]!.createdAt) <= msgMs
    ) {
      pushPrivateEvent(scopedEvents[eventIndex]!)
      eventIndex += 1
    }

    if (m.deletedAt && !m.thread) {
      continue
    }

    if (m.deletedAt && m.thread) {
      flushMutedEventRun(items, mutedEventRun, expandedPrivateEventGroups, disablePrivateEventFolding)
      flushBotErrorRun(m.id === newDividerBefore)
      emitMessage(m, { forceUngrouped: true })
      prevChat = null
      continue
    }

    if (m.type === "system" || m.botMemoryUpdate) {
      flushBotErrorRun(m.id === newDividerBefore)
      const curDate = dateKey(m.createdAt)
      const isOptimistic = m.seq === undefined
      const prevMs = isOptimistic
        ? prevChatEffectiveMs
        : parseTimestamp(prevChat?.createdAt)
      const rawElapsed = Number.isFinite(prevMs) && Number.isFinite(msgMs)
        ? msgMs - prevMs
        : NaN
      const isBackwardOptimistic = isOptimistic && Number.isFinite(rawElapsed) && rawElapsed < 0
      const effectiveDate = isBackwardOptimistic && prevDate ? prevDate : curDate
      const showDateDivider = !!(effectiveDate && effectiveDate !== prevDate)
      const isNewDivider = m.id === newDividerBefore
      const joinsRun = mutedEventRun.length > 0 && !showDateDivider && !isNewDivider
      if (!joinsRun) {
        flushMutedEventRun(items, mutedEventRun, expandedPrivateEventGroups, disablePrivateEventFolding)
      }
      if (showDateDivider || isNewDivider) {
        items.push({
          kind: "divider",
          key: isNewDivider ? `new:${messageDisplayKey(m, viewerUserId)}` : `date:${messageDisplayKey(m, viewerUserId)}`,
          messageId: m.id,
          ...(showDateDivider ? { dateLabel: formatDateLabel(m.createdAt!) } : {}),
          ...(isNewDivider ? { newDivider: true } : {}),
        })
      }
      if (joinsRun && mutedEventRun.length > 0) {
        mutedEventRun[mutedEventRun.length - 1]!.paddingBottom = PRIVATE_EVENT_ROW_PADDING_PX
      }
      mutedEventRun.push({
        kind: "message",
        m: toRenderMsg(m, false),
        key: messageDisplayKey(m, viewerUserId),
        paddingTop: joinsRun
          ? PRIVATE_EVENT_ROW_PADDING_PX
          : (showDateDivider || isNewDivider)
            ? MESSAGE_ROW_VERTICAL_PADDING_PX
            : MESSAGE_GROUPED_ROW_PADDING_PX,
        paddingBottom: MESSAGE_GROUPED_ROW_PADDING_PX,
      })
      seenFirstMessage = true
      prevChat = m
      prevChatEffectiveMs = isBackwardOptimistic ? prevChatEffectiveMs : msgMs
      if (effectiveDate) prevDate = effectiveDate
      emittedPrivateSincePrevChat = false
      continue
    }

    flushMutedEventRun(items, mutedEventRun, expandedPrivateEventGroups, disablePrivateEventFolding)

    if (isFoldableBotErrorMessage(m, unfoldableMessageIds)) {
      const joinsErrorRun = botErrorRun.length > 0
        && m.id !== newDividerBefore
        && botErrorRunKey(botErrorRun[0]!) === botErrorRunKey(m)
      if (!joinsErrorRun) {
        flushBotErrorRun(m.id === newDividerBefore)
      }
      botErrorRun.push(m)
      continue
    }

    flushBotErrorRun(m.id === newDividerBefore)
    emitMessage(m)
  }

  flushBotErrorRun()

  while (eventIndex < scopedEvents.length) {
    pushPrivateEvent(scopedEvents[eventIndex]!)
    eventIndex += 1
  }
  flushMutedEventRun(items, mutedEventRun, expandedPrivateEventGroups, disablePrivateEventFolding)

  if ((messages.length > 0 || scopedEvents.length > 0) && showNewerLoading) {
    items.push({ kind: "trailing", key: "rail:trailing" })
  }
  return foldMergeableMessageChains(messages, items, messageChainFold, unfoldableMessageIds, newDividerBefore, {
    groupWindowMs: MESSAGE_GROUP_WINDOW_MS,
    rowVerticalPaddingPx: MESSAGE_ROW_VERTICAL_PADDING_PX,
    groupedRowPaddingPx: MESSAGE_GROUPED_ROW_PADDING_PX,
    toRenderMsg,
  })
}

export function computeBelowCount(items: FlatItem[], lastVisibleIndex: number): number {
  let count = 0
  for (let i = Math.max(0, lastVisibleIndex + 1); i < items.length; i += 1) {
    const item = items[i]!
    if (item.kind === "message") count += 1
    else if ((item.kind === "bot_error_fold" || item.kind === "message_chain_fold") && !item.expanded) count += item.count
  }
  return count
}
