

//
// Why JSON, not plain text: the composer holds @mention and /channel-ref pills
// as ProseMirror nodes. Plain text flattens them to literal `@label` / `/label`
// strings that restore as inert text, not pills. The JSON doc preserves those
// nodes (with their attrs) losslessly, so a restored draft renders identical
// pills. Attachments/replies are still not cached — text + pills only.
//

import { notifyAutoReloadBlockerChanged } from "@/lib/service-worker/auto-reload-guard"

const PREFIX = "c-composer-draft:"
const COMPOSER_DRAFT_DEBOUNCE_MS = 300

type PendingDraft = {
  doc: unknown | null
  timer: ReturnType<typeof setTimeout>
}

const pendingDrafts = new Map<string, PendingDraft>()
const failedDraftFlushScopes = new Set<string>()
const prefillListeners = new Map<string, Set<(doc: unknown) => void>>()
let lifecycleListenersAttached = false

function flushAllComposerDrafts(options?: { silent?: boolean }): void {
  if (pendingDrafts.size === 0) return
  for (const [scope, pending] of [...pendingDrafts]) {
    if (pendingDrafts.get(scope) !== pending) continue
    clearTimeout(pending.timer)
    pendingDrafts.delete(scope)
    commitComposerDraft(scope, pending.doc, options)
  }
  syncDraftLifecycleListeners()
}

function handleDraftFlushEvent(): void {
  flushAllComposerDrafts()
}

function handleDraftVisibilityChange(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    flushAllComposerDrafts()
  }
}

function syncDraftLifecycleListeners(): void {
  if (typeof window === "undefined") return
  if (pendingDrafts.size > 0 && !lifecycleListenersAttached) {
    lifecycleListenersAttached = true
    if (typeof window.addEventListener === "function") {
      window.addEventListener("beforeunload", handleDraftFlushEvent)
      window.addEventListener("pagehide", handleDraftFlushEvent)
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", handleDraftVisibilityChange)
    }
  } else if (pendingDrafts.size === 0 && lifecycleListenersAttached) {
    lifecycleListenersAttached = false
    if (typeof window.removeEventListener === "function") {
      window.removeEventListener("beforeunload", handleDraftFlushEvent)
      window.removeEventListener("pagehide", handleDraftFlushEvent)
    }
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", handleDraftVisibilityChange)
    }
  }
}

function commitComposerDraft(scope: string, doc: unknown | null, options?: { silent?: boolean }): void {
  if (typeof window === "undefined") return
  const key = draftStorageKey(scope)
  try {
    if (doc == null) localStorage.removeItem(key)
    else localStorage.setItem(key, JSON.stringify(doc))
    failedDraftFlushScopes.delete(scope)
  } catch {
    if (doc != null) failedDraftFlushScopes.add(scope)
  }
  if (!options?.silent) notifyAutoReloadBlockerChanged()
}

export function draftStorageKey(scope: string): string {
  return `${PREFIX}${scope}`
}

type LegacyJsonNode = {
  type?: unknown
  text?: unknown
  attrs?: Record<string, unknown>
  marks?: unknown
  content?: unknown
}

const ALLOWED_INLINE_ATOMS = new Set(["mention", "channelRef", "quoteChip"])

