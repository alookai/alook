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
  return !(m.attachments?.length || m.pages?.length)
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

type PlannedFold = {
  groupId: string
  steps: readonly MessageFlatItem[]
  anchor: MessageFlatItem
  replyTo?: MessageChainReplyTarget
  hideReplyPreview: boolean
}

function emitFoldSegment<TItem extends ChainOutputItem>(
  output: TItem[],
  plan: PlannedFold,
  expanded: boolean,
  ctx: FoldBuildContext,
): void {
  const { groupId, steps: foldedSteps, anchor, replyTo, hideReplyPreview } = plan
  const memberIds = foldedSteps.map((step) => step.m.id)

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
    paddingTop: (hideReplyPreview ? anchor.paddingTop : foldedSteps[0]!.paddingTop) ?? ctx.rowVerticalPaddingPx,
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

function ungroupIfOrphaned(
  item: MessageFlatItem,
  index: number,
  omittedIndices: ReadonlySet<number>,
  ctx: FoldBuildContext,
): MessageFlatItem {
  if (!item.m.grouped || index <= 0 || !omittedIndices.has(index - 1)) return item
  return { ...item, m: ctx.toRenderMsg(item.m, false), paddingTop: ctx.rowVerticalPaddingPx }
}

function resolveSingleExpandedGroupId(
  folds: Iterable<PlannedFold>,
  expandedGroups: ReadonlySet<string> | undefined,
  revealMessageId: string | null | undefined,
): string | null {
  let matchedExpanded: string | null = null
  for (const plan of folds) {
    if (revealMessageId && plan.steps.some((step) => step.m.id === revealMessageId)) return plan.groupId
    if (!matchedExpanded && expandedGroups?.size && plan.steps.some((step) => expandedGroups.has(step.m.id))) {
      matchedExpanded = plan.groupId
    }
  }
  return matchedExpanded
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
  for (const m of messages) {
    messageById.set(m.id, m)
    const targetId = m.replyTo?.id
    if (targetId && !(m.authorId && botAuthorIds.has(m.authorId))) humanRepliedTargetIds.add(targetId)
  }

  type RunEntry = { item: MessageFlatItem; index: number }
  const omittedIndices = new Set<number>()
  const foldByAnchorIdx = new Map<number, PlannedFold>()

  const registerFold = (
    entries: readonly RunEntry[],
    anchor: MessageFlatItem,
    anchorIndex: number,
    replyTo: MessageChainReplyTarget | undefined,
    hideReplyPreview: boolean,
  ) => {
    const steps = entries.map((entry) => entry.item)
    for (const entry of entries) omittedIndices.add(entry.index)
    foldByAnchorIdx.set(anchorIndex, {
      groupId: steps[0]!.m.id,
      steps,
      anchor,
      ...(replyTo ? { replyTo } : {}),
      hideReplyPreview,
    })
  }

  // Pass 1 (Case A): Track ALL concurrent interleaved `replyTo` chains in parallel,
  // partitioned strictly by calendar day and `divider` / `newDividerBefore` boundaries.
  const activeRunByRoot = new Map<string, { partition: string; entries: RunEntry[] }>()
  const flushTrailingRun = (entries: RunEntry[], rootMessage: Msg | undefined) => {
    if (entries.length > MIN_FOLDED_STEPS) {
      const last = entries[entries.length - 1]!
      registerFold(entries.slice(0, -1), last.item, last.index, resolveReplyTarget(entries[0]!.item, messageById, rootMessage), true)
    }
    entries.length = 0
  }

  let dividerEpoch = 0
  let afterNewDivider = false
  for (let idx = 0; idx < items.length; idx += 1) {
    const raw = items[idx]!
    if (raw.kind === "divider") {
      dividerEpoch += 1
      if ((raw as { newDivider?: boolean }).newDivider) afterNewDivider = true
      continue
    }
    if (raw.kind !== "message") continue
    const item = raw as unknown as MessageFlatItem
    if (item.m.id === newDividerBefore) afterNewDivider = true

    const rootId = rootById.get(item.m.id)
    if (!rootId || item.m.id === rootId) continue

    const partition = `${dividerEpoch}:${afterNewDivider ? 1 : 0}:${dateKey(item.m.createdAt)}`
    const rootMessage = messageById.get(rootId)
    let state = activeRunByRoot.get(rootId)
    if (!state) {
      state = { partition, entries: [] }
      activeRunByRoot.set(rootId, state)
    } else if (state.partition !== partition) {
      flushTrailingRun(state.entries, rootMessage)
      state.partition = partition
    }

    if (!isBotMessageItem(item, botAuthorIds)) {
      flushTrailingRun(state.entries, rootMessage)
      continue
    }

    if (humanRepliedTargetIds.has(item.m.id) || !isFoldableStep(item.m, unfoldableIds, newDividerBefore, true)) {
      if (state.entries.length >= MIN_FOLDED_STEPS) {
        registerFold(state.entries, item, idx, resolveReplyTarget(state.entries[0]!.item, messageById, rootMessage), true)
      }
      state.entries.length = 0
      continue
    }
    state.entries.push({ item, index: idx })
  }
  for (const [rootId, state] of activeRunByRoot) flushTrailingRun(state.entries, messageById.get(rootId))

  // Pass 2 (Case B): Contiguous un-replied Bot streaks (no `replyTo` link across unrelated topics).
  let i = 0
  while (i < items.length) {
    if (omittedIndices.has(i) || foldByAnchorIdx.has(i)) {
      i += 1
      continue
    }
    const raw = items[i]!
    if (!isBotMessageItem(raw, botAuthorIds) || raw.m.replyTo || rootById.has(raw.m.id)) {
      i += 1
      continue
    }
    const streak: RunEntry[] = [{ item: ungroupIfOrphaned(raw, i, omittedIndices, ctx), index: i }]
    i += 1
    while (i < items.length) {
      if (omittedIndices.has(i)) {
        i += 1
        continue
      }
      if (foldByAnchorIdx.has(i)) break
      const next = items[i]!
      if (!isBotMessageItem(next, botAuthorIds) || next.m.replyTo || rootById.has(next.m.id)) break
      const prev = streak[streak.length - 1]!.item
      if (!withinWindow(prev, next, ctx.groupWindowMs) || dateKey(prev.m.createdAt) !== dateKey(next.m.createdAt)) break
      streak.push({ item: ungroupIfOrphaned(next, i, omittedIndices, ctx), index: i })
      i += 1
    }
    let cursor = 0
    while (cursor < streak.length) {
      if (!isFoldableStep(streak[cursor]!.item.m, unfoldableIds, newDividerBefore)) {
        cursor += 1
        continue
      }
      let end = cursor
      while (end < streak.length && isFoldableStep(streak[end]!.item.m, unfoldableIds, newDividerBefore)) end += 1
      const anchorOffset = end < streak.length ? end : end - 1
      if (anchorOffset - cursor >= MIN_FOLDED_STEPS) {
        registerFold(streak.slice(cursor, anchorOffset), streak[anchorOffset]!.item, streak[anchorOffset]!.index, undefined, false)
      }
      cursor = anchorOffset + 1
    }
  }

  if (foldByAnchorIdx.size === 0) return items

  const activeExpandedGroupId = resolveSingleExpandedGroupId(foldByAnchorIdx.values(), options?.expandedGroups, options?.revealMessageId)
  const output: TItem[] = []
  for (let idx = 0; idx < items.length; idx += 1) {
    if (omittedIndices.has(idx)) continue
    const plan = foldByAnchorIdx.get(idx)
    if (plan) {
      emitFoldSegment(output as unknown as ChainOutputItem[], plan, plan.groupId === activeExpandedGroupId, ctx)
      continue
    }
    const raw = items[idx]!
    output.push(raw.kind === "message"
      ? ungroupIfOrphaned(raw as unknown as MessageFlatItem, idx, omittedIndices, ctx) as unknown as TItem
      : raw)
  }

  return output
}
