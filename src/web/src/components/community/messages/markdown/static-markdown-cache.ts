"use client"

import { createElement, Fragment, memo, type ComponentType, type ReactNode } from "react"
import type { Element as HastElement, Root as HastRoot, RootContent as HastContent } from "hast"
import { toHast, type Handlers as MdastToHastHandlers } from "mdast-util-to-hast"
import remarkParse from "remark-parse"
import { Block, parseMarkdownIntoBlocks, type BlockProps, type Components } from "streamdown"
import { unified, type PluggableList } from "unified"

const MAX_CACHE_ENTRIES = 500
const blocksCache = new Map<string, string[]>()
const hastCache = new Map<string, HastRoot>()

function getLru<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key)
  if (value === undefined) return undefined
  cache.delete(key)
  cache.set(key, value)
  return value
}

function setLru<K, V>(cache: Map<K, V>, key: K, value: V): void {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, value)
  if (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

export function cachedParseMarkdownIntoBlocks(markdown: string): string[] {
  const cached = getLru(blocksCache, markdown)
  if (cached) return cached
  const parsed = parseMarkdownIntoBlocks(markdown)
  setLru(blocksCache, markdown, parsed)
  return parsed
}

function replaceLiteralHtmlNodes(node: { type?: string; value?: string; children?: Array<{ type?: string; value?: string; children?: unknown[] }> }) {
  const children = node.children
  if (!Array.isArray(children)) return
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!
    if (child.type === "html") {
      children[i] = { type: "text", value: child.value ?? "" }
    } else if (child.children) {
      replaceLiteralHtmlNodes(child as typeof node)
    }
  }
}

function literalHtmlFallbackPlugin() {
  return (tree: unknown) => {
    replaceLiteralHtmlNodes(tree as Parameters<typeof replaceLiteralHtmlNodes>[0])
  }
}

function createRemarkProcessor(remarkPlugins: PluggableList) {
  return unified()
    .use(remarkParse)
    .use(remarkPlugins)
    .use(literalHtmlFallbackPlugin)
    .freeze()
}

function createRehypeProcessor(rehypePlugins: PluggableList) {
  return unified()
    .use(rehypePlugins)
    .freeze()
}

type ProcessorPair = {
  remarkProcessor: ReturnType<typeof createRemarkProcessor>
  rehypeProcessor: ReturnType<typeof createRehypeProcessor>
  handlers: MdastToHastHandlers | undefined
}

const fnIds = new WeakMap<object, number>()
let nextFnId = 1

function getObjectId(obj: object): number {
  let id = fnIds.get(obj)
  if (id === undefined) {
    id = nextFnId++
    fnIds.set(obj, id)
  }
  return id
}

function getPluginsSignature(plugins: PluggableList): string {
  const parts: string[] = []
  for (let i = 0; i < plugins.length; i += 1) {
    const entry = plugins[i]
    if (Array.isArray(entry)) {
      const head = entry[0]
      const headId = (typeof head === "function" || (typeof head === "object" && head !== null)) ? getObjectId(head) : String(head)
      const opt = entry[1]
      const optId = opt && typeof opt === "object" ? getObjectId(opt) : String(opt ?? "")
      parts.push(`[${headId},${optId}]`)
    } else if (typeof entry === "function" || (typeof entry === "object" && entry !== null)) {
      parts.push(String(getObjectId(entry)))
    } else {
      parts.push(String(entry))
    }
  }
  return parts.join(",")
}

const MAX_PROCESSOR_PAIRS = 64
const processorPairCache = new Map<string, ProcessorPair>()

function getProcessorPair(
  pipelineKey: string,
  remarkPlugins: PluggableList,
  rehypePlugins: PluggableList,
  handlers: MdastToHastHandlers | undefined,
): ProcessorPair {
  const existing = getLru(processorPairCache, pipelineKey)
  if (existing) return existing

  const remarkProcessor = createRemarkProcessor(remarkPlugins)
  const rehypeProcessor = createRehypeProcessor(rehypePlugins)
  const created: ProcessorPair = { remarkProcessor, rehypeProcessor, handlers }
  processorPairCache.set(pipelineKey, created)
  if (processorPairCache.size > MAX_PROCESSOR_PAIRS) {
    const oldest = processorPairCache.keys().next().value
    if (oldest !== undefined) processorPairCache.delete(oldest)
  }
  return created
}

const HAST_ATTR_TO_REACT: Record<string, string> = {
  className: "className",
  htmlFor: "htmlFor",
  colSpan: "colSpan",
  rowSpan: "rowSpan",
  tabIndex: "tabIndex",
  readOnly: "readOnly",
  contentEditable: "contentEditable",
  crossOrigin: "crossOrigin",
  referrerPolicy: "referrerPolicy",
  ariaHidden: "aria-hidden",
  ariaLabel: "aria-label",
  ariaLabelledBy: "aria-labelledby",
  ariaDescribedBy: "aria-describedby",
}

