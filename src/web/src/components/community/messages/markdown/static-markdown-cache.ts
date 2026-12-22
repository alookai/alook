"use client"

import { createElement, memo, useContext, useMemo } from "react"
import { Fragment, jsx, jsxs } from "react/jsx-runtime"
import type { Element as HastElement, Root as HastRoot } from "hast"
import { toJsxRuntime, type Components as JsxComponents } from "hast-util-to-jsx-runtime"
import { toHast, type Options as MdastToHastOptions } from "mdast-util-to-hast"
import remarkParse from "remark-parse"
import { Block, StreamdownContext, type BlockProps } from "streamdown/core"
import { unified, type PluggableList } from "unified"
import { registerAccountCacheResetHook } from "@/lib/community/account-cache-lifecycle"

const MAX_CACHE_ENTRIES = 500
const MAX_PROCESSOR_PAIRS = 64
const hastCache = new Map<string, HastRoot>()
const processorPairCache = new Map<string, {
  remarkProcessor: ReturnType<typeof createRemarkProcessor>
  rehypeProcessor: ReturnType<typeof createRehypeProcessor>
}>()

function getLru<K, V>(cache: Map<K, V>, key: K): V | undefined {
  const value = cache.get(key)
  if (value === undefined) return undefined
  cache.delete(key)
  cache.set(key, value)
  return value
}

function setLru<K, V>(cache: Map<K, V>, key: K, value: V, maxSize = MAX_CACHE_ENTRIES): void {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > maxSize) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

function clearStaticMarkdownCaches(): void {
  hastCache.clear()
  processorPairCache.clear()
}
registerAccountCacheResetHook(clearStaticMarkdownCaches)

function replaceLiteralHtmlNodes(node: { type?: string; value?: string; children?: Array<{ type?: string; value?: string; children?: unknown[] }> }) {
  const children = node.children
  if (!Array.isArray(children)) return
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!
    if (child.type === "html") children[i] = { type: "text", value: child.value ?? "" }
    else if (child.children) replaceLiteralHtmlNodes(child as typeof node)
  }
}

function literalHtmlFallbackPlugin() {
  return (tree: unknown) => replaceLiteralHtmlNodes(tree as Parameters<typeof replaceLiteralHtmlNodes>[0])
}

function stripDangerousHastProps(node: HastRoot | HastElement): void {
  if (node.type === "element" && node.properties) {
    for (const key of Object.keys(node.properties)) {
      const lower = key.toLowerCase()
      if (key === "dangerouslySetInnerHTML" || (lower.length > 2 && lower.startsWith("on"))) {
        delete node.properties[key]
      }
    }
  }
  for (const child of node.children) {
    if (child.type === "element") stripDangerousHastProps(child)
  }
}

const createRemarkProcessor = (remarkPlugins: PluggableList) =>
  unified().use(remarkParse).use(remarkPlugins).use(literalHtmlFallbackPlugin).freeze()

const createRehypeProcessor = (rehypePlugins: PluggableList) =>
  unified().use(rehypePlugins).freeze()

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

function serializeValueSignature(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "function") return `#${getObjectId(value)}`
  if (typeof value !== "object") return JSON.stringify(value)
  try {
    return JSON.stringify(value, (_k, v) => (typeof v === "function" ? `#${getObjectId(v)}` : v))
  } catch {
    return `#${getObjectId(value)}`
  }
}

function getPluginsSignature(plugins: PluggableList): string {
  return plugins.map((entry) => {
    if (Array.isArray(entry)) {
      const [head, ...rest] = entry
      const headSig = (typeof head === "function" || (typeof head === "object" && head !== null)) ? `#${getObjectId(head)}` : String(head)
      return `[${headSig},${rest.map(serializeValueSignature).join(",")}]`
    }
    return (typeof entry === "function" || (typeof entry === "object" && entry !== null)) ? `#${getObjectId(entry)}` : String(entry)
  }).join(",")
}

function compileStaticHast(
  content: string,
  remarkPlugins: PluggableList,
  rehypePlugins: PluggableList,
  remarkRehypeOptions: MdastToHastOptions | undefined,
): HastRoot {
  const pipelineKey = `${getPluginsSignature(remarkPlugins)}|${getPluginsSignature(rehypePlugins)}|${serializeValueSignature(remarkRehypeOptions)}`
  const cacheKey = `${pipelineKey}\0${content}`
  const cached = getLru(hastCache, cacheKey)
  if (cached) return cached

  let pair = getLru(processorPairCache, pipelineKey)
  if (!pair) {
    pair = { remarkProcessor: createRemarkProcessor(remarkPlugins), rehypeProcessor: createRehypeProcessor(rehypePlugins) }
    setLru(processorPairCache, pipelineKey, pair, MAX_PROCESSOR_PAIRS)
  }
  const mdast = pair.remarkProcessor.runSync(pair.remarkProcessor.parse(content))
  const rawHast = toHast(mdast as Parameters<typeof toHast>[0], { allowDangerousHtml: true, ...remarkRehypeOptions })
  const hast: HastRoot = rawHast ? (pair.rehypeProcessor.runSync(rawHast) as HastRoot) : { type: "root", children: [] }
  stripDangerousHastProps(hast)
  setLru(hastCache, cacheKey, hast)
  return hast
}

export const CachedStaticMarkdownBlock = memo(function CachedStaticMarkdownBlock(props: BlockProps) {
  const { content, shouldNormalizeHtmlIndentation, dir, animatePlugin, components, remarkPlugins, rehypePlugins, remarkRehypeOptions } = props
  const streamdownCtx = useContext(StreamdownContext)
  const staticCtx = useMemo(
    () => (streamdownCtx.mode === "static" ? streamdownCtx : { ...streamdownCtx, mode: "static" as const }),
    [streamdownCtx],
  )
  if (animatePlugin || shouldNormalizeHtmlIndentation || !remarkPlugins || !rehypePlugins) {
    return createElement(Block, props)
  }
  const hast = compileStaticHast(content, remarkPlugins, rehypePlugins, remarkRehypeOptions as MdastToHastOptions | undefined)
  const rendered = toJsxRuntime(hast, {
    Fragment, jsx, jsxs,
    components: components as JsxComponents | undefined,
    passNode: true,
    ignoreInvalidStyle: true,
  })
  const body = dir ? createElement("div", { dir, style: { display: "contents" } }, rendered) : rendered
  return createElement(StreamdownContext.Provider, { value: staticCtx }, body)
})
