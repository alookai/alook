import { unified, type Plugin, type PluggableList } from "unified"
import remarkParse from "remark-parse"
import remarkGfm from "remark-gfm"
import remarkBreaks from "remark-breaks"
import type { Root } from "mdast"
import { formatHandle } from "./discriminator"
import {
  isMentionEndBoundary,
  isMentionStartBoundary,
  type MentionCandidate,
  type MentionType,
} from "./community-mentions"
import remarkCjkFriendly from "remark-cjk-friendly"
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough"
import remarkMath from "remark-math"
import { chatSyntaxPlugin, type MentionNode } from "./chat-syntax-plugin"
import {
  AUTOLINK_START_RE,
  GFM_TABLE_DELIMITER_LINE_RE,
  POTENTIAL_ANGLE_AUTOLINK_RE,
  collectTopLevelFencedCodeBlock,
  findMatchingBacktickClose,
  getCodeFenceOpener,
  isHorizontalSpace,
  matchInlineQuote,
  matchSimpleImage,
  matchSimpleLink,
  skipLeadingIndent,
  skipLiteralBracket,
  splitLfLinesFailClosed,
} from "./chat-markdown-scan"

// Disable legacy CommonMark constructs that frequently misparse ordinary chat
// prose and pasted code:
// - `codeIndented`: 4-space indented lines after a blank line split pasted code
//   into prose + gray code blocks; use explicit ``` / ~~~ fences instead.
// - `setextUnderline`: `---` / `===` under a paragraph turns prose into huge
//   headings; standalone `---` still renders a thematic break (<hr>).
// - `definition`: `[label]: https://...` silently vanishes from rendered output.
// - `htmlFlow` / `htmlText`: raw `<tag>` blocks/spans swallow chat syntax
//   (mentions, channel refs, line breaks); `<https://...>` autolinks are a
//   separate construct (`autolink`) and stay enabled.
const chatMarkdownDisablePlugin: Plugin<[], Root> = function chatMarkdownDisablePlugin(
  this: import("unified").Processor,
) {
  const settings = this.data() as { micromarkExtensions?: unknown[] }
  const micromarkExtensions = (settings.micromarkExtensions ??= [])
  micromarkExtensions.push({
    disable: {
      null: ["codeIndented", "setextUnderline", "definition", "htmlFlow", "htmlText"],
    },
  })
}

export const CHAT_REMARK_PLUGINS: PluggableList = [
  chatMarkdownDisablePlugin,
  [remarkGfm, { singleTilde: false }],
  chatSyntaxPlugin,
  remarkBreaks,
]

export const chatMarkdownProcessor = unified()
  .use(remarkParse)
  .use(remarkCjkFriendly)
  .use(CHAT_REMARK_PLUGINS)
  .use(remarkCjkFriendlyGfmStrikethrough, { singleTilde: false })
  .use(remarkMath, { singleDollarTextMath: false })
  .freeze()

const DISCRIMINATOR_CANDIDATE_RE = /#\d{4}/
const EMAIL_LOCAL_CHAR_RE = /[A-Za-z0-9._+-]/
const CONTAINER_PREFIX_RE = /^(?:>|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$))/

