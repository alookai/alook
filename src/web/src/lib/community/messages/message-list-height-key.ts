import {
  GENUI_PREVIEW_MARKER,
  HTML_PREVIEW_MARKER,
  isGenUiFile,
  isHtmlPreviewFile,
  MAX_GENUI_BYTES,
  MAX_HTML_PREVIEW_BYTES,
} from "@alook/shared/html-preview-rules"
import {
  MESSAGE_ROW_VERTICAL_PADDING_PX,
  type FlatItem,
  type LeadingItemState,
  type MessageChainFoldAttachment,
} from "./message-list-items"
import type { RenderMsg } from "../models/message"

export const MAX_FOLDED_FILE_CARDS = 3

export type FoldedAttachmentSummary = {
  imageCount: number
  firstImageWidth: number | undefined
  firstImageHeight: number | undefined
  fileCount: number
}

export function summarizeFoldedAttachments(
  foldedAttachments: readonly MessageChainFoldAttachment[] | undefined,
): FoldedAttachmentSummary {
  if (!foldedAttachments?.length) {
    return { imageCount: 0, firstImageWidth: undefined, firstImageHeight: undefined, fileCount: 0 }
  }
  let imageCount = 0
  let firstImageWidth: number | undefined
  let firstImageHeight: number | undefined
  let fileCount = 0
  for (let i = 0; i < foldedAttachments.length; i += 1) {
    const att = foldedAttachments[i]!.attachment
    if (att.kind === "image") {
      imageCount += 1
      if (imageCount === 1) {
        firstImageWidth = att.width
        firstImageHeight = att.height
      }
    } else {
      fileCount += 1
    }
  }
  return { imageCount, firstImageWidth, firstImageHeight, fileCount }
}

const CACHE_KEY_SEPARATOR = "\0"

export type MessageAttachmentSummary = {
  imageCount: number
  firstImageWidth: number | undefined
  firstImageHeight: number | undefined
  fileCount: number
  htmlPreviewCount: number
  genUiPreviewCount: number
}

export function resolveLeadingItemState(item: Extract<FlatItem, { kind: "leading" }>): LeadingItemState {
  if (item.hidden || item.leadingState === "hidden") return "hidden"
  return item.leadingState === "loading" ? "loading" : "hero"
}

export function hasStructuredMessageCard(message: RenderMsg): boolean {
  return Boolean(
    message.botCreation
    || message.serverSetup
    || message.botTrigger
    || message.emailSendApproval
    || message.approval
    || message.decisionCard
    || message.botError,
  )
}

export function summarizeMessageAttachments(message: RenderMsg): MessageAttachmentSummary {
  const attachments = message.attachments
  if (!attachments?.length) {
    return {
      imageCount: 0,
      firstImageWidth: undefined,
      firstImageHeight: undefined,
      fileCount: 0,
      htmlPreviewCount: 0,
      genUiPreviewCount: 0,
    }
  }

  const content = hasStructuredMessageCard(message)
    ? ""
    : (message.content ?? "")
  const checkHtmlPreviews = content.includes(HTML_PREVIEW_MARKER)
  const checkGenUiPreviews = content.includes(GENUI_PREVIEW_MARKER)
  let seenHtmlIds: Set<string> | undefined
  let seenGenUiIds: Set<string> | undefined
  let imageCount = 0
  let firstImageWidth: number | undefined
  let firstImageHeight: number | undefined
  let fileCount = 0
  let htmlPreviewCount = 0
  let genUiPreviewCount = 0

  for (let i = 0; i < attachments.length; i += 1) {
    const attachment = attachments[i]!
    if (attachment.kind === "image") {
      imageCount += 1
      if (imageCount === 1) {
        firstImageWidth = attachment.width
        firstImageHeight = attachment.height
      }
      continue
    }

    if (
      checkHtmlPreviews
      && attachment.id
      && isHtmlPreviewFile(attachment.name, attachment.contentType)
      && (attachment.sizeBytes == null || attachment.sizeBytes <= MAX_HTML_PREVIEW_BYTES)
      && content.includes(`${HTML_PREVIEW_MARKER}(${attachment.id})`)
    ) {
      if (!seenHtmlIds) seenHtmlIds = new Set()
      if (!seenHtmlIds.has(attachment.id)) {
        seenHtmlIds.add(attachment.id)
        htmlPreviewCount += 1
      }
      continue
    }

    if (
      checkGenUiPreviews
      && attachment.id
      && isGenUiFile(attachment.name, attachment.contentType)
      && (attachment.sizeBytes == null || attachment.sizeBytes <= MAX_GENUI_BYTES)
      && content.includes(`${GENUI_PREVIEW_MARKER}(${attachment.id})`)
    ) {
      if (!seenGenUiIds) seenGenUiIds = new Set()
      if (!seenGenUiIds.has(attachment.id)) {
        seenGenUiIds.add(attachment.id)
        genUiPreviewCount += 1
      }
      continue
    }

    fileCount += 1
  }

  return {
    imageCount,
    firstImageWidth,
    firstImageHeight,
    fileCount,
    htmlPreviewCount,
    genUiPreviewCount,
  }
}

