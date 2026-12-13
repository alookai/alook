import type { WorkToolCallBlock, WorkTurnBlock } from "@alook/shared"

const EMPTY_WORK_BLOCKS: readonly WorkTurnBlock[] = []
const MAX_THOUGHT_LINE_LENGTH = 84
const MAX_INLINE_TARGET_LENGTH = 56

const SHELL_WRAPPER_RE =
  /^(?:\/(?:usr\/)?bin\/|\/usr\/local\/bin\/|\/opt\/homebrew\/bin\/)?(?:zsh|bash|sh|dash|fish)\s+-[a-zA-Z]*c[a-zA-Z]*\s+([\s\S]+)$/
const LEADING_CD_RE = /^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*(?:&&|;)\s*([\s\S]+)$/
const LINE_SUFFIX_RE = /(:\d+(?::\d+)?)$/
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]*)$/
const COMPOUND_PROGRAMS = new Set(["git", "cargo", "docker", "kubectl", "gh", "go", "uv", "poetry"])
const PACKAGE_RUNNERS = new Set(["pnpm", "npm", "yarn", "bun"])
const DIRECT_EXEC_WRAPPERS = new Set(["npx", "bunx", "pnpx", "env", "sudo", "time"])

export function partitionTurnBlocks(blocks: readonly WorkTurnBlock[]): {
  workBlocks: readonly WorkTurnBlock[]
  finalTextBlocks: Array<{ text: string; index: number }>
} {
  let lastWorkIdx = -1
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    if (blocks[i]!.kind !== "text") {
      lastWorkIdx = i
      break
    }
  }
  const workBlocks = lastWorkIdx >= 0 ? blocks.slice(0, lastWorkIdx + 1) : EMPTY_WORK_BLOCKS
  const finalTextBlocks: Array<{ text: string; index: number }> = []
  for (let i = lastWorkIdx + 1; i < blocks.length; i += 1) {
    const block = blocks[i]!
    if (block.kind === "text" && block.text.trim().length > 0) {
      finalTextBlocks.push({ text: block.text, index: i })
    }
  }
  return { workBlocks, finalTextBlocks }
}

export function extractVisibleFinalText(blocks: readonly WorkTurnBlock[]): string {
  const { finalTextBlocks } = partitionTurnBlocks(blocks)
  if (finalTextBlocks.length === 0) return ""
  return finalTextBlocks.map((seg) => seg.text.trim()).join("\n\n")
}

export function formatWorkTurnCopyText(
  blocks: readonly WorkTurnBlock[],
  fallbackText?: string | null,
): string {
  const { workBlocks, finalTextBlocks } = partitionTurnBlocks(blocks)
  if (finalTextBlocks.length > 0) {
    return finalTextBlocks.map((seg) => seg.text.trim()).join("\n\n")
  }
  if (workBlocks.length === 0 && fallbackText?.trim()) {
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
  if (call.category === "command") {
    const program = call.target ? commandProgramName(call.target, workspaceCwd) : ""
    return program ? `Running ${program}` : "Running command"
  }
  if (call.category === "read") {
    const rel = call.target ? formatWorkspaceRelativePath(call.target, workspaceCwd) : ""
    return rel ? `Reading ${truncateInline(rel, MAX_INLINE_TARGET_LENGTH)}` : "Reading file"
  }
  if (call.category === "edit") {
    const rel = call.target ? formatWorkspaceRelativePath(call.target, workspaceCwd) : ""
    return rel ? `Editing ${truncateInline(rel, MAX_INLINE_TARGET_LENGTH)}` : "Editing file"
  }
  if (call.category === "search") {
    const target = call.target?.trim() ?? ""
    if (!target) return "Searching"
    if (target.startsWith("/")) {
      return `Searching ${truncateInline(formatWorkspaceRelativePath(target, workspaceCwd), MAX_INLINE_TARGET_LENGTH)}`
    }
    if ((target.startsWith("\"") && target.endsWith("\"")) || (target.startsWith("'") && target.endsWith("'"))) {
      return `Searching ${truncateInline(target, MAX_INLINE_TARGET_LENGTH)}`
    }
    return `Searching "${truncateInline(target, MAX_INLINE_TARGET_LENGTH - 2)}"`
  }
  const name = call.name.trim()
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