function scanMentionLine(line: string, mentions: MentionNode[], hasTable: boolean): boolean {
  if (POTENTIAL_ANGLE_AUTOLINK_RE.test(line)) return false
  if (hasTable && line.includes("|") && (line.includes("`") || line.includes("["))) return false
  const n = line.length
  let lastMentionEnd = -1
  let sawEmailInToken = false
  let nextHash = -2
  let nextAt = -2
  let i = 0

  while (i < n) {
    const c = line.charCodeAt(i)
    if (c <= 32) {
      sawEmailInToken = false
      i += 1
      continue
    }
    if (c === 92) return false
    if (c === 96) {
      let run = 0
      while (i + run < n && line.charCodeAt(i + run) === 96) run += 1
      const closeEnd = findMatchingBacktickClose(line, i + run, run)
      if (closeEnd === -1) return false
      i = closeEnd
      continue
    }
    if (c === 33 && i + 1 < n && line.charCodeAt(i + 1) === 91) {
      const img = matchSimpleImage(line, i)
      if (!img) return false
      i = img.end
      continue
    }
    if (c === 91) {
      if (line.startsWith("[[> ", i)) {
        const quote = matchInlineQuote(line, i)
        if (!quote) return false
        i = quote.end
        continue
      }
      const link = matchSimpleLink(line, i)
      if (link) { i = link.end; continue }
      const litEnd = skipLiteralBracket(line, i)
      if (litEnd === -1) return false
      i = litEnd
      continue
    }
    if ((c === 104 || c === 72 || c === 119 || c === 87) && AUTOLINK_START_RE.test(line.slice(i, i + 8))) {
      let end = i + 4
      while (end < n && line.charCodeAt(end) > 32) {
        const ch = line.charCodeAt(end)
        if (ch === 64 || ch === 96 || ch === 91) return false
        end += 1
      }
      i = end
      continue
    }
    if (c === 64) {
      if (i === lastMentionEnd || sawEmailInToken) return false
      const prev = i > 0 ? line[i - 1]! : ""
      const prevIsEmailLocal = prev.length > 0 && EMAIL_LOCAL_CHAR_RE.test(prev)
      if (prevIsEmailLocal) sawEmailInToken = true
      if (prev === "_" || prev === "|") return false
      if (prev !== "/" && isMentionStartBoundary(line.slice(Math.max(0, i - 2), i))) {
        if (nextHash !== -1 && nextHash <= i) nextHash = line.indexOf("#", i + 1)
        if (nextAt !== -1 && nextAt <= i) nextAt = line.indexOf("@", i + 1)
        const hash = nextHash
        if (hash !== -1 && (nextAt === -1 || hash < nextAt) && hash > i + 1 && !isHorizontalSpace(line.charCodeAt(hash - 1))) {
          let d = hash + 1
          while (d < n && line.charCodeAt(d) >= 48 && line.charCodeAt(d) <= 57) d += 1
          if (d - (hash + 1) >= 4) {
            const name = line.slice(i + 1, hash)
            if (name.includes("[") || name.includes("]") || name.includes("`") || name.includes("|") || name.includes("\\")) return false
            if (d < n && (line.charCodeAt(d) === 95 || line.charCodeAt(d) === 124)) return false
            if (isMentionEndBoundary(line.slice(d, d + 2))) {
              if (prevIsEmailLocal && name.includes(".")) return false
              mentions.push({ type: "mention", value: `@${name}`, everyone: false, discriminator: line.slice(hash + 1, d) })
              lastMentionEnd = d
              i = d
              continue
            }
            if (AUTOLINK_START_RE.test(line.slice(d, d + 8))) return false
          }
        }
        if (line.startsWith("@everyone", i)) {
          const endPos = i + 9
          if (endPos < n && (line.charCodeAt(endPos) === 95 || line.charCodeAt(endPos) === 124)) return false
          if (isMentionEndBoundary(line.slice(endPos, endPos + 2))) {
            if (endPos < n && (line.charCodeAt(endPos) === 64 || (line.charCodeAt(endPos) === 46 && prevIsEmailLocal))) {
              return false
            }
            mentions.push({ type: "mention", value: "@everyone", everyone: true })
            lastMentionEnd = -1
            i = endPos
            continue
          }
          if (AUTOLINK_START_RE.test(line.slice(endPos, endPos + 8))) return false
        }
      }
    }
    i += 1
  }
  return true
}

