import { unified, type Plugin } from "unified"
import remarkParse from "remark-parse"
import remarkGfm from "remark-gfm"
import type { Root } from "mdast"
import { cjk } from "@/lib/streamdown-cjk"

export type InlineMarkdownNode =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "strong" | "em" | "del"; children: InlineMarkdownNode[] }

const INLINE_MD_TRIGGER_RE = /[`*_~\\]/
const DISABLED_CONSTRUCTS = [
  "autolink", "blockQuote", "characterReference", "codeFenced", "codeIndented", "definition",
  "gfmFootnoteCall", "gfmFootnoteDefinition", "gfmPotentialFootnoteCall", "hardBreakEscape",
  "headingAtx", "htmlFlow", "htmlText", "labelEnd", "labelStartImage", "labelStartLink",
  "list", "setextUnderline", "table", "tasklistCheck", "thematicBreak",
]
const inlineOnlyDisablePlugin: Plugin<[], Root> = function (this: import("unified").Processor) {
  ;((this.data() as { micromarkExtensions?: unknown[] }).micromarkExtensions ??= []).push({ disable: { null: DISABLED_CONSTRUCTS } })
}
const processor = unified()
  .use(remarkParse).use(cjk.remarkPluginsBefore).use(remarkGfm, { singleTilde: false }).use(cjk.remarkPluginsAfter)
  .use(inlineOnlyDisablePlugin).freeze()

type MdastLike = { type: string; value?: string; children?: MdastLike[] }
function collectInlineNodes(nodes: readonly MdastLike[], out: InlineMarkdownNode[]): void {
  for (const node of nodes) {
    if (node.type === "inlineCode") {
      out.push({ type: "code", value: node.value ?? "" })
    } else if (node.type === "strong" || node.type === "emphasis" || node.type === "delete") {
      const children: InlineMarkdownNode[] = []
      if (node.children) collectInlineNodes(node.children, children)
      if (children.length > 0) out.push({ type: node.type === "emphasis" ? "em" : node.type === "delete" ? "del" : "strong", children })
    } else if (node.children) {
      collectInlineNodes(node.children, out)
    } else if (typeof node.value === "string" && node.value) {
      const prev = out[out.length - 1]
      if (prev?.type === "text") prev.value += node.value
      else out.push({ type: "text", value: node.value })
    }
  }
}

export function hasInlineMarkdownSyntax(text: string): boolean {
  return text.length > 0 && INLINE_MD_TRIGGER_RE.test(text)
}
export function parseInlineMarkdown(text: string): InlineMarkdownNode[] {
  if (!text) return []
  if (!INLINE_MD_TRIGGER_RE.test(text)) return [{ type: "text", value: text }]
  const normalized = text.replace(/\r?\n+/g, " ")
  const tree = processor.runSync(processor.parse(normalized)) as MdastLike
  const out: InlineMarkdownNode[] = []
  if (tree.children) collectInlineNodes(tree.children, out)
  return out.length > 0 ? out : [{ type: "text", value: normalized }]
}
