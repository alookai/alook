import { dateKey } from "../format-time"
import { isApprovalCardMessage, type Msg, type RenderMsg } from "../models/message"
import { buildMessageTimeline } from "./message-timeline"

export type MessageChainRole = "step-first" | "step-middle" | "step-last"

export type MessageChainParticipant = {
  id: string
  name: string
  avatar?: string | null
}

export type MessageChainReplyTarget = {
  id: string
  authorId?: string
  authorName: string
  authorAvatar?: string | null
  text: string
  deleted?: boolean
}

export type MessageChainFoldOptions = {
  enabled: boolean
  botAuthorIds?: ReadonlySet<string>
  expandedGroups?: ReadonlySet<string>
}

type MessageFlatItem = {
  kind: "message"
  m: RenderMsg
  key: string
  chainRole?: MessageChainRole
  paddingTop?: number
  paddingBottom?: number
}

type MessageChainFoldFlatItem = {
  kind: "message_chain_fold"
  key: string
  groupId: string
  count: number
  expanded: boolean
  memberIds: string[]
  hiddenMessageIds: string[]
  participants: MessageChainParticipant[]
  replyTo?: MessageChainReplyTarget
  paddingTop?: number
  paddingBottom?: number
}

const MESSAGE_CHAIN_MIN_FOLDED_STEPS = 2
const MESSAGE_CHAIN_FOLD_BOTTOM_PADDING_PX = 4
const MESSAGE_CHAIN_MAX_PARTICIPANTS = 3

type ChainOutputItem = MessageFlatItem | MessageChainFoldFlatItem

type FoldBuildContext = {
  groupWindowMs: number
  rowVerticalPaddingPx: number
  groupedRowPaddingPx: number
  toRenderMsg: (message: Msg, grouped: boolean, hideReplyPreview?: boolean) => RenderMsg
}

function parseTimestamp(value: string | undefined): number {
  return value ? Date.parse(value) : NaN
}

function collectChainParticipants(steps: readonly MessageFlatItem[]): MessageChainParticipant[] {
  const participants: MessageChainParticipant[] = []
  const seen = new Set<string>()
  for (const step of steps) {
    const id = step.m.authorId
    if (!id || seen.has(id)) continue
    seen.add(id)
    participants.push({
      id,
      name: step.m.authorName ?? "Bot",
      avatar: step.m.authorAvatar ?? null,
    })
    if (participants.length >= MESSAGE_CHAIN_MAX_PARTICIPANTS) break
  }
  return participants
}

function isBotMessageItem(item: { kind: string }, botAuthorIds: ReadonlySet<string>): item is MessageFlatItem {
  if (item.kind !== "message") return false
  const m = (item as MessageFlatItem).m
  return m.type === "chat"
    && Boolean(m.authorId && botAuthorIds.has(m.authorId))
    && !m.deletedAt
    && !m.failed
    && !m.botMemoryUpdate
    && !m.botError
    && !m.workTurn
    && !isApprovalCardMessage(m)
}

function withinWindow(prev: MessageFlatItem, next: MessageFlatItem, windowMs: number): boolean {
  const prevMs = parseTimestamp(prev.m.createdAt)
  const nextMs = parseTimestamp(next.m.createdAt)
  if (!Number.isFinite(prevMs) || !Number.isFinite(nextMs)) return false
  const elapsed = nextMs - prevMs
  return elapsed >= 0 && elapsed < windowMs
}

function isFoldableChainStepMessage(
  message: Msg,
  unfoldableMessageIds?: ReadonlySet<string>,
  newDividerBefore?: string,
  allowReplyTo = false,
): boolean {
  if (message.type !== "chat") return false
  if (message.deletedAt || message.failed || message.seq === undefined) return false
  if (message.id === newDividerBefore || message.mentionType === "everyone") return false
  if (unfoldableMessageIds?.has(message.id)) return false
  if ((!allowReplyTo && message.replyTo) || message.thread) return false
  if (
    message.decisionCard
    || message.approval
    || isApprovalCardMessage(message)
    || message.botError
    || message.botMemoryUpdate
    || message.workTurn
    || message.forwarded
  ) return false
  if (
    message.attachments?.length
    || message.embeds?.length
    || message.pages?.length
    || message.reactions?.length
  ) return false
  return true
}