function scanChatMentionsFast(content: string): MentionNode[] | null {
  if (content.includes("$$") || content.includes("[^")) return null
  const lines = splitLfLinesFailClosed(content)
  if (!lines) return null
  let checkedTable = false
  let hasTable = false
  const contentHasTable = () => {
    if (!checkedTable) {
      checkedTable = true
      hasTable = content.includes("|") && GFM_TABLE_DELIMITER_LINE_RE.test(content)
    }
    return hasTable
  }

  let lastAtLine = lines.length - 1
  while (lastAtLine > 0 && !lines[lastAtLine]!.includes("@")) lastAtLine -= 1

  const mentions: MentionNode[] = []
  let idx = 0
  while (idx <= lastAtLine) {
    const line = lines[idx]!
    const indent = skipLeadingIndent(line, 0, line.length)
    if ((line.includes("```") || line.includes("~~~")) && CONTAINER_PREFIX_RE.test(line.slice(indent))) {
      return null
    }
    const fence = getCodeFenceOpener(line, indent)
    if (fence) {
      if (indent > 0) return null
      idx = collectTopLevelFencedCodeBlock(lines, idx + 1, fence.charCode, fence.len)
      continue
    }
    if (line.includes("@")) {
      const hasTableRisk = line.includes("|") && (line.includes("`") || line.includes("["))
        ? contentHasTable()
        : false
      if (!scanMentionLine(line, mentions, hasTableRisk)) return null
    } else if (line.includes("`") || line.includes("[")) {
      for (let i = 0; i < line.length; ) {
        const c = line.charCodeAt(i)
        if (c === 92) return null
        if (c === 96) {
          let run = 0
          while (i + run < line.length && line.charCodeAt(i + run) === 96) run += 1
          const closeEnd = findMatchingBacktickClose(line, i + run, run)
          if (closeEnd === -1) return null
          i = closeEnd
        } else if (c === 91) {
          if (line.startsWith("[[> ", i)) {
            const quote = matchInlineQuote(line, i)
            if (!quote) return null
            i = quote.end
            continue
          }
          const link = matchSimpleLink(line, i)
          if (link) { i = link.end; continue }
          const litEnd = skipLiteralBracket(line, i)
          if (litEnd === -1) return null
          i = litEnd
        } else {
          i += 1
        }
      }
    }
    idx += 1
  }
  return mentions
}

function parsedMentionsViaAst(content: string): MentionNode[] {
  const tree = chatMarkdownProcessor.runSync(chatMarkdownProcessor.parse(content)) as Root
  const mentions: MentionNode[] = []
  function visit(node: { type: string; children?: unknown[] }): void {
    if (node.type === "mention") mentions.push(node as MentionNode)
    if (node.children) {
      for (const child of node.children) visit(child as Parameters<typeof visit>[0])
    }
  }
  visit(tree)
  return mentions
}

function parsedMentions(content: string): MentionNode[] {
  if (!content.includes("@")) return []
  return scanChatMentionsFast(content) ?? parsedMentionsViaAst(content)
}

export function detectChatMentionType(content: string): MentionType | undefined {
  if (!content.includes("@everyone")) return undefined
  return parsedMentions(content).some((node) => node.everyone) ? "everyone" : undefined
}

export function extractChatMentionHandles(content: string): Array<{ name: string; discriminator: string }> {
  if (!content.includes("@") || !DISCRIMINATOR_CANDIDATE_RE.test(content)) return []
  const seen = new Set<string>()
  const handles: Array<{ name: string; discriminator: string }> = []
  for (const node of parsedMentions(content)) {
    if (node.everyone || !node.discriminator) continue
    const name = node.value.startsWith("@") ? node.value.slice(1) : node.value
    if (!name) continue
    const key = `${name.toLowerCase()}#${node.discriminator}`
    if (seen.has(key)) continue
    seen.add(key)
    handles.push({ name, discriminator: node.discriminator })
  }
  return handles
}

export function extractChatMentionedUserIds(content: string, candidates: MentionCandidate[]): string[] {
  if (candidates.length === 0 || !content.includes("@") || !DISCRIMINATOR_CANDIDATE_RE.test(content)) return []
  const byHandle = new Map<string, string>()
  for (const candidate of candidates) {
    if (!candidate.name || !candidate.discriminator) continue
    const handle = `@${formatHandle(candidate.name, candidate.discriminator)}`.toLowerCase()
    if (!byHandle.has(handle)) byHandle.set(handle, candidate.userId)
  }
  const found = new Set<string>()
  for (const node of parsedMentions(content)) {
    if (node.everyone || !node.discriminator) continue
    const userId = byHandle.get(`${node.value}#${node.discriminator}`.toLowerCase())
    if (userId) found.add(userId)
  }
  return [...found]
}
