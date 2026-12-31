import { join, resolve } from "node:path"
import {
  buildDictManifestJs,
  buildMinimalParaglideRuntime,
  loadParaglideCatalogSnapshot,
} from "./ensure-paraglide.mjs"

const RUNTIME_SPECIFIER = "#paraglide/runtime"
const BARREL_SPECIFIER = "#paraglide/messages"
const LEAF_SPECIFIER_PREFIX = "#paraglide/messages/"
const DICT_MANIFEST_SPECIFIER = "#paraglide/dict-manifest"

const RUNTIME_VIRTUAL_ID = "\0alook-paraglide:runtime"
const BARREL_VIRTUAL_ID = "\0alook-paraglide:messages"
const DICT_MANIFEST_VIRTUAL_ID = "\0alook-paraglide:dict-manifest"

const VALID_IDENT_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/**
 * @param {string} key
 * @param {string} enVal
 * @param {number | undefined} id
 * @param {boolean} isParam
 */
function buildMessageExportLine(key, enVal, id, isParam) {
  const enLit = JSON.stringify(enVal)
  if (id === undefined) {
    return isParam
      ? `export const ${key} = (i) => _t(-1, ${enLit}, i);`
      : `export const ${key} = () => ${enLit};`
  }
  return isParam
    ? `export const ${key} = (i, o) => _t(${id}, ${enLit}, i, o);`
    : `export const ${key} = (_, o) => _m(${id}, ${enLit}, o);`
}

/**
 * @param {ReturnType<typeof loadParaglideCatalogSnapshot>} snap
 */
function buildVirtualBarrelCode(snap) {
  const lines = [`import { _m, _t } from ${JSON.stringify(RUNTIME_SPECIFIER)};`]
  for (const key of snap.allKeys) {
    lines.push(
      buildMessageExportLine(
        key,
        snap.baseCatalog[key],
        snap.keyToId.get(key),
        snap.paramKeys.has(key),
      ),
    )
  }
  lines.push("")
  return lines.join("\n")
}

/**
 * @typedef {{
 *   moduleGraph?: {
 *     getModuleById: (id: string) => unknown
 *     invalidateModule: (mod: unknown) => void
 *   }
 * }} VirtualPluginDevServer
 */

/**
 * Lightweight Vite plugin for Vitest and Storybook that resolves `#paraglide/*`
 * directly from `messages/<locale>.json` in memory, avoiding the 5,088-file
 * disk fan-out of `.cache/paraglide/messages/` while keeping production builds
 * on native Paraglide `message-modules` tree-shaking.
 *
 * @param {string} webRoot
 */
export function createParaglideVirtualPlugin(webRoot) {
  const resolvedRoot = resolve(webRoot)
  const settingsPath = join(resolvedRoot, "project.inlang/settings.json")
  const messagesDir = join(resolvedRoot, "messages")
  /** @type {ReturnType<typeof loadParaglideCatalogSnapshot> | null} */
  let cached = null
  /** @type {VirtualPluginDevServer | null} */
  let devServer = null

  /** @param {boolean} [reuseWithoutStat] */
  function loadSnapshot(reuseWithoutStat = false) {
    if (reuseWithoutStat && cached) return cached
    cached = loadParaglideCatalogSnapshot(resolvedRoot, cached)
    return cached
  }

  /** @param {string} filePath */
  function isCatalogInput(filePath) {
    const resolved = resolve(filePath)
    return resolved === settingsPath
      || (resolved.startsWith(`${messagesDir}/`) && resolved.endsWith(".json"))
      || (resolved.startsWith(`${messagesDir}\\`) && resolved.endsWith(".json"))
  }

  function invalidateGraph() {
    cached = null
    const graph = devServer?.moduleGraph
    if (!graph) return
    for (const id of [RUNTIME_VIRTUAL_ID, BARREL_VIRTUAL_ID, DICT_MANIFEST_VIRTUAL_ID]) {
      const mod = graph.getModuleById(id)
      if (mod) graph.invalidateModule(mod)
    }
  }

  return {
    name: "alook-paraglide-virtual-messages",
    enforce: /** @type {"pre"} */ ("pre"),
    /** @param {VirtualPluginDevServer} server */
    configureServer(server) {
      devServer = server
    },
    /** @param {string} changedId */
    watchChange(changedId) {
      if (isCatalogInput(changedId)) invalidateGraph()
    },
    /** @param {string} id */
    resolveId(id) {
      if (id === RUNTIME_SPECIFIER) return RUNTIME_VIRTUAL_ID
      if (id === BARREL_SPECIFIER) return BARREL_VIRTUAL_ID
      if (id === DICT_MANIFEST_SPECIFIER) return DICT_MANIFEST_VIRTUAL_ID
      if (!id.startsWith(LEAF_SPECIFIER_PREFIX)) return null
      const key = id.slice(LEAF_SPECIFIER_PREFIX.length)
      if (!key || key === "$schema" || !VALID_IDENT_RE.test(key)) return null
      let snap = loadSnapshot(true)
      if (!snap.keySet.has(key)) {
        snap = loadSnapshot(false)
        if (!snap.keySet.has(key)) return null
      }
      return BARREL_VIRTUAL_ID
    },
    /** @param {string} id */
    load(id) {
      if (id === RUNTIME_VIRTUAL_ID) {
        const snap = loadSnapshot(true)
        return buildMinimalParaglideRuntime({
          baseLocale: snap.baseLocale,
          locales: snap.locales,
          dictRev: snap.dictRev,
          inlineDicts: snap.dicts,
        })
      }
      if (id === BARREL_VIRTUAL_ID) return buildVirtualBarrelCode(loadSnapshot(true))
      if (id === DICT_MANIFEST_VIRTUAL_ID) {
        const snap = loadSnapshot(true)
        return buildDictManifestJs({ rev: snap.dictRev, files: snap.files, urls: snap.urls })
      }
      return null
    },
  }
}