function contentSignature(content: string): string {
  const len = content.length
  if (len === 0) return "0"
  let newlines = 0
  let fences = 0
  let hash = 2166136261
  for (let i = 0; i < len; i += 1) {
    const code = content.charCodeAt(i)
    hash = Math.imul(hash ^ code, 16777619) >>> 0
    if (code === 10) {
      newlines += 1
    } else if (
      code === 96
      && i + 2 < len
      && content.charCodeAt(i + 1) === 96
      && content.charCodeAt(i + 2) === 96
    ) {
      fences += 1
    }
  }
  return `${len}:${newlines}:${fences}:${hash.toString(36)}`
}

function structuredCardSignature(message: RenderMsg): string {
  if (message.botCreation) {
    const count = message.botCreation.bots?.length ?? 0
    return `bc:${message.botCreation.status ?? ""}:${count}`
  }
  if (message.serverSetup) {
    const members = message.serverSetup.members?.length ?? 0
    const channels = message.serverSetup.createdServer?.channels?.length ?? 0
    return `ss:${message.serverSetup.status ?? ""}:${members}:${channels}`
  }
  if (message.botTrigger) {
    return `bt:${message.botTrigger.status ?? ""}:${message.botTrigger.action ?? ""}:${message.botTrigger.result ? 1 : 0}`
  }
  if (message.emailSendApproval) {
    return `ea:${message.emailSendApproval.status}:${message.emailSendApproval.summary.attachmentCount}`
  }
  if (message.approval) {
    return `ap:${message.approval.status ?? ""}:${message.approval.waitingOn ?? ""}`
  }
  if (message.decisionCard) {
    const questions = Array.isArray(message.decisionCard.questions) ? message.decisionCard.questions : []
    let optionCount = 0
    for (let i = 0; i < questions.length; i += 1) {
      optionCount += questions[i]?.options?.length ?? 0
    }
    const respondedCount = message.decisionCard.respondedUserIds?.length ?? 0
    const dismissed = message.decisionCard.viewerDismissed ? 1 : 0
    const hasSummary = message.decisionCard.summary ? 1 : 0
    return `dc:${questions.length}:${optionCount}:${respondedCount}:${dismissed}:${hasSummary}`
  }
  if (message.botError) {
    const codeLen = message.botError.code?.length ?? 0
    const msgLen = message.botError.message?.length ?? 0
    const hasScope = message.botError.scope ? 1 : 0
    const hasModel = message.botError.model ? 1 : 0
    return `be:${codeLen}:${msgLen}:${hasScope}:${hasModel}`
  }
  return ""
}

function forwardedSignature(message: RenderMsg): string {
  const forwarded = message.forwarded
  if (!forwarded) return "0"
  const items = Array.isArray(forwarded.items) ? forwarded.items : []
  const visibleLimit = Math.min(5, items.length)
  let visibleChars = 0
  let visibleAttachments = 0
  let visiblePages = 0
  for (let i = 0; i < visibleLimit; i += 1) {
    const entry = items[i]
    if (!entry) continue
    visibleChars += entry.content?.length ?? 0
    visibleAttachments += entry.attachments?.length ?? 0
    visiblePages += entry.pages?.length ?? 0
  }
  return `${items.length}:${visibleChars}:${visibleAttachments}:${visiblePages}`
}