function buildChainReplyTarget(
  targetMessage: Msg | undefined,
  fallbackReply: Msg["replyTo"] | undefined,
): MessageChainReplyTarget | undefined {
  if (targetMessage) {
    return {
      id: targetMessage.id,
      ...(targetMessage.authorId ? { authorId: targetMessage.authorId } : {}),
      authorName: targetMessage.authorName ?? "Unknown",
      authorAvatar: targetMessage.authorAvatar ?? null,
      text: targetMessage.deletedAt
        ? "Original message was deleted"
        : (targetMessage.content ?? "").replace(/\s+/g, " ").trim(),
      ...(targetMessage.deletedAt ? { deleted: true } : {}),
    }
  }
  if (!fallbackReply) return undefined
  return {
    id: fallbackReply.id,
    ...(fallbackReply.authorId ? { authorId: fallbackReply.authorId } : {}),
    authorName: fallbackReply.authorName,
    text: fallbackReply.deleted ? "Original message was deleted" : fallbackReply.text,
    ...(fallbackReply.deleted ? { deleted: true } : {}),
  }
}

function pushChainFoldRow<TItem extends ChainOutputItem>(
  output: TItem[],
  foldedSteps: readonly MessageFlatItem[],
  expanded: boolean,
  paddingTop: number | undefined,
  replyTo?: MessageChainReplyTarget,
): void {
  const groupId = foldedSteps[0]!.m.id
  const memberIds = foldedSteps.map((step) => step.m.id)
  output.push({
    kind: "message_chain_fold",
    key: `message-chain-fold:${groupId}`,
    groupId,
    count: foldedSteps.length,
    expanded,
    memberIds,
    hiddenMessageIds: memberIds,
    participants: collectChainParticipants(foldedSteps),
    ...(replyTo ? { replyTo } : {}),
    paddingTop,
    paddingBottom: MESSAGE_CHAIN_FOLD_BOTTOM_PADDING_PX,
  } as TItem)
}

function emitReplySegment<TItem extends ChainOutputItem>(
  output: TItem[],
  foldedSteps: readonly MessageFlatItem[],
  anchor: MessageFlatItem,
  replyTo: MessageChainReplyTarget | undefined,
  expandedGroups: ReadonlySet<string> | undefined,
  ctx: FoldBuildContext,
): void {
  const expanded = foldedSteps.some((step) => Boolean(expandedGroups?.has(step.m.id)))
  pushChainFoldRow(output, foldedSteps, expanded, foldedSteps[0]!.paddingTop, replyTo)

  if (!expanded) {
    output.push({
      ...anchor,
      m: ctx.toRenderMsg(anchor.m, false, true),
      paddingTop: ctx.groupedRowPaddingPx,
    } as TItem)
    return
  }

  let prevStep: MessageFlatItem | null = null
  for (let i = 0; i < foldedSteps.length; i += 1) {
    const step = foldedSteps[i]!
    const isFirst = i === 0
    const isLast = i === foldedSteps.length - 1
    const grouped = prevStep !== null
      && Boolean(prevStep.m.authorId && prevStep.m.authorId === step.m.authorId)
      && withinWindow(prevStep, step, ctx.groupWindowMs)
    const chainRole: MessageChainRole = isFirst ? "step-first" : isLast ? "step-last" : "step-middle"
    output.push({
      ...step,
      m: ctx.toRenderMsg(step.m, grouped, true),
      chainRole,
      paddingTop: isFirst || grouped ? ctx.groupedRowPaddingPx : ctx.rowVerticalPaddingPx,
      paddingBottom: ctx.groupedRowPaddingPx,
    } as TItem)
    prevStep = step
  }
  const anchorGrouped = prevStep !== null
    && Boolean(prevStep.m.authorId && prevStep.m.authorId === anchor.m.authorId)
    && withinWindow(prevStep, anchor, ctx.groupWindowMs)
  output.push({
    ...anchor,
    m: ctx.toRenderMsg(anchor.m, anchorGrouped, true),
    paddingTop: ctx.groupedRowPaddingPx,
  } as TItem)
}

