import { isSilentWorkReplyText, type WorkTextBlock, type WorkToolCallBlock, type WorkTurnBlock } from "@alook/shared"

const MAX_THOUGHT_LINE_LENGTH = 84
const MAX_INLINE_TARGET_LENGTH = 56
const SUBSTANTIVE_REPLY_MIN_CHARS = 240

const SHELL_WRAPPER_RE =
  /^(?:\/(?:usr\/)?bin\/|\/usr\/local\/bin\/|\/opt\/homebrew\/bin\/)?(?:zsh|bash|sh|dash|fish)\s+-[a-zA-Z]*c[a-zA-Z]*\s+([\s\S]+)$/
const LEADING_CD_RE = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?:&&|;)\s*([\s\S]+)$/
const LINE_SUFFIX_RE = /(:\d+(?::\d+)?)$/
const LINE_RANGE_SUFFIX_RE = /(:\d+(?:[-:]\d+)?)$/
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)$/
const CODE_FENCE_RE = /(?:^|\n)\s*```/
const MARKDOWN_HEADING_RE = /(?:^|\n)\s*#{1,6}\s+\S/
const LIST_ITEM_LINE_RE = /^\s*(?:[-*+]\s+\S|\d+[.)]\s+\S)/
const TRAILING_NARRATION_RE = /(?::|：|…|\.\.\.)\s*$/
const COMPOUND_PROGRAMS = new Set(["git", "cargo", "docker", "kubectl", "gh", "go", "uv", "poetry"])
const PACKAGE_RUNNERS = new Set(["pnpm", "npm", "yarn", "bun"])
const DIRECT_EXEC_WRAPPERS = new Set(["npx", "bunx", "pnpx", "env", "sudo", "time"])

type WorkTurnProseBlock = WorkTextBlock & { index: number }

export type WorkTurnSegment =
  | { kind: "work"; blocks: WorkTurnBlock[]; startIndex: number }
  | { kind: "prose"; blocks: WorkTurnProseBlock[]; startIndex: number }

export type WorkTraceDisplayEntry =
  | { kind: "block"; block: WorkTurnBlock; index: number }
  | {
      kind: "tool_group"
      category: "read" | "search"
      calls: WorkToolCallBlock[]
      label: string
      key: string
    }

function hasMultiItemList(text: string): boolean {
  let listItemCount = 0
  for (const line of text.split(/\r?\n/)) {
    if (LIST_ITEM_LINE_RE.test(line)) {
      listItemCount += 1
      if (listItemCount >= 2) return true
    }
  }
  return false
}

function countSentences(text: string): number {
  let count = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!
    if (ch === "。" || ch === "！" || ch === "？") {
      count += 1
      continue
    }
    if (ch === "." || ch === "!" || ch === "?") {
      const prev = i > 0 ? text[i - 1] : ""
      const next = text[i + 1]
      if (ch === "." && /\d/.test(prev ?? "") && /\d/.test(next ?? "")) continue
      if (ch === "." && (prev === "." || next === ".")) continue
      if (next === undefined || /\s/.test(next)) {
        count += 1
      }
    }
  }
  return count
}

export function isSubstantiveIntermediateReply(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (CODE_FENCE_RE.test(trimmed) || MARKDOWN_HEADING_RE.test(trimmed) || hasMultiItemList(trimmed)) {
    return true
  }
  if (TRAILING_NARRATION_RE.test(trimmed)) return false
  if (trimmed.length < SUBSTANTIVE_REPLY_MIN_CHARS) return false
  if (/\n\s*\n/.test(trimmed)) return true
  return countSentences(trimmed) >= 2
}

const partitionTurnBlocksCache = new WeakMap<readonly WorkTurnBlock[], WorkTurnSegment[]>()

export function partitionTurnBlocks(blocks: readonly WorkTurnBlock[]): WorkTurnSegment[] {
  const cached = partitionTurnBlocksCache.get(blocks)
  if (cached) return cached
  let lastWorkIdx = -1
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (blocks[i]!.kind !== "text") {
      lastWorkIdx = i
      break
    }
  }

  const segments: WorkTurnSegment[] = []
  const pushWork = (block: WorkTurnBlock, index: number) => {
    const prev = segments.at(-1)
    if (prev?.kind === "work") {
      prev.blocks.push(block)
    } else {
      segments.push({ kind: "work", blocks: [block], startIndex: index })
    }
  }
  const pushProse = (block: WorkTextBlock, index: number) => {
    const entry: WorkTurnProseBlock = { kind: "text", text: block.text, index }
    const prev = segments.at(-1)
    if (prev?.kind === "prose") {
      prev.blocks.push(entry)
    } else {
      segments.push({ kind: "prose", blocks: [entry], startIndex: index })
    }
  }

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!
    if (block.kind !== "text") {
      pushWork(block, i)
      continue
    }
    if (block.text.trim().length === 0 || isSilentWorkReplyText(block.text)) continue
    if (i > lastWorkIdx || isSubstantiveIntermediateReply(block.text)) {
      pushProse(block, i)
    } else {
      pushWork(block, i)
    }
  }

  partitionTurnBlocksCache.set(blocks, segments)
  return segments
}

export function extractVisibleFinalText(blocks: readonly WorkTurnBlock[]): string {
  const segments = partitionTurnBlocks(blocks)
  const proseTexts: string[] = []
  for (const segment of segments) {
    if (segment.kind !== "prose") continue
    for (const block of segment.blocks) {
      const trimmed = block.text.trim()
      if (trimmed) proseTexts.push(trimmed)
    }
  }
  return proseTexts.join("\n\n")
}

export function formatWorkTurnCopyText(
  blocks: readonly WorkTurnBlock[],
  fallbackText?: string | null,
): string {
  const visible = extractVisibleFinalText(blocks)
  if (visible) return visible
  const segments = partitionTurnBlocks(blocks)
  if (segments.length === 0 && fallbackText?.trim() && !isSilentWorkReplyText(fallbackText)) {
    return fallbackText.trim()
  }
  return ""
}

export function formatTurnDuration(ms: number | null | undefined): string | null {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return null
  if (ms < 1000) return "<1s"
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
}

function normalizeMacPath(rawPath: string): string {
  let normalized = rawPath.trim()
  if (!normalized) return ""
  if (normalized === "/private/tmp" || normalized.startsWith("/private/tmp/")) {
    normalized = normalized.slice("/private".length)
  } else if (normalized === "/private/var" || normalized.startsWith("/private/var/")) {
    normalized = normalized.slice("/private".length)
  }
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, "")
  }
  return normalized
}

function formatWorkspaceRelativePath(
  rawPath: string,
  workspaceCwd?: string | null,
): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ""

  const suffixMatch = LINE_SUFFIX_RE.exec(trimmed)
  const lineSuffix = suffixMatch ? suffixMatch[1]! : ""
  const basePath = lineSuffix ? trimmed.slice(0, -lineSuffix.length) : trimmed
  const normPath = normalizeMacPath(basePath)

  const normCwd = workspaceCwd ? normalizeMacPath(workspaceCwd) : ""
  if (normCwd) {
    if (normPath === normCwd) return `.${lineSuffix}`
    if (normCwd !== "/" && normPath.startsWith(`${normCwd}/`)) {
      return `${normPath.slice(normCwd.length + 1)}${lineSuffix}`
    }
  }

  return `${normPath}${lineSuffix}`
}

function normalizeReadGroupPath(rawPath: string | undefined, workspaceCwd?: string | null): string {
  if (!rawPath?.trim()) return ""
  const trimmed = rawPath.trim()
  const rangeMatch = LINE_RANGE_SUFFIX_RE.exec(trimmed)
  const stripped = rangeMatch ? trimmed.slice(0, -rangeMatch[1]!.length) : trimmed
  return formatWorkspaceRelativePath(stripped, workspaceCwd)
}

function formatToolGroupLabel(
  category: "read" | "search",
  calls: readonly WorkToolCallBlock[],
  workspaceCwd?: string | null,
): string {
  if (category === "search") {
    return `Searched ${calls.length} queries`
  }
  const uniqueFiles = new Set<string>()
  let resolvedCount = 0
  for (const call of calls) {
    const normalized = normalizeReadGroupPath(call.target, workspaceCwd)
    if (normalized) {
      uniqueFiles.add(normalized)
      resolvedCount += 1
    }
  }
  if (uniqueFiles.size === 1 && resolvedCount === calls.length) {
    return `Read ${calls.length} times`
  }
  const fileCount = uniqueFiles.size > 0 && resolvedCount === calls.length ? uniqueFiles.size : calls.length
  return `Read ${fileCount} files`
}

function isGroupableReadOrSearch(
  block: WorkTurnBlock,
): block is WorkToolCallBlock & { category: "read" | "search" } {
  return (
    block.kind === "tool_call"
    && block.status === "completed"
    && (block.category === "read" || block.category === "search")
  )
}

export function groupWorkTraceBlocks(
  workBlocks: readonly WorkTurnBlock[],
  workspaceCwd?: string | null,
): WorkTraceDisplayEntry[] {
  const entries: WorkTraceDisplayEntry[] = []
  let i = 0
  while (i < workBlocks.length) {
    const block = workBlocks[i]!
    if (!isGroupableReadOrSearch(block)) {
      entries.push({ kind: "block", block, index: i })
      i += 1
      continue
    }
    const category = block.category
    const run: WorkToolCallBlock[] = [block]
    let cursor = i + 1
    while (cursor < workBlocks.length) {
      const next = workBlocks[cursor]!
      if (isGroupableReadOrSearch(next) && next.category === category) {
        run.push(next)
        cursor += 1
      } else {
        break
      }
    }
    if (run.length >= 2) {
      entries.push({
        kind: "tool_group",
        category,
        calls: run,
        label: formatToolGroupLabel(category, run, workspaceCwd),
        key: `group:${category}:${run[0]!.callId}`,
      })
    } else {
      entries.push({ kind: "block", block, index: i })
    }
    i = cursor
  }
  return entries
}

function unwrapOuterQuotes(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length < 2) return trimmed
  const first = trimmed[0]
  const last = trimmed[trimmed.length - 1]
  if (first === "\"" && last === "\"") {
    return trimmed
      .slice(1, -1)
      .replace(/\\(["\\$`])/g, "$1")
      .trim()
  }
  if (first === "'" && last === "'") {
    return trimmed
      .slice(1, -1)
      .replace(/'\\''/g, "'")
      .trim()
  }
  return trimmed
}

