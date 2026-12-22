import { dateKey } from "../format-time"
import { isApprovalCardMessage, type Msg, type RenderMsg } from "../models/message"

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
  revealMessageId?: string | null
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

type ChainOutputItem = MessageFlatItem | MessageChainFoldFlatItem

type FoldBuildContext = {
  groupWindowMs: number
  rowVerticalPaddingPx: number
  groupedRowPaddingPx: number
  toRenderMsg: (message: Msg, grouped: boolean, hideReplyPreview?: boolean) => RenderMsg
}

const MIN_FOLDED_STEPS = 2
const FOLD_BOTTOM_PADDING_PX = 4
const MAX_PARTICIPANTS = 3

/**
 * Iterative path-compressed O(N) root resolver across ALL messages (no 400-message cap),
 * mapping each message participating in a `replyTo` chain to its canonical root ID.
 */
function resolveRootByMessageId(messages: readonly Msg[]): Map<string, string> {
  const parentById = new Map<string, string>()
  for (const m of messages) {
    if (m.replyTo?.id && m.replyTo.id !== m.id) parentById.set(m.id, m.replyTo.id)
  }
  const rootById = new Map<string, string>()
  for (const startId of parentById.keys()) {
    const path: string[] = []
    const visited = new Set<string>()
    let cur: string | undefined = startId
    while (cur && !rootById.has(cur) && !visited.has(cur)) {
      visited.add(cur)
      path.push(cur)
      const parent = parentById.get(cur)
      if (!parent) break
      cur = parent
    }
    const root = (cur && rootById.get(cur)) ?? cur ?? startId
    for (const id of path) rootById.set(id, root)
    if (!rootById.has(root)) rootById.set(root, root)
  }
  return rootById
}

function withinWindow(prev: MessageFlatItem, next: MessageFlatItem, windowMs: number): boolean {
  const prevMs = prev.m.createdAt ? Date.parse(prev.m.createdAt) : NaN
  const nextMs = next.m.createdAt ? Date.parse(next.m.createdAt) : NaN
  return Number.isFinite(prevMs) && Number.isFinite(nextMs) && nextMs - prevMs >= 0 && nextMs - prevMs < windowMs
}

function collectParticipants(steps: readonly MessageFlatItem[]): MessageChainParticipant[] {
  const out: MessageChainParticipant[] = []
  const seen = new Set<string>()
  for (const step of steps) {
    const id = step.m.authorId
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push({ id, name: step.m.authorName ?? "Bot", avatar: step.m.authorAvatar ?? null })
    if (out.length >= MAX_PARTICIPANTS) break
  }
  return out
}

function isBotMessageItem(item: { kind: string }, botAuthorIds: ReadonlySet<string>): item is MessageFlatItem {
  if (item.kind !== "message") return false
  const m = (item as MessageFlatItem).m
  return m.type === "chat"
    && Boolean(m.authorId && botAuthorIds.has(m.authorId))
    && !m.deletedAt && !m.failed && !m.botMemoryUpdate && !m.botError && !m.workTurn && !isApprovalCardMessage(m)
}

function isFoldableStep(
  m: Msg,
  unfoldableIds?: ReadonlySet<string>,
  newDividerBefore?: string,
  allowReplyTo = false,
): boolean {
  if (m.type !== "chat" || m.deletedAt || m.failed || m.seq === undefined) return false
  if (m.id === newDividerBefore || m.mentionType === "everyone" || unfoldableIds?.has(m.id)) return false
  if ((!allowReplyTo && m.replyTo) || m.thread) return false
  if (m.decisionCard || m.approval || isApprovalCardMessage(m) || m.botError || m.botMemoryUpdate || m.workTurn || m.forwarded) return false
  return !(m.attachments?.length || m.embeds?.length || m.pages?.length || m.reactions?.length)
}