function emitStreakRun<TItem extends ChainOutputItem>(
  output: TItem[],
  run: readonly MessageFlatItem[],
  expandedGroups: ReadonlySet<string> | undefined,
  unfoldableMessageIds: ReadonlySet<string> | undefined,
  newDividerBefore: string | undefined,
  ctx: FoldBuildContext,
): void {
  if (run.length <= MESSAGE_CHAIN_MIN_FOLDED_STEPS) {
    for (const item of run) output.push(item as TItem)
    return
  }
  let cursor = 0
  while (cursor < run.length) {
    if (!isFoldableChainStepMessage(run[cursor]!.m, unfoldableMessageIds, newDividerBefore)) {
      output.push(run[cursor]! as TItem)
      cursor += 1
      continue
    }
    let end = cursor
    while (end < run.length && isFoldableChainStepMessage(run[end]!.m, unfoldableMessageIds, newDividerBefore)) {
      end += 1
    }
    const anchorIndex = end < run.length ? end : end - 1
    if (anchorIndex - cursor < MESSAGE_CHAIN_MIN_FOLDED_STEPS) {
      for (let i = cursor; i <= anchorIndex; i += 1) output.push(run[i]! as TItem)
      cursor = anchorIndex + 1
      continue
    }
    const foldedSteps = run.slice(cursor, anchorIndex)
    const anchor = run[anchorIndex]!
    const firstStep = foldedSteps[0]!
    const expanded = foldedSteps.some((step) => Boolean(expandedGroups?.has(step.m.id)))
    pushChainFoldRow(output, foldedSteps, expanded, firstStep.paddingTop)

    if (expanded) {
      for (let i = 0; i < foldedSteps.length; i += 1) {
        const step = foldedSteps[i]!
        const isFirst = i === 0
        const isLast = i === foldedSteps.length - 1
        const chainRole: MessageChainRole = isFirst && !step.m.grouped
          ? "step-first"
          : isLast
            ? "step-last"
            : "step-middle"
        output.push({
          ...step,
          chainRole,
          paddingTop: isFirst ? ctx.groupedRowPaddingPx : step.paddingTop,
          paddingBottom: isLast ? ctx.groupedRowPaddingPx : step.paddingBottom,
        } as TItem)
      }
      output.push({ ...anchor, paddingTop: ctx.groupedRowPaddingPx } as TItem)
    } else {
      const preserveGrouped = firstStep.m.grouped && firstStep.m.authorId === anchor.m.authorId
      output.push({
        ...anchor,
        m: preserveGrouped ? anchor.m : ctx.toRenderMsg(anchor.m, false),
        paddingTop: ctx.groupedRowPaddingPx,
      } as TItem)
    }
    cursor = anchorIndex + 1
  }
}