function stripShellWrapper(
  cmd: string,
  workspaceCwd?: string | null,
): string {
  let current = cmd.trim()
  if (!current) return ""

  for (let depth = 0; depth < 3; depth += 1) {
    const match = SHELL_WRAPPER_RE.exec(current)
    if (!match) break
    const unwrapped = unwrapOuterQuotes(match[1]!)
    if (!unwrapped || unwrapped === current) break
    current = unwrapped
  }

  const cdMatch = LEADING_CD_RE.exec(current)
  if (cdMatch) {
    const cdTarget = (cdMatch[1] ?? cdMatch[2] ?? cdMatch[3] ?? "").trim()
    const rest = cdMatch[4]!.trim()
    const normCwd = workspaceCwd ? normalizeMacPath(workspaceCwd) : ""
    const normCd = normalizeMacPath(cdTarget)
    const isTrivialCd =
      cdTarget === "."
      || (Boolean(normCwd) && normCd === normCwd)
    if (isTrivialCd && rest) {
      current = rest
    }
  }

  return current
}

function tokenizeFirstCommandSegment(cmd: string): string[] {
  const firstLine = cmd.split(/\r?\n/, 1)[0]?.trim() ?? ""
  if (!firstLine) return []
  const tokens: string[] = []
  let current = ""
  let quote: "\"" | "'" | null = null

  for (let i = 0; i < firstLine.length; i += 1) {
    const ch = firstLine[i]!
    if (quote) {
      if (ch === "\\" && quote === "\"" && i + 1 < firstLine.length) {
        current += firstLine[i + 1]!
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
        continue
      }
      current += ch
      continue
    }
    if (ch === "\"" || ch === "'") {
      quote = ch
      continue
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      if (current) tokens.push(current)
      break
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current)
        current = ""
      }
      continue
    }
    current += ch
  }
  if (current) tokens.push(current)
  return tokens
}