function resolveReplyTarget(
  firstStep: MessageFlatItem,
  messageById: ReadonlyMap<string, Msg>,
  rootMessage: Msg | undefined,
): MessageChainReplyTarget | undefined {
  const fallback = firstStep.m.replyTo
  const target = (fallback?.id ? messageById.get(fallback.id) : undefined) ?? rootMessage
  if (target) {
    return {
      id: target.id,
      ...(target.authorId ? { authorId: target.authorId } : {}),
      authorName: target.authorName ?? "Unknown",
      authorAvatar: target.authorAvatar ?? null,
      text: target.deletedAt ? "Original message was deleted" : (target.content ?? "").replace(/\s+/g, " ").trim(),
      ...(target.deletedAt ? { deleted: true } : {}),
    }
  }
  if (!fallback) return undefined
  return {
    id: fallback.id,
    ...(fallback.authorId ? { authorId: fallback.authorId } : {}),
    authorName: fallback.authorName,
    text: fallback.deleted ? "Original message was deleted" : fallback.text,
    ...(fallback.deleted ? { deleted: true } : {}),
  }
}

function emitFoldSegment<TItem extends ChainOutputItem>(
  output: TItem[],
  foldedSteps: readonly MessageFlatItem[],
  anchor: MessageFlatItem,
  replyTo: MessageChainReplyTarget | undefined,
  hideReplyPreview: boolean,
  expandedGroups: ReadonlySet<string> | undefined,
  revealMessageId: string | null | undefined,
  ctx: FoldBuildContext,
): void {
  const groupId = foldedSteps[0]!.m.id
  const memberIds = foldedSteps.map((step) => step.m.id)
  const expanded = foldedSteps.some(
    (step) => Boolean(expandedGroups?.has(step.m.id)) || step.m.id === revealMessageId,
  )

  output.push({
    kind: "message_chain_fold",
    key: `message-chain-fold:${groupId}`,
    groupId,
    count: foldedSteps.length,
    expanded,
    memberIds,
    hiddenMessageIds: memberIds,
    participants: collectParticipants(foldedSteps),
    ...(replyTo ? { replyTo } : {}),
    paddingTop: foldedSteps[0]!.paddingTop,
    paddingBottom: FOLD_BOTTOM_PADDING_PX,
  } as TItem)

  if (!expanded) {
    // Always render collapsed conclusion with an avatar (`grouped: false`) so the
    // fold connector never terminates in an empty avatarless gutter.
    output.push({
      ...anchor,
      m: ctx.toRenderMsg(anchor.m, false, hideReplyPreview),
      paddingTop: ctx.groupedRowPaddingPx,
    } as TItem)
    return
  }

  let prevStep: MessageFlatItem | null = null
  for (let i = 0; i < foldedSteps.length; i += 1) {
    const step = foldedSteps[i]!
    const isFirst = i === 0
    const isLast = i === foldedSteps.length - 1
    const grouped = hideReplyPreview
      ? prevStep !== null && Boolean(prevStep.m.authorId && prevStep.m.authorId === step.m.authorId) && withinWindow(prevStep, step, ctx.groupWindowMs)
      : step.m.grouped
    const chainRole: MessageChainRole = isFirst && !grouped ? "step-first" : isLast ? "step-last" : "step-middle"
    output.push({
      ...step,
      m: hideReplyPreview ? ctx.toRenderMsg(step.m, grouped, true) : step.m,
      chainRole,
      paddingTop: isFirst ? ctx.groupedRowPaddingPx : hideReplyPreview ? (grouped ? ctx.groupedRowPaddingPx : ctx.rowVerticalPaddingPx) : step.paddingTop,
      paddingBottom: hideReplyPreview || isLast ? ctx.groupedRowPaddingPx : step.paddingBottom,
    } as TItem)
    prevStep = step
  }

  const anchorGrouped = hideReplyPreview
    ? prevStep !== null && Boolean(prevStep.m.authorId && prevStep.m.authorId === anchor.m.authorId) && withinWindow(prevStep, anchor, ctx.groupWindowMs)
    : anchor.m.grouped
  output.push({
    ...anchor,
    m: hideReplyPreview ? ctx.toRenderMsg(anchor.m, anchorGrouped, true) : anchor.m,
    paddingTop: ctx.groupedRowPaddingPx,
  } as TItem)
}