function embedsSignature(message: RenderMsg): string {
  const embeds = message.embeds
  if (!embeds?.length) return "0"
  let imageCount = 0
  let thumbCount = 0
  let fieldCount = 0
  let descLen = 0
  let metaCount = 0
  for (let i = 0; i < embeds.length; i += 1) {
    const embed = embeds[i]
    if (!embed) continue
    if (embed.image) imageCount += 1
    if (embed.thumbnail) thumbCount += 1
    if (embed.fields?.length) fieldCount += embed.fields.length
    if (embed.desc) descLen += embed.desc.length
    if (embed.author) metaCount += 1
    if (embed.provider) metaCount += 1
    if (embed.footer) metaCount += 1
  }
  return `${embeds.length}:${imageCount}:${thumbCount}:${fieldCount}:${descLen}:${metaCount}`
}

function resolveItemCacheSlotKey(item: FlatItem): string | null {
  if (item.kind === "leading") {
    const state = resolveLeadingItemState(item)
    if (state === "hidden") return null
    return state === "loading" ? `${item.key}:loading` : item.key
  }
  return item.key
}

function resolveItemVerticalPadding(item: FlatItem): number {
  if (
    item.kind === "message"
    || item.kind === "private_event"
    || item.kind === "private_event_fold"
    || item.kind === "bot_error_fold"
    || item.kind === "message_chain_fold"
  ) {
    const padTop = item.paddingTop ?? MESSAGE_ROW_VERTICAL_PADDING_PX
    const padBottom = item.paddingBottom ?? MESSAGE_ROW_VERTICAL_PADDING_PX
    return padTop + padBottom
  }
  return 0
}

export function resolveItemHeightFingerprint(item: FlatItem): string | null {
  if (item.kind === "leading") {
    const state = resolveLeadingItemState(item)
    if (state === "hidden") return null
    return `leading:${state}`
  }
  if (item.kind === "trailing") return "trailing"
  if (item.kind === "divider") {
    return `div:${item.dateLabel ? 1 : 0}:${item.newDivider ? 1 : 0}`
  }
  if (item.kind === "private_event") {
    return `pe:${item.event.summary.length}:${item.event.repeatCount ?? 1}`
  }
  if (item.kind === "private_event_fold") {
    return `pef:${item.expanded ? 1 : 0}:${item.count}`
  }
  if (item.kind === "bot_error_fold") {
    return `bef:${item.expanded ? 1 : 0}:${item.collapseAll ? 1 : 0}:${item.count}:${item.dateRangeLabel ? 1 : 0}`
  }
  if (item.kind === "message_chain_fold") {
    if (item.expanded || !item.foldedAttachments?.length) {
      return `mcf:${item.expanded ? 1 : 0}:${item.count}:${item.participants.length}:${item.replyTo ? 1 : 0}`
    }
    const summary = summarizeFoldedAttachments(item.foldedAttachments)
    const imgSig = summary.imageCount === 1
      ? `1:${summary.firstImageWidth ?? 0}x${summary.firstImageHeight ?? 0}`
      : `${summary.imageCount > 1 ? 2 : 0}`
    const cappedFiles = Math.min(MAX_FOLDED_FILE_CARDS, summary.fileCount)
    const fileSig = `${cappedFiles}${summary.fileCount > MAX_FOLDED_FILE_CARDS ? "+" : ""}`
    return `mcf:0:${item.count}:${item.participants.length}:${item.replyTo ? 1 : 0}:a=${imgSig}:${fileSig}`
  }

  const { m } = item
  if (m.deletedAt) {
    return `del:${m.thread ? 1 : 0}`
  }
  if (m.type === "system" || m.botMemoryUpdate) {
    return `sys:${contentSignature(m.content ?? "")}`
  }

  const cardSig = structuredCardSignature(m)
  const bodySig = cardSig ? `c=${cardSig}` : `t=${contentSignature(m.content ?? "")};fw=${forwardedSignature(m)}`
  const att = summarizeMessageAttachments(m)
  const singleImgDims = att.imageCount === 1 ? `${att.firstImageWidth ?? 0}x${att.firstImageHeight ?? 0}` : ""
  const attSig = att.imageCount || att.fileCount || att.htmlPreviewCount || att.genUiPreviewCount
    ? `${att.imageCount}:${singleImgDims}:${att.fileCount}:${att.htmlPreviewCount}:${att.genUiPreviewCount}`
    : "0"
  const embSig = embedsSignature(m)
  const pageCount = m.pages?.length ?? 0
  const reactionCount = m.reactions?.length ?? 0

  return `msg:${m.type}:${m.grouped ? 1 : 0}:${m.replyTo ? 1 : 0}:${bodySig}:a=${attSig}:e=${embSig}:p=${pageCount}:r=${reactionCount}:th=${m.thread ? 1 : 0}:f=${m.failed ? 1 : 0}${item.hasBotTask ? ":bt=1" : ""}`
}

