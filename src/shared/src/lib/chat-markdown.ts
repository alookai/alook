import { unified, type Plugin, type PluggableList } from "unified"
import remarkParse from "remark-parse"
import remarkGfm from "remark-gfm"
import remarkBreaks from "remark-breaks"
import type { Root } from "mdast"
import { formatHandle } from "./discriminator"
import type { MentionCandidate, MentionType } from "./community-mentions"
import remarkCjkFriendly from "remark-cjk-friendly"
import remarkCjkFriendlyGfmStrikethrough from "remark-cjk-friendly-gfm-strikethrough"
import remarkMath from "remark-math"
import { chatSyntaxPlugin, type MentionNode } from "./chat-syntax-plugin"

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

function parsedMentions(content: string): MentionNode[] {
  if (!content.includes("@")) return []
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

const DISCRIMINATOR_CANDIDATE_RE = /#\d{4}/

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
