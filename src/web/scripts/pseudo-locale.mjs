import { readFileSync } from "node:fs"
import { resolve } from "node:path"

export const PSEUDO_LOCALE_TAG = "en-XA"
export const DEFAULT_PSEUDO_EXPANSION_RATIO = 0.35

const ASCII_LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
const ACCENT_LETTERS =
  "\u00c1\u0181\u00c7\u00d0\u00c9\u0191\u011c\u0124\u00cd\u0134\u0136\u013b\u1e3e"
  + "\u00d1\u00d3\u01a4\u01ea\u0154\u0160\u0162\u00da\u1e7c\u0174\u1e8c\u00dd\u017d"
  + "\u00e1\u0253\u00e7\u0111\u00e9\u0192\u011d\u0125\u00ed\u0135\u0137\u013c\u1e3f"
  + "\u00f1\u00f3\u00fe\u01eb\u0155\u0161\u0163\u00fa\u1e7d\u0175\u1e8d\u00fd\u017e"

const PLACEHOLDER_TOKEN_RE = /(\{[a-zA-Z][a-zA-Z0-9_]*\})/g
const HAS_PLACEHOLDER_RE = /\{[a-zA-Z][a-zA-Z0-9_]*\}/
const PAD_GLYPHS = "~\u00b7"

/** @param {string} chunk */
function accentChunk(chunk) {
  let out = ""
  for (let i = 0; i < chunk.length; i += 1) {
    const ch = chunk[i]
    const idx = ASCII_LETTERS.indexOf(ch)
    out += idx >= 0 ? ACCENT_LETTERS[idx] : ch
  }
  return out
}

/**
 * Transforms an English message into a deterministic +35% expanded en-XA
 * pseudo-locale string while preserving `{param}` placeholders verbatim.
 *
 * @param {string} text
 * @param {number} [expansionRatio]
 */
export function pseudolocalizeText(
  text,
  expansionRatio = DEFAULT_PSEUDO_EXPANSION_RATIO,
) {
  if (typeof text !== "string" || text.length === 0) return ""
  const parts = text.split(PLACEHOLDER_TOKEN_RE)
  let accented = ""
  for (const part of parts) {
    accented += part.startsWith("{") && part.endsWith("}") ? part : accentChunk(part)
  }
  const targetExtra = Math.max(3, Math.ceil(Math.max(text.length, 4) * expansionRatio))
  const padChars = Math.max(0, targetExtra - 3)
  let padding = ""
  for (let i = 0; i < padChars; i += 1) {
    padding += PAD_GLYPHS[i % PAD_GLYPHS.length]
  }
  return padChars > 0 ? `[${accented} ${padding}]` : `[${accented}]`
}

/**
 * @param {Record<string, unknown>} enCatalog
 * @param {number} [expansionRatio]
 * @returns {Record<string, unknown>}
 */
export function generatePseudoLocaleCatalog(
  enCatalog,
  expansionRatio = DEFAULT_PSEUDO_EXPANSION_RATIO,
) {
  /** @type {Record<string, unknown>} */
  const result = {}
  for (const [key, value] of Object.entries(enCatalog)) {
    if (key === "$schema") {
      result[key] = value
    } else if (typeof value === "string") {
      result[key] = pseudolocalizeText(value, expansionRatio)
    } else {
      result[key] = value
    }
  }
  return result
}

/** @param {string} template */
function compilePseudoMessageExpr(template) {
  const literal = JSON.stringify(template)
  if (!HAS_PLACEHOLDER_RE.test(template)) {
    return `() => ${literal}`
  }
  return `(inputs = {}) => ${literal}.replace(/\\{([a-zA-Z][a-zA-Z0-9_]*)\\}/g, (_, k) => String(inputs?.[k] ?? ""))`
}

/**
 * Vite plugin for Storybook pseudo-locale CI audits (`STORYBOOK_LOCALE=en-XA`).
 * Rewrites `#paraglide/messages/*` and `#paraglide/messages` imports in-memory
 * with deterministic +35% expanded strings — never shipped in production builds.
 *
 * @param {string} webRoot
 */
export function createStorybookPseudoLocalePlugin(webRoot) {
  const enPath = resolve(webRoot, "messages/en.json")
  /** @type {Record<string, unknown> | null} */
  let pseudoCatalog = null
  const loadCatalog = () => {
    if (!pseudoCatalog) {
      const parsed = JSON.parse(readFileSync(enPath, "utf8"))
      pseudoCatalog = generatePseudoLocaleCatalog(parsed)
    }
    return pseudoCatalog
  }

  return {
    name: "alook-storybook-pseudo-locale",
    enforce: /** @type {"pre"} */ ("pre"),
    /** @param {string} id */
    resolveId(id) {
      if (id === "#paraglide/messages") return "\0alook-pseudo-messages:barrel"
      if (id.startsWith("#paraglide/messages/")) {
        return `\0alook-pseudo-messages:${id.slice("#paraglide/messages/".length)}`
      }
      return null
    },
    /** @param {string} id */
    load(id) {
      if (!id.startsWith("\0alook-pseudo-messages:")) return null
      const catalog = loadCatalog()
      const target = id.slice("\0alook-pseudo-messages:".length)
      if (target === "barrel") {
        const lines = []
        for (const [key, value] of Object.entries(catalog)) {
          if (key === "$schema" || typeof value !== "string") continue
          lines.push(`export const ${key} = ${compilePseudoMessageExpr(value)};`)
        }
        return lines.join("\n")
      }
      const value = typeof catalog[target] === "string"
        ? catalog[target]
        : pseudolocalizeText(target)
      return `export const ${target} = ${compilePseudoMessageExpr(value)};`
    },
  }
}