export function resolveItemCacheKey(item: FlatItem): string | null {
  const slotKey = resolveItemCacheSlotKey(item)
  if (slotKey === null) return null
  if (item.kind === "leading" || item.kind === "trailing") return slotKey
  const fingerprint = resolveItemHeightFingerprint(item)
  if (fingerprint === null) return null
  const padding = resolveItemVerticalPadding(item)
  return `${slotKey}${CACHE_KEY_SEPARATOR}${padding}${CACHE_KEY_SEPARATOR}${fingerprint}`
}

export function parseItemCacheKey(rawKey: string): {
  slotKey: string
  padding: number | null
  fingerprint: string | null
} {
  const firstSep = rawKey.indexOf(CACHE_KEY_SEPARATOR)
  if (firstSep === -1) {
    return { slotKey: rawKey, padding: null, fingerprint: null }
  }
  const secondSep = rawKey.indexOf(CACHE_KEY_SEPARATOR, firstSep + 1)
  if (secondSep === -1) {
    return {
      slotKey: rawKey.slice(0, firstSep),
      padding: null,
      fingerprint: rawKey.slice(firstSep + 1),
    }
  }
  const parsedPadding = Number(rawKey.slice(firstSep + 1, secondSep))
  return {
    slotKey: rawKey.slice(0, firstSep),
    padding: Number.isFinite(parsedPadding) ? parsedPadding : null,
    fingerprint: rawKey.slice(secondSep + 1),
  }
}

export function isFlatItemLayoutEquivalent(prev: FlatItem, next: FlatItem): boolean {
  if (prev === next) return true
  if (prev.kind !== next.kind || prev.key !== next.key) return false
  switch (prev.kind) {
    case "message":
      return next.kind === "message"
        && prev.m === next.m
        && prev.chainRole === next.chainRole
        && Boolean(prev.hasBotTask) === Boolean(next.hasBotTask)
        && prev.paddingTop === next.paddingTop
        && prev.paddingBottom === next.paddingBottom
    case "leading":
      return next.kind === "leading"
        && Boolean(prev.hidden) === Boolean(next.hidden)
        && (prev.leadingState ?? (prev.hidden ? "hidden" : "hero")) === (next.leadingState ?? (next.hidden ? "hidden" : "hero"))
    case "trailing":
      return next.kind === "trailing"
    case "divider":
      return next.kind === "divider" && prev.dateLabel === next.dateLabel && prev.newDivider === next.newDivider
    case "private_event":
      return next.kind === "private_event" && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
    case "private_event_fold":
      return next.kind === "private_event_fold" && prev.count === next.count && prev.expanded === next.expanded
        && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
    case "bot_error_fold":
      return next.kind === "bot_error_fold" && prev.count === next.count && prev.expanded === next.expanded
        && prev.collapseAll === next.collapseAll && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
    case "message_chain_fold":
      return next.kind === "message_chain_fold" && prev.count === next.count && prev.expanded === next.expanded
        && prev.participants.length === next.participants.length
        && (prev.foldedAttachments?.length ?? 0) === (next.foldedAttachments?.length ?? 0)
        && prev.replyTo?.id === next.replyTo?.id && prev.replyTo?.text === next.replyTo?.text
        && prev.paddingTop === next.paddingTop && prev.paddingBottom === next.paddingBottom
  }
}

export function computeWarmTailRowLimit(
  items: readonly FlatItem[],
  targetHeight: number,
  resolveSize: (item: FlatItem) => number,
): number {
  if (!Number.isFinite(targetHeight) || targetHeight <= 0 || items.length <= 5) return 5
  let hasTailFold = false
  for (let i = items.length - 1; i >= Math.max(0, items.length - 5); i -= 1) {
    if (items[i]!.kind === "message_chain_fold") { hasTailFold = true; break }
  }
  if (!hasTailFold) return 5
  let total = 0
  let count = 0
  for (let i = items.length - 1; i >= 0 && count < 14; i -= 1) {
    total += resolveSize(items[i]!)
    count += 1
    if (count >= 5 && total >= targetHeight) break
  }
  return Math.max(5, Math.min(14, count))
}