function baseBinaryName(token: string): string {
  const slashIdx = token.lastIndexOf("/")
  return slashIdx >= 0 ? token.slice(slashIdx + 1) : token
}

function truncateInline(text: string, maxLength: number): string {
  const collapsed = text.replace(/\s+/g, " ").trim()
  if (collapsed.length <= maxLength) return collapsed
  const slice = collapsed.slice(0, maxLength - 1)
  const lastSpace = slice.lastIndexOf(" ")
  const trimmed = lastSpace > maxLength * 0.55 ? slice.slice(0, lastSpace) : slice
  return `${trimmed.trimEnd()}…`
}

function commandProgramName(
  cmd: string,
  workspaceCwd?: string | null,
): string {
  const cleaned = stripShellWrapper(cmd, workspaceCwd)
  const tokens = tokenizeFirstCommandSegment(cleaned)
  if (tokens.length === 0) return ""

  let idx = 0
  while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx]!)) {
    idx += 1
  }
  while (idx < tokens.length && DIRECT_EXEC_WRAPPERS.has(baseBinaryName(tokens[idx]!))) {
    idx += 1
    while (idx < tokens.length && tokens[idx]!.startsWith("-")) {
      idx += 1
    }
    while (idx < tokens.length && ENV_ASSIGNMENT_RE.test(tokens[idx]!)) {
      idx += 1
    }
  }
  if (idx >= tokens.length) return ""

  const bin = baseBinaryName(tokens[idx]!)
  if (PACKAGE_RUNNERS.has(bin)) {
    let cursor = idx + 1
    while (cursor < tokens.length && tokens[cursor]!.startsWith("-")) {
      const flag = tokens[cursor]!
      cursor += 1
      if ((flag === "--filter" || flag === "-F" || flag === "-C" || flag === "--dir" || flag === "--workspace" || flag === "-w") && cursor < tokens.length) {
        cursor += 1
      }
    }
    const sub = tokens[cursor]
    if (!sub) return bin
    if (sub === "exec" || sub === "dlx" || sub === "x") {
      const execTarget = tokens[cursor + 1]
      return execTarget ? truncateInline(baseBinaryName(execTarget), 36) : bin
    }
    if (sub === "run" && tokens[cursor + 1]) {
      return truncateInline(`${bin} ${tokens[cursor + 1]!}`, 36)
    }
    return truncateInline(`${bin} ${sub}`, 36)
  }

  if (COMPOUND_PROGRAMS.has(bin)) {
    let cursor = idx + 1
    while (cursor < tokens.length && tokens[cursor]!.startsWith("-")) {
      const flag = tokens[cursor]!
      cursor += 1
      if ((flag === "-C" || flag === "--git-dir" || flag === "--work-tree" || flag === "-n" || flag === "--namespace") && cursor < tokens.length) {
        cursor += 1
      }
    }
    const sub = tokens[cursor]
    if (sub && !sub.startsWith("-")) {
      return truncateInline(`${bin} ${sub}`, 36)
    }
  }

  return truncateInline(bin, 36)
}