function isJsonNode(value: unknown): value is LegacyJsonNode {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function appendTextNode(target: LegacyJsonNode[], text: string): void {
  if (!text) return
  const prev = target.at(-1)
  if (prev && prev.type === "text" && typeof prev.text === "string") {
    prev.text += text
    return
  }
  target.push({ type: "text", text })
}

function normalizeInlineNodes(nodes: unknown, target: LegacyJsonNode[] = []): LegacyJsonNode[] {
  if (!Array.isArray(nodes)) return target
  for (const raw of nodes) {
    if (!isJsonNode(raw) || typeof raw.type !== "string") continue
    if (raw.type === "text") {
      if (typeof raw.text === "string" && raw.text.length > 0) {
        appendTextNode(target, raw.text)
      }
      continue
    }
    if (raw.type === "hardBreak") {
      target.push({ type: "hardBreak" })
      continue
    }
    if (ALLOWED_INLINE_ATOMS.has(raw.type)) {
      const atom: LegacyJsonNode = { type: raw.type }
      if (raw.attrs && typeof raw.attrs === "object" && !Array.isArray(raw.attrs)) {
        atom.attrs = { ...raw.attrs }
      }
      target.push(atom)
      continue
    }
    if (Array.isArray(raw.content)) {
      normalizeInlineNodes(raw.content, target)
    } else if (typeof raw.text === "string" && raw.text.length > 0) {
      appendTextNode(target, raw.text)
    }
  }
  return target
}

function makeParagraph(content: LegacyJsonNode[]): LegacyJsonNode {
  return content.length > 0 ? { type: "paragraph", content } : { type: "paragraph" }
}

function prefixInlineContent(prefix: string, inline: LegacyJsonNode[]): LegacyJsonNode[] {
  if (!prefix) return inline
  const result: LegacyJsonNode[] = []
  appendTextNode(result, prefix)
  for (const node of inline) {
    if (node.type === "text" && typeof node.text === "string") {
      appendTextNode(result, node.text)
    } else {
      result.push(node)
    }
  }
  return result
}

function flattenListItems(
  listNode: LegacyJsonNode,
  ordered: boolean,
  indent: string,
  out: LegacyJsonNode[],
): void {
  const items = Array.isArray(listNode.content) ? listNode.content : []
  const rawStart = listNode.attrs?.start
  const start = ordered && typeof rawStart === "number" && Number.isFinite(rawStart) ? rawStart : 1
  items.forEach((rawItem, index) => {
    if (!isJsonNode(rawItem)) return
    const marker = ordered ? `${start + index}. ` : "- "
    const firstPrefix = `${indent}${marker}`
    const continuationIndent = `${indent}${" ".repeat(marker.length)}`
    const children = Array.isArray(rawItem.content) ? rawItem.content : []
    if (children.length === 0) {
      out.push(makeParagraph([{ type: "text", text: firstPrefix }]))
      return
    }
    let emittedFirstBlock = false
    for (const child of children) {
      if (!isJsonNode(child) || typeof child.type !== "string") continue
      if (child.type === "orderedList" || child.type === "bulletList") {
        if (!emittedFirstBlock) {
          out.push(makeParagraph([{ type: "text", text: firstPrefix }]))
          emittedFirstBlock = true
        }
        flattenListItems(child, child.type === "orderedList", continuationIndent, out)
        continue
      }
      const nestedBlocks: LegacyJsonNode[] = []
      flattenBlockNode(child, "", nestedBlocks)
      if (nestedBlocks.length === 0) continue
      for (const block of nestedBlocks) {
        const inline = Array.isArray(block.content) ? (block.content as LegacyJsonNode[]) : []
        const prefix = emittedFirstBlock ? continuationIndent : firstPrefix
        out.push(makeParagraph(prefixInlineContent(prefix, inline)))
        emittedFirstBlock = true
      }
    }
  })
}

function flattenBlockNode(node: LegacyJsonNode, prefix: string, out: LegacyJsonNode[]): void {
  if (typeof node.type !== "string") return
  if (node.type === "paragraph") {
    const inline = normalizeInlineNodes(node.content)
    out.push(makeParagraph(prefixInlineContent(prefix, inline)))
    return
  }
  if (node.type === "orderedList" || node.type === "bulletList") {
    flattenListItems(node, node.type === "orderedList", prefix, out)
    return
  }
  if (node.type === "heading") {
    const rawLevel = node.attrs?.level
    const level = typeof rawLevel === "number" && rawLevel >= 1 && rawLevel <= 6 ? Math.floor(rawLevel) : 1
    const inline = normalizeInlineNodes(node.content)
    out.push(makeParagraph(prefixInlineContent(`${prefix}${"#".repeat(level)} `, inline)))
    return
  }
  if (node.type === "blockquote") {
    const children = Array.isArray(node.content) ? node.content : []
    for (const child of children) {
      if (isJsonNode(child)) flattenBlockNode(child, `${prefix}> `, out)
    }
    return
  }
  if (node.type === "codeBlock") {
    const rawText = normalizeInlineNodes(node.content)
      .map((child) => (child.type === "text" && typeof child.text === "string" ? child.text : child.type === "hardBreak" ? "\n" : ""))
      .join("")
    const lines = rawText.split(/\r\n?|\n/)
    const inline: LegacyJsonNode[] = []
    lines.forEach((line, index) => {
      if (index > 0) inline.push({ type: "hardBreak" })
      if (line) appendTextNode(inline, line)
    })
    out.push(makeParagraph(prefixInlineContent(prefix, inline)))
    return
  }
  if (node.type === "horizontalRule") {
    out.push(makeParagraph([{ type: "text", text: `${prefix}---` }]))
    return
  }
  if (Array.isArray(node.content)) {
    const inline = normalizeInlineNodes(node.content)
    if (inline.length > 0) {
      out.push(makeParagraph(prefixInlineContent(prefix, inline)))
    }
  }
}

function isCleanComposerDoc(node: LegacyJsonNode): boolean {
  if (node.type !== "doc" || node.marks !== undefined) return false
  if (!Array.isArray(node.content)) return node.content === undefined
  for (const block of node.content) {
    if (!isJsonNode(block) || block.type !== "paragraph" || block.marks !== undefined) return false
    if (block.content === undefined) continue
    if (!Array.isArray(block.content)) return false
    for (const inline of block.content) {
      if (!isJsonNode(inline) || inline.marks !== undefined) return false
      if (inline.type === "text") {
        if (typeof inline.text !== "string" || inline.text.length === 0) return false
        continue
      }
      if (inline.type === "hardBreak" || ALLOWED_INLINE_ATOMS.has(String(inline.type))) continue
      return false
    }
  }
  return true
}

export function migrateLegacyComposerDraft(doc: unknown): unknown {
  if (!isJsonNode(doc) || doc.type !== "doc") return doc
  if (isCleanComposerDoc(doc)) return doc
  const paragraphs: LegacyJsonNode[] = []
  if (Array.isArray(doc.content)) {
    for (const block of doc.content) {
      if (isJsonNode(block)) flattenBlockNode(block, "", paragraphs)
    }
  }
  return {
    type: "doc",
    content: paragraphs.length > 0 ? paragraphs : [{ type: "paragraph" }],
  }
}

export function readComposerDraft(scope: string): unknown | null {
  if (typeof window === "undefined") return null
  const pending = pendingDrafts.get(scope)
  if (pending) return pending.doc == null ? null : migrateLegacyComposerDraft(pending.doc)
  try {
    const raw = localStorage.getItem(draftStorageKey(scope))
    if (!raw) return null
    return migrateLegacyComposerDraft(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

export function writeComposerDraft(scope: string, doc: unknown | null): void {
  const existing = pendingDrafts.get(scope)
  if (existing) {
    clearTimeout(existing.timer)
    pendingDrafts.delete(scope)
    syncDraftLifecycleListeners()
  }
  commitComposerDraft(scope, doc)
}

export function scheduleComposerDraftWrite(
  scope: string,
  doc: unknown | null,
  delayMs = COMPOSER_DRAFT_DEBOUNCE_MS,
): void {
  if (typeof window === "undefined") return
  const existing = pendingDrafts.get(scope)
  if (existing) clearTimeout(existing.timer)
  const timer = setTimeout(() => {
    const current = pendingDrafts.get(scope)
    if (!current || current.timer !== timer) return
    pendingDrafts.delete(scope)
    syncDraftLifecycleListeners()
    commitComposerDraft(scope, current.doc)
  }, delayMs)
  pendingDrafts.set(scope, { doc, timer })
  syncDraftLifecycleListeners()
  notifyAutoReloadBlockerChanged()
}

export function flushComposerDraft(scope: string): void {
  const existing = pendingDrafts.get(scope)
  if (!existing) return
  clearTimeout(existing.timer)
  pendingDrafts.delete(scope)
  syncDraftLifecycleListeners()
  commitComposerDraft(scope, existing.doc)
}

export function clearComposerDraft(scope: string): void {
  const existing = pendingDrafts.get(scope)
  if (existing) {
    clearTimeout(existing.timer)
    pendingDrafts.delete(scope)
    syncDraftLifecycleListeners()
  }
  failedDraftFlushScopes.delete(scope)
  if (typeof window === "undefined") return
  try {
    localStorage.removeItem(draftStorageKey(scope))
    notifyAutoReloadBlockerChanged()
  } catch {
    failedDraftFlushScopes.add(scope)
    notifyAutoReloadBlockerChanged()
  }
}

export function buildPlainTextComposerDoc(text: string): {
  type: "doc"
  content: Array<{ type: "paragraph"; content?: Array<{ type: "text"; text: string }> }>
} {
  return {
    type: "doc",
    content: text.split(/\r?\n/).map((line) => (
      line.length > 0
        ? { type: "paragraph", content: [{ type: "text", text: line }] }
        : { type: "paragraph" }
    )),
  }
}

function isNonEmptyParagraph(node: LegacyJsonNode): boolean {
  if (!Array.isArray(node.content) || node.content.length === 0) return false
  return node.content.some((child) => {
    if (!isJsonNode(child) || typeof child.type !== "string") return false
    if (child.type === "text") return typeof child.text === "string" && child.text.trim().length > 0
    return ALLOWED_INLINE_ATOMS.has(child.type)
  })
}

function extractInlinePlainText(nodes: unknown): string {
  if (!Array.isArray(nodes)) return ""
  let out = ""
  for (const raw of nodes) {
    if (!isJsonNode(raw) || typeof raw.type !== "string") continue
    if (raw.type === "text" && typeof raw.text === "string") {
      out += raw.text
    } else if (raw.type === "hardBreak") {
      out += "\n"
    } else if (ALLOWED_INLINE_ATOMS.has(raw.type)) {
      const label = typeof raw.attrs?.label === "string" ? raw.attrs.label : raw.type
      out += label
    }
  }
  return out
}

function extractComposerDraftPlainText(doc: unknown): string {
  if (!isJsonNode(doc) || doc.type !== "doc" || !Array.isArray(doc.content)) return ""
  return doc.content
    .map((block) => (isJsonNode(block) ? extractInlinePlainText(block.content) : ""))
    .join("\n")
}

function hasComposerDraftContent(doc: unknown): boolean {
  if (!isJsonNode(doc) || doc.type !== "doc" || !Array.isArray(doc.content)) return false
  return doc.content.some((block) => isJsonNode(block) && isNonEmptyParagraph(block))
}

export function subscribeComposerDraftPrefill(
  scope: string,
  listener: (doc: unknown) => void,
): () => void {
  let listeners = prefillListeners.get(scope)
  if (!listeners) {
    listeners = new Set()
    prefillListeners.set(scope, listeners)
  }
  listeners.add(listener)
  return () => {
    const current = prefillListeners.get(scope)
    if (!current) return
    current.delete(listener)
    if (current.size === 0) prefillListeners.delete(scope)
  }
}

export function prefillComposerDraft(scope: string, text: string): unknown | null {
  const normalized = text.trim()
  flushComposerDraft(scope)
  const existing = readComposerDraft(scope)
  if (!normalized) return existing

  const promptDoc = buildPlainTextComposerDoc(normalized)
  let nextDoc: unknown
  if (!existing || !hasComposerDraftContent(existing)) {
    nextDoc = promptDoc
  } else if (extractComposerDraftPlainText(existing).includes(normalized)) {
    nextDoc = existing
  } else {
    const existingBlocks = isJsonNode(existing) && Array.isArray(existing.content)
      ? [...existing.content]
      : []
    while (existingBlocks.length > 0) {
      const tail = existingBlocks.at(-1)
      if (isJsonNode(tail) && !isNonEmptyParagraph(tail)) {
        existingBlocks.pop()
      } else {
        break
      }
    }
    nextDoc = {
      type: "doc",
      content: [...existingBlocks, { type: "paragraph" }, ...promptDoc.content],
    }
  }

  writeComposerDraft(scope, nextDoc)
  const listeners = prefillListeners.get(scope)
  if (listeners) {
    for (const listener of [...listeners]) {
      listener(nextDoc)
    }
  }
  return nextDoc
}

export function hasUnflushedComposerDrafts(): boolean {
  if (pendingDrafts.size > 0) flushAllComposerDrafts({ silent: true })
  return failedDraftFlushScopes.size > 0 || pendingDrafts.size > 0
}

export function clearPendingComposerDrafts(): void {
  const hadBlocker = failedDraftFlushScopes.size > 0 || pendingDrafts.size > 0
  failedDraftFlushScopes.clear()
  if (pendingDrafts.size > 0) {
    for (const [, pending] of pendingDrafts) {
      clearTimeout(pending.timer)
    }
    pendingDrafts.clear()
    syncDraftLifecycleListeners()
  }
  if (hadBlocker) notifyAutoReloadBlockerChanged()
}
