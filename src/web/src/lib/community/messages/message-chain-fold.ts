import { community_channels_forum_count_unknown } from "#paraglide/messages/community_channels_forum_count_unknown"
import { community_messages_original_deleted } from "#paraglide/messages/community_messages_original_deleted"
import { dateKey } from "../format-time"
import { selectEmbeddedPreviewIds } from "../media/embedded-preview-attachments"
import { isApprovalCardMessage, type Attachment, type Msg, type RenderMsg } from "../models/message"

export type MessageChainRole = "step-first" | "step-middle" | "step-last"

export type MessageChainFoldAttachment = {
  messageId: string
  index: number
  attachment: Attachment
}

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
  viewerUserId?: string | null
  expandedGroups?: ReadonlySet<string>
  revealMessageId?: string | null
  unfoldableIds?: ReadonlySet<string>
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
  foldedAttachments?: MessageChainFoldAttachment[]
  replyTo?: MessageChainReplyTarget
  paddingTop?: number
  paddingBottom?: number
}

type DividerFlatItem = {
  kind: "divider"
  dateLabel?: string
  newDivider?: boolean
}

function isDividerFlatItem(item: { kind: string } | undefined): item is DividerFlatItem {
  return item?.kind === "divider"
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
const FOLD_WITH_ATTACHMENTS_BOTTOM_PADDING_PX = 8
const MAX_PARTICIPANTS = 3

/**
 * Iterative path-compressed O(N) root resolver across ALL messages, mapping each
 * non-viewer message participating in a `replyTo` chain to its nearest viewer-authored
 * ancestor (`authorId === viewerUserId`) or top-level other-initiated opener so sibling
 * branches stay isolated and both opening (`rootId`) and ending stay visible.
 */
function resolveRootByMessageId(
  messages: readonly Msg[],
  viewerUserId: string,
): Map<string, string> {
  const parentById = new Map<string, string>()
  const isOtherById = new Map<string, boolean>()
  for (const m of messages) {
    isOtherById.set(m.id, Boolean(m.authorId && m.authorId !== viewerUserId))
    if (m.replyTo?.id && m.replyTo.id !== m.id) parentById.set(m.id, m.replyTo.id)
  }
  const rootById = new Map<string, string>()
  const path: string[] = []
  const visited = new Set<string>()
  for (const startId of parentById.keys()) {
    if (!isOtherById.get(startId) || rootById.has(startId)) continue
    path.length = 0
    visited.clear()
    let cur: string | undefined = startId
    while (cur && !rootById.has(cur) && !visited.has(cur)) {
      visited.add(cur)
      path.push(cur)
      if (!isOtherById.get(cur)) break
      const parent = parentById.get(cur)
      if (!parent) break
      cur = parent
    }
    const root = (cur && rootById.get(cur)) ?? cur ?? startId
    for (let i = 0; i < path.length; i += 1) {
      const id = path[i]!
      if (isOtherById.get(id)) rootById.set(id, root)
    }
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
    out.push({ id, name: step.m.authorName ?? "Member", avatar: step.m.authorAvatar ?? null })
    if (out.length >= MAX_PARTICIPANTS) break
  }
  return out
}

function collectFoldedAttachments(steps: readonly MessageFlatItem[]): MessageChainFoldAttachment[] {
  const out: MessageChainFoldAttachment[] = []
  for (const step of steps) {
    const attachments = step.m.attachments
    if (!attachments?.length) continue
    const embeddedPreviewIds = selectEmbeddedPreviewIds(step.m.content ?? "", attachments)
    for (let i = 0; i < attachments.length; i += 1) {
      const attachment = attachments[i]!
      if (attachment.id && embeddedPreviewIds.has(attachment.id)) continue
      if (attachment.kind === "image" && attachment.displayMode === "sticker") continue
      out.push({ messageId: step.m.id, index: i, attachment })
    }
  }
  return out
}

function isOtherSpeakerMessageItem(item: { kind: string }, viewerUserId: string): item is MessageFlatItem {
  if (item.kind !== "message") return false
  const m = (item as MessageFlatItem).m
  return m.type === "chat"
    && Boolean(m.authorId && m.authorId !== viewerUserId)
    && !m.deletedAt && !m.failed && !m.botMemoryUpdate && !m.botError && !isApprovalCardMessage(m)
}

function isFoldableStep(m: Msg, unfoldableIds?: ReadonlySet<string>): boolean {
  if (m.seq === undefined || m.mentionType === "everyone" || unfoldableIds?.has(m.id)) return false
  return !(m.decisionCard || m.approval || m.forwarded)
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
      authorName: target.authorName ?? community_channels_forum_count_unknown(),
      authorAvatar: target.authorAvatar ?? null,
      text: target.deletedAt
        ? community_messages_original_deleted()
        : (target.content ?? "").replace(/\s+/g, " ").trim(),
      ...(target.deletedAt ? { deleted: true } : {}),
    }
  }
  if (!fallback) return undefined
  return {
    id: fallback.id,
    ...(fallback.authorId ? { authorId: fallback.authorId } : {}),
    authorName: fallback.authorName,
    text: fallback.deleted ? community_messages_original_deleted() : fallback.text,
    ...(fallback.deleted ? { deleted: true } : {}),
  }
}

type PlannedFold = {
  groupId: string
  steps: readonly MessageFlatItem[]
  anchor: MessageFlatItem
  replyTo?: MessageChainReplyTarget
}