export function foldMergeableMessageChains<TItem extends { kind: string }>(
  messages: readonly Msg[],
  items: TItem[],
  options: MessageChainFoldOptions | undefined,
  unfoldableMessageIds: ReadonlySet<string> | undefined,
  newDividerBefore: string | undefined,
  ctx: FoldBuildContext,
): TItem[] {
  const botAuthorIds = options?.enabled ? options.botAuthorIds : undefined
  if (!botAuthorIds || botAuthorIds.size === 0) return items

  const { rootByMessageId } = buildMessageTimeline(messages)
  const messageById = new Map<string, Msg>()
  const humanRepliedTargetIds = new Set<string>()
  const replyRefCount = new Map<string, number>()
  for (const message of messages) {
    messageById.set(message.id, message)
    const targetId = message.replyTo?.id
    if (!targetId) continue
    replyRefCount.set(targetId, (replyRefCount.get(targetId) ?? 0) + 1)
    const isBot = Boolean(message.authorId && botAuthorIds.has(message.authorId))
    if (!isBot) humanRepliedTargetIds.add(targetId)
  }

  const expandedGroups = options?.expandedGroups
  const output: TItem[] = []
  let i = 0

  // Strictly single-pass chronological scan: EVERY fold group is a contiguous slice
  // `[start .. end]` immediately followed by its visible carrier at `end + 1`.
  // Zero messages are ever reordered or relocated across other messages.
  while (i < items.length) {
    const item = items[i]!
    if (!isBotMessageItem(item, botAuthorIds)) {
      output.push(item)
      i += 1
      continue
    }

    const rootId = rootByMessageId.get(item.m.id)

    // Case A: Contiguous chronological burst within a replyTo chain (excluding the rootId opener itself).
    if (rootId && item.m.id !== rootId) {
      const burstDay = dateKey(item.m.createdAt)
      const rootMessage = messageById.get(rootId)
      let run: MessageFlatItem[] = []

      const flushTrailingRun = () => {
        if (run.length > MESSAGE_CHAIN_MIN_FOLDED_STEPS) {
          const foldedSteps = run.slice(0, -1)
          const anchor = run[run.length - 1]!
          const firstReply = foldedSteps[0]!.m.replyTo
          const targetMessage = (firstReply?.id ? messageById.get(firstReply.id) : undefined) ?? rootMessage
          emitReplySegment(output as unknown as ChainOutputItem[], foldedSteps, anchor, buildChainReplyTarget(targetMessage, firstReply), expandedGroups, ctx)
        } else {
          for (const step of run) output.push(step as unknown as TItem)
        }
        run = []
      }

      while (i < items.length) {
        const current = items[i]!
        if (!isBotMessageItem(current, botAuthorIds)) break
        if (rootByMessageId.get(current.m.id) !== rootId || current.m.id === rootId) break
        const currentDay = dateKey(current.m.createdAt)
        if (burstDay && currentDay && currentDay !== burstDay) break

        const isSegmentAnchor = humanRepliedTargetIds.has(current.m.id)
          || (replyRefCount.get(current.m.id) ?? 0) >= 2
          || !isFoldableChainStepMessage(current.m, unfoldableMessageIds, newDividerBefore, true)

        if (isSegmentAnchor) {
          if (run.length >= MESSAGE_CHAIN_MIN_FOLDED_STEPS) {
            const firstReply = run[0]!.m.replyTo
            const targetMessage = (firstReply?.id ? messageById.get(firstReply.id) : undefined) ?? rootMessage
            emitReplySegment(output as unknown as ChainOutputItem[], run, current, buildChainReplyTarget(targetMessage, firstReply), expandedGroups, ctx)
          } else {
            for (const step of run) output.push(step as unknown as TItem)
            output.push(current as unknown as TItem)
          }
          run = []
          i += 1
          continue
        }

        run.push(current)
        i += 1
      }
      flushTrailingRun()
      continue
    }

    // Case B: Contiguous un-replied Bot streak fallback (excluding replyTo root openers).
    if (!rootId && !item.m.replyTo) {
      const streak: MessageFlatItem[] = [item]
      i += 1
      while (i < items.length) {
        const next = items[i]!
        if (!isBotMessageItem(next, botAuthorIds)) break
        if (next.m.replyTo || rootByMessageId.has(next.m.id)) break
        const prev = streak[streak.length - 1]!
        if (!withinWindow(prev, next, ctx.groupWindowMs)) break
        if (dateKey(prev.m.createdAt) !== dateKey(next.m.createdAt)) break
        streak.push(next)
        i += 1
      }
      emitStreakRun(output as unknown as ChainOutputItem[], streak, expandedGroups, unfoldableMessageIds, newDividerBefore, ctx)
      continue
    }

    // Bot-initiated replyTo root opener (`item.m.id === rootId`) or standalone item: stays visible in place.
    output.push(item as unknown as TItem)
    i += 1
  }

  return output
}