export function foldMergeableMessageChains<TItem extends { kind: string }>(
  messages: readonly Msg[],
  items: TItem[],
  options: MessageChainFoldOptions | undefined,
  unfoldableIds: ReadonlySet<string> | undefined,
  newDividerBefore: string | undefined,
  ctx: FoldBuildContext,
): TItem[] {
  const botAuthorIds = options?.enabled ? options.botAuthorIds : undefined
  if (!botAuthorIds || botAuthorIds.size === 0) return items

  const rootById = resolveRootByMessageId(messages)
  const messageById = new Map<string, Msg>()
  const humanRepliedTargetIds = new Set<string>()
  const replyRefCount = new Map<string, number>()
  for (const m of messages) {
    messageById.set(m.id, m)
    const targetId = m.replyTo?.id
    if (!targetId) continue
    replyRefCount.set(targetId, (replyRefCount.get(targetId) ?? 0) + 1)
    if (!(m.authorId && botAuthorIds.has(m.authorId))) humanRepliedTargetIds.add(targetId)
  }

  const expandedGroups = options?.expandedGroups
  const revealMessageId = options?.revealMessageId
  const output: TItem[] = []
  let i = 0

  while (i < items.length) {
    const item = items[i]!
    if (!isBotMessageItem(item, botAuthorIds)) {
      output.push(item)
      i += 1
      continue
    }

    const rootId = rootById.get(item.m.id)

    // Case A: Contiguous chronological burst within a replyTo chain (excluding the rootId opener).
    if (rootId && item.m.id !== rootId) {
      const burstDay = dateKey(item.m.createdAt)
      const rootMessage = messageById.get(rootId)
      let run: MessageFlatItem[] = []

      const emitIfFoldable = (steps: readonly MessageFlatItem[], anchor: MessageFlatItem) => {
        if (steps.length >= MIN_FOLDED_STEPS) {
          emitFoldSegment(output as unknown as ChainOutputItem[], steps, anchor, resolveReplyTarget(steps[0]!, messageById, rootMessage), true, expandedGroups, revealMessageId, ctx)
        } else {
          for (const step of steps) output.push(step as unknown as TItem)
          output.push(anchor as unknown as TItem)
        }
      }

      while (i < items.length) {
        const cur = items[i]!
        if (!isBotMessageItem(cur, botAuthorIds) || rootById.get(cur.m.id) !== rootId || cur.m.id === rootId) break
        const curDay = dateKey(cur.m.createdAt)
        if (burstDay && curDay && curDay !== burstDay) break

        const isAnchor = humanRepliedTargetIds.has(cur.m.id)
          || (replyRefCount.get(cur.m.id) ?? 0) >= 2
          || !isFoldableStep(cur.m, unfoldableIds, newDividerBefore, true)

        if (isAnchor) {
          emitIfFoldable(run, cur)
          run = []
          i += 1
          continue
        }
        run.push(cur)
        i += 1
      }
      if (run.length > MIN_FOLDED_STEPS) {
        emitIfFoldable(run.slice(0, -1), run[run.length - 1]!)
      } else {
        for (const step of run) output.push(step as unknown as TItem)
      }
      continue
    }

    // Case B: Contiguous un-replied Bot streak fallback (excluding replyTo root openers).
    if (!rootId && !item.m.replyTo) {
      const streak: MessageFlatItem[] = [item]
      i += 1
      while (i < items.length) {
        const next = items[i]!
        if (!isBotMessageItem(next, botAuthorIds) || next.m.replyTo || rootById.has(next.m.id)) break
        const prev = streak[streak.length - 1]!
        if (!withinWindow(prev, next, ctx.groupWindowMs) || dateKey(prev.m.createdAt) !== dateKey(next.m.createdAt)) break
        streak.push(next)
        i += 1
      }
      let cursor = 0
      while (cursor < streak.length) {
        if (!isFoldableStep(streak[cursor]!.m, unfoldableIds, newDividerBefore)) {
          output.push(streak[cursor]! as unknown as TItem)
          cursor += 1
          continue
        }
        let end = cursor
        while (end < streak.length && isFoldableStep(streak[end]!.m, unfoldableIds, newDividerBefore)) end += 1
        const anchorIndex = end < streak.length ? end : end - 1
        if (anchorIndex - cursor >= MIN_FOLDED_STEPS) {
          emitFoldSegment(output as unknown as ChainOutputItem[], streak.slice(cursor, anchorIndex), streak[anchorIndex]!, undefined, false, expandedGroups, revealMessageId, ctx)
        } else {
          for (let k = cursor; k <= anchorIndex; k += 1) output.push(streak[k]! as unknown as TItem)
        }
        cursor = anchorIndex + 1
      }
      continue
    }

    output.push(item as unknown as TItem)
    i += 1
  }

  return output
}