function emitFoldSegment<TItem extends ChainOutputItem>(
  output: TItem[],
  plan: PlannedFold,
  expanded: boolean,
  ctx: FoldBuildContext,
): void {
  const { groupId, steps: foldedSteps, anchor, replyTo } = plan
  const memberIds = foldedSteps.map((step) => step.m.id)
  const foldedAttachments = collectFoldedAttachments(foldedSteps)

  output.push({
    kind: "message_chain_fold",
    key: `message-chain-fold:${groupId}`,
    groupId,
    count: foldedSteps.length,
    expanded,
    memberIds,
    hiddenMessageIds: memberIds,
    participants: collectParticipants(foldedSteps),
    ...(foldedAttachments.length > 0 ? { foldedAttachments } : {}),
    ...(replyTo ? { replyTo } : {}),
    paddingTop: anchor.paddingTop ?? ctx.rowVerticalPaddingPx,
    paddingBottom: !expanded && foldedAttachments.length > 0
      ? FOLD_WITH_ATTACHMENTS_BOTTOM_PADDING_PX
      : FOLD_BOTTOM_PADDING_PX,
  } as TItem)

  if (!expanded) {
    // Always render collapsed conclusion with an avatar (`grouped: false`) so the
    // fold connector never terminates in an empty avatarless gutter.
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
    const chainRole: MessageChainRole = isFirst && !grouped ? "step-first" : isLast ? "step-last" : "step-middle"
    output.push({
      ...step,
      m: ctx.toRenderMsg(step.m, grouped, true),
      chainRole,
      paddingTop: isFirst ? ctx.groupedRowPaddingPx : (grouped ? ctx.groupedRowPaddingPx : ctx.rowVerticalPaddingPx),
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
  ctx: FoldBuildContext,
): TItem[] {
  const viewerUserId = options?.enabled ? options.viewerUserId : undefined
  if (!viewerUserId) return items
  const unfoldableIds = options?.unfoldableIds

  const rootById = resolveRootByMessageId(messages, viewerUserId)
  const messageById = new Map<string, Msg>()
  const viewerRepliedTargetIds = new Set<string>()
  for (const m of messages) {
    messageById.set(m.id, m)
    const targetId = m.replyTo?.id
    if (targetId && m.authorId === viewerUserId) viewerRepliedTargetIds.add(targetId)
  }

  type RunEntry = { item: MessageFlatItem; index: number }
  const omittedIndices = new Set<number>()
  const foldByAnchorIdx = new Map<number, PlannedFold>()

  const registerFold = (
    entries: readonly RunEntry[],
    anchor: MessageFlatItem,
    anchorIndex: number,
    replyTo: MessageChainReplyTarget | undefined,
  ) => {
    const steps = entries.map((entry) => entry.item)
    for (const entry of entries) omittedIndices.add(entry.index)
    foldByAnchorIdx.set(anchorIndex, {
      groupId: steps[0]!.m.id,
      steps,
      anchor,
      ...(replyTo ? { replyTo } : {}),
    })
  }

  // Track ALL concurrent interleaved `replyTo` chains in parallel, partitioned
  // strictly by calendar day boundaries (same-day unread dividers do not split).
  // Plain non-`replyTo` messages never fold.
  const activeRunByRoot = new Map<string, { partition: string; entries: RunEntry[] }>()
  const flushTrailingRun = (entries: RunEntry[], rootMessage: Msg | undefined) => {
    if (entries.length > MIN_FOLDED_STEPS) {
      const last = entries[entries.length - 1]!
      registerFold(entries.slice(0, -1), last.item, last.index, resolveReplyTarget(entries[0]!.item, messageById, rootMessage))
    }
    entries.length = 0
  }

  let dividerEpoch = 0
  for (let idx = 0; idx < items.length; idx += 1) {
    const raw = items[idx]!
    if (isDividerFlatItem(raw)) {
      if (raw.dateLabel) dividerEpoch += 1
      continue
    }
    if (raw.kind !== "message") continue
    const item = raw as unknown as MessageFlatItem

    if (!isOtherSpeakerMessageItem(raw, viewerUserId)) {
      const targetId = item.m.replyTo?.id
      if (targetId) {
        const breakRootId = rootById.get(targetId) ?? targetId
        const active = activeRunByRoot.get(breakRootId)
        if (active) flushTrailingRun(active.entries, messageById.get(breakRootId))
      }
      continue
    }

    const rootId = rootById.get(item.m.id)
    if (!rootId || item.m.id === rootId) continue

    const partition = `${dividerEpoch}:${dateKey(item.m.createdAt)}`
    const rootMessage = messageById.get(rootId)
    let state = activeRunByRoot.get(rootId)
    if (!state) {
      state = { partition, entries: [] }
      activeRunByRoot.set(rootId, state)
    } else if (state.partition !== partition) {
      flushTrailingRun(state.entries, rootMessage)
      state.partition = partition
    }

    if (viewerRepliedTargetIds.has(item.m.id) || !isFoldableStep(item.m, unfoldableIds)) {
      if (state.entries.length >= MIN_FOLDED_STEPS) {
        registerFold(state.entries, item, idx, resolveReplyTarget(state.entries[0]!.item, messageById, rootMessage))
      }
      state.entries.length = 0
      continue
    }
    state.entries.push({ item, index: idx })
  }
  for (const [rootId, state] of activeRunByRoot) flushTrailingRun(state.entries, messageById.get(rootId))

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
    const item = items[idx]!
    const prev = output[output.length - 1]
    if (
      isDividerFlatItem(item)
      && isDividerFlatItem(prev)
      && Boolean(prev.dateLabel)
      && !prev.newDivider
      && Boolean(item.newDivider)
      && !item.dateLabel
    ) {
      output[output.length - 1] = { ...item, dateLabel: prev.dateLabel } as unknown as TItem
      continue
    }
    output.push(item)
  }

  return output
}