export function formatToolDisplayTarget(
  call: Pick<WorkToolCallBlock, "category" | "target">,
  workspaceCwd?: string | null,
): string | undefined {
  const raw = call.target?.trim()
  if (!raw) return undefined
  if (call.category === "command") {
    return stripShellWrapper(raw, workspaceCwd)
  }
  if (call.category === "edit" || call.category === "read") {
    return formatWorkspaceRelativePath(raw, workspaceCwd)
  }
  if (raw.startsWith("/")) {
    return formatWorkspaceRelativePath(raw, workspaceCwd)
  }
  return raw
}

export function formatLiveToolStatus(
  call: WorkToolCallBlock,
  workspaceCwd?: string | null,
): string {
  const name = call.name.trim()
  if (call.category === "command") {
    const program = call.target ? commandProgramName(call.target, workspaceCwd) : ""
    return program ? `Running ${program}` : name ? `Running ${name}` : "Running command"
  }
  if (call.category === "read") {
    const rel = call.target ? formatWorkspaceRelativePath(call.target, workspaceCwd) : ""
    return rel ? `Reading ${truncateInline(rel, MAX_INLINE_TARGET_LENGTH)}` : name ? `Running ${name}` : "Reading file"
  }
  if (call.category === "edit") {
    const rel = call.target ? formatWorkspaceRelativePath(call.target, workspaceCwd) : ""
    return rel ? `Editing ${truncateInline(rel, MAX_INLINE_TARGET_LENGTH)}` : name ? `Running ${name}` : "Editing file"
  }
  if (call.category === "search") {
    const target = call.target?.trim() ?? ""
    if (!target) return name ? `Running ${name}` : "Searching"
    if (target.startsWith("/")) {
      return `Searching ${truncateInline(formatWorkspaceRelativePath(target, workspaceCwd), MAX_INLINE_TARGET_LENGTH)}`
    }
    if ((target.startsWith("\"") && target.endsWith("\"")) || (target.startsWith("'") && target.endsWith("'"))) {
      return `Searching ${truncateInline(target, MAX_INLINE_TARGET_LENGTH)}`
    }
    return `Searching "${truncateInline(target, MAX_INLINE_TARGET_LENGTH - 2)}"`
  }
  const target = formatToolDisplayTarget(call, workspaceCwd)
  if (name && target) {
    return `${name} ${truncateInline(target, MAX_INLINE_TARGET_LENGTH)}`
  }
  return name ? `Running ${name}` : "Working"
}