const VOID_HTML_TAGS = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr",
])
const TABLE_STRUCTURAL_TAGS = new Set(["table", "thead", "tbody", "tfoot", "tr", "colgroup"])

function toKebabAttr(prefix: "data" | "aria", prop: string): string {
  const rest = prop.slice(prefix.length)
  return `${prefix}-${rest.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`).replace(/^-/, "")}`
}

function mapHastProps(element: HastElement): Record<string, unknown> {
  const props: Record<string, unknown> = {}
  const raw = element.properties
  if (!raw) return props
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null || value === false) continue
    if (key === "dangerouslySetInnerHTML" || (key.length > 2 && key.startsWith("on") && key[2] === key[2]!.toUpperCase())) {
      continue
    }
    if (key === "className") {
      props.className = Array.isArray(value) ? value.join(" ") : String(value)
      continue
    }
    if (key === "style" && typeof value === "string") {
      continue
    }
    if (key.startsWith("data") && key.length > 4 && key[4] === key[4]!.toUpperCase()) {
      props[toKebabAttr("data", key)] = value === true ? "" : value
      continue
    }
    if (key.startsWith("aria") && key.length > 4 && key[4] === key[4]!.toUpperCase()) {
      props[toKebabAttr("aria", key)] = value
      continue
    }
    const mappedKey = HAST_ATTR_TO_REACT[key] ?? key
    props[mappedKey] = value
  }
  return props
}

function renderHastChildren(
  children: readonly HastContent[],
  components: Components | undefined,
  stripWhitespaceText = false,
): ReactNode[] | undefined {
  if (children.length === 0) return undefined
  const out: ReactNode[] = []
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!
    if (stripWhitespaceText && child.type === "text" && child.value.trim().length === 0) continue
    const rendered = renderHastNode(child, components, i)
    if (rendered !== null && rendered !== undefined) out.push(rendered)
  }
  return out.length > 0 ? out : undefined
}

function renderHastNode(node: HastContent, components: Components | undefined, key: number): ReactNode {
  if (node.type === "text") return node.value
  if (node.type !== "element") return null
  const tag = node.tagName
  const custom = components?.[tag as keyof Components] as ComponentType<Record<string, unknown>> | string | undefined
  const props = mapHastProps(node)
  props.key = key
  if (typeof custom === "function" || (typeof custom === "object" && custom !== null)) {
    props.node = node
  }
  const target = custom ?? tag
  if (typeof target === "string" && VOID_HTML_TAGS.has(target)) {
    return createElement(target, props)
  }
  const children = renderHastChildren(node.children, components, TABLE_STRUCTURAL_TAGS.has(tag))
  if (!children) return createElement(target as string, props)
  return createElement(target as string, props, ...children)
}

function compileStaticHast(
  content: string,
  remarkPlugins: PluggableList,
  rehypePlugins: PluggableList,
  handlers: MdastToHastHandlers | undefined,
): HastRoot {
  const handlerId = handlers ? getObjectId(handlers) : 0
  const pipelineKey = `${getPluginsSignature(remarkPlugins)}|${getPluginsSignature(rehypePlugins)}|${handlerId}`
  const cacheKey = `${pipelineKey}\0${content}`
  const cached = getLru(hastCache, cacheKey)
  if (cached) return cached
  const { remarkProcessor, rehypeProcessor } = getProcessorPair(pipelineKey, remarkPlugins, rehypePlugins, handlers)
  const mdast = remarkProcessor.runSync(remarkProcessor.parse(content))
  const rawHast = toHast(mdast as Parameters<typeof toHast>[0], {
    allowDangerousHtml: true,
    handlers,
  })
  const hast: HastRoot = rawHast
    ? (rehypeProcessor.runSync(rawHast) as HastRoot)
    : { type: "root", children: [] }
  setLru(hastCache, cacheKey, hast)
  return hast
}

export const CachedStaticMarkdownBlock = memo(function CachedStaticMarkdownBlock(props: BlockProps) {
  const {
    content,
    shouldNormalizeHtmlIndentation,
    dir,
    animatePlugin,
    components,
    remarkPlugins,
    rehypePlugins,
    remarkRehypeOptions,
  } = props
  if (animatePlugin || shouldNormalizeHtmlIndentation || !remarkPlugins || !rehypePlugins) {
    return createElement(Block, props)
  }
  const hast = compileStaticHast(
    content,
    remarkPlugins,
    rehypePlugins,
    remarkRehypeOptions?.handlers as MdastToHastHandlers | undefined,
  )
  const children = renderHastChildren(hast.children, components)
  const body = createElement(Fragment, null, ...(children ?? []))
  if (dir) {
    return createElement("div", { dir, style: { display: "contents" } }, body)
  }
  return body
})