function stripMarkdownTokens(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$|[.,!?;:。！？；：])/g, "$1$2")
    .replace(/^\s*(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+[.)]\s+)/, "")
    .replace(/\s+/g, " ")
    .trim()
}

function extractFirstSentence(text: string): string {
  const cleaned = stripMarkdownTokens(text)
  if (!cleaned) return ""

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!
    if (ch === "。" || ch === "！" || ch === "？") {
      return cleaned.slice(0, i).trim()
    }
    if (ch === "." || ch === "!" || ch === "?") {
      const next = cleaned[i + 1]
      const prev = i > 0 ? cleaned[i - 1] : ""
      if (ch === "." && /\d/.test(prev ?? "") && /\d/.test(next ?? "")) continue
      if (next === undefined || /\s/.test(next)) {
        return cleaned.slice(0, i).trim()
      }
    }
  }
  return cleaned
}

function finalizeThoughtHeadline(raw: string): string | null {
  const cleaned = stripMarkdownTokens(raw).replace(/[:：.。]+$/, "").trim()
  if (cleaned.length < 2) return null
  const truncated = truncateInline(cleaned, MAX_THOUGHT_LINE_LENGTH)
  if (/[…!?！？]$/.test(truncated) || truncated.endsWith("...")) {
    return truncated
  }
  return `${truncated}…`
}

export function extractLiveThoughtLine(text: string): string | null {
  const trimmed = text.trim()
  if (!trimmed) return null

  const headingMatches: Array<{ index: number; text: string }> = []
  const lineBoldRe = /(?:^|\n)\s*(?:#{1,6}\s+)?\*\*([^*\n]{2,120}?)\*\*/g
  let match: RegExpExecArray | null
  while ((match = lineBoldRe.exec(trimmed)) !== null) {
    headingMatches.push({ index: match.index, text: match[1]! })
  }
  const mdHeadingRe = /(?:^|\n)\s*#{1,6}\s+([^\n]{2,120})/g
  while ((match = mdHeadingRe.exec(trimmed)) !== null) {
    headingMatches.push({ index: match.index, text: match[1]! })
  }

  if (headingMatches.length > 0) {
    headingMatches.sort((a, b) => a.index - b.index)
    for (let i = headingMatches.length - 1; i >= 0; i -= 1) {
      const headline = finalizeThoughtHeadline(headingMatches[i]!.text)
      if (headline) return headline
    }
  }

  const inlineBoldRe = /\*\*([^*\n]{3,100}?)\*\*/g
  let lastInlineBold: string | null = null
  while ((match = inlineBoldRe.exec(trimmed)) !== null) {
    lastInlineBold = match[1]!
  }
  if (lastInlineBold) {
    const headline = finalizeThoughtHeadline(lastInlineBold)
    if (headline) return headline
  }

  const firstParagraph = trimmed
    .split(/\n+/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !line.startsWith("```"))
  if (!firstParagraph) return null

  return finalizeThoughtHeadline(extractFirstSentence(firstParagraph))
}
