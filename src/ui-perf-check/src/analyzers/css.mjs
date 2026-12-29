import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import {
  collectGpuCssDeclHazards,
  LAYOUT_WILL_CHANGE_PROPERTIES,
  matchesFilePatterns,
} from './css-gpu-rules.mjs'

export { LAYOUT_WILL_CHANGE_PROPERTIES, matchesFilePatterns }

export function isProductionCssFile(relPath) {
  return !/(?:^|\/)(?:node_modules|dist|\.next|out|test|tests|__tests__|test-runtime|test-integration|e2e|e2e-ui|__mocks__|fixtures|stories)(?:\/|$)|\.(?:test|spec|stories)\.css$/i.test(relPath)
}

export function discoverCssFiles(root, roots = []) {
  const results = []
  function walk(dir) {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      const rel = relative(root, full).replaceAll('\\', '/')
      if (!isProductionCssFile(rel)) continue
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.css')) results.push(full)
    }
  }
  for (const r of roots) walk(resolve(root, r))
  return [...new Set(results)].sort()
}

function stripCommentsPreservingLines(css) {
  let out = ''
  let i = 0
  let quote = null
  while (i < css.length) {
    const ch = css[i]
    const next = css[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\' && next !== undefined) {
        out += next
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      out += '  '
      i += 2
      while (i < css.length && !(css[i] === '*' && css[i + 1] === '/')) {
        out += css[i] === '\n' ? '\n' : ' '
        i += 1
      }
      if (i < css.length) {
        out += '  '
        i += 2
      }
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function lineNumberAt(text, offset) {
  let line = 1
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1
  }
  return line
}

function splitTopLevel(str, delimiter) {
  const parts = []
  let depthParen = 0
  let depthBracket = 0
  let quote = null
  let start = 0
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === delimiter && depthParen === 0 && depthBracket === 0) {
      parts.push({ text: str.slice(start, i), offset: start })
      start = i + 1
    }
  }
  parts.push({ text: str.slice(start), offset: start })
  return parts
}

function findMatchingCloseBrace(clean, openBraceIdx, endIdx) {
  let braceDepth = 1
  let j = openBraceIdx + 1
  let quote = null
  while (j < endIdx && braceDepth > 0) {
    const ch = clean[j]
    if (quote) {
      if (ch === '\\') {
        j += 2
        continue
      }
      if (ch === quote) quote = null
      j += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      j += 1
      continue
    }
    if (ch === '{') braceDepth += 1
    else if (ch === '}') braceDepth -= 1
    j += 1
  }
  return j
}

export function parseCss(source) {
  const clean = stripCommentsPreservingLines(source)
  const rules = []
  const keyframes = []
  const containerQueries = []
  const containerDeclarations = []

  function parseKeyframeFrames(startIdx, endIdx) {
    const frames = []
    let i = startIdx
    let quote = null
    let stmtStart = startIdx
    while (i < endIdx) {
      const ch = clean[i]
      if (quote) {
        if (ch === '\\') { i += 2; continue }
        if (ch === quote) quote = null
        i += 1
        continue
      }
      if (ch === '"' || ch === "'") { quote = ch; i += 1; continue }
      if (ch === '{') {
        const selector = clean.slice(stmtStart, i).trim().replace(/\s+/g, ' ')
        const j = findMatchingCloseBrace(clean, i, endIdx)
        const frameBodyStart = i + 1
        const frameBodyEnd = j - 1
        if (selector) {
          frames.push({
            selector,
            declarations: parseDeclarations(clean.slice(frameBodyStart, frameBodyEnd), frameBodyStart, clean),
          })
        }
        i = j
        stmtStart = j
        continue
      }
      i += 1
    }
    return frames
  }

  function parseBlock(startIdx, endIdx, atContext) {
    let i = startIdx
    let quote = null
    let depthParen = 0
    let depthBracket = 0
    let stmtStart = startIdx

    while (i < endIdx) {
      const ch = clean[i]
      if (quote) {
        if (ch === '\\') { i += 2; continue }
        if (ch === quote) quote = null
        i += 1
        continue
      }
      if (ch === '"' || ch === "'") { quote = ch; i += 1; continue }
      if (ch === '(') { depthParen += 1; i += 1; continue }
      if (ch === ')') { depthParen = Math.max(0, depthParen - 1); i += 1; continue }
      if (ch === '[') { depthBracket += 1; i += 1; continue }
      if (ch === ']') { depthBracket = Math.max(0, depthBracket - 1); i += 1; continue }

      if (ch === ';' && depthParen === 0 && depthBracket === 0) {
        stmtStart = i + 1
        i += 1
        continue
      }

      if (ch === '{' && depthParen === 0 && depthBracket === 0) {
        const preludeRaw = clean.slice(stmtStart, i)
        const preludeTrim = preludeRaw.trim()
        const preludeLeadingWs = preludeRaw.length - preludeRaw.trimStart().length
        const preludeOffset = stmtStart + preludeLeadingWs
        const line = lineNumberAt(clean, preludeOffset)

        const j = findMatchingCloseBrace(clean, i, endIdx)
        const bodyStart = i + 1
        const bodyEnd = j - 1

        if (preludeTrim.startsWith('@')) {
          const atNameMatch = preludeTrim.match(/^@([a-zA-Z-]+)/)
          const atName = atNameMatch ? atNameMatch[1].toLowerCase() : ''
          if (atName === 'container') {
            const condition = preludeTrim.slice('@container'.length).trim()
            const nameMatch = condition.match(/^([a-zA-Z_-][a-zA-Z0-9_-]*)\s*\(/)
            containerQueries.push({
              line,
              prelude: preludeTrim,
              name: nameMatch ? nameMatch[1] : null,
              condition,
              atContext: [...atContext],
            })
          }
          if (atName === 'keyframes' || atName === '-webkit-keyframes') {
            const name = preludeTrim.slice(atName.length + 1).trim()
            keyframes.push({
              name,
              line,
              atContext: [...atContext],
              frames: parseKeyframeFrames(bodyStart, bodyEnd),
            })
          } else if (!['font-face', 'property', 'page'].includes(atName)) {
            parseBlock(bodyStart, bodyEnd, [...atContext, preludeTrim])
          }
        } else if (preludeTrim) {
          const bodyText = clean.slice(bodyStart, bodyEnd)
          const hasNestedBlock = hasTopLevelBrace(bodyText)
          const selectors = splitTopLevel(preludeTrim, ',')
            .map(part => {
              const trimmed = part.text.trim()
              const leading = part.text.length - part.text.trimStart().length
              return {
                selector: trimmed.replace(/\s+/g, ' '),
                line: lineNumberAt(clean, preludeOffset + part.offset + leading),
              }
            })
            .filter(s => s.selector.length > 0)

          const declarations = parseDeclarations(bodyText, bodyStart, clean)
          for (const decl of declarations) {
            if (decl.property === 'container-type' || decl.property === 'container') {
              if (!/\bnormal\b/i.test(decl.value)) {
                containerDeclarations.push({
                  line: decl.line,
                  property: decl.property,
                  value: decl.value,
                  selectors: selectors.map(s => s.selector),
                  atContext: [...atContext],
                })
              }
            }
          }

          rules.push({
            line,
            selectors,
            declarations,
            atContext: [...atContext],
          })

          if (hasNestedBlock) {
            parseBlock(bodyStart, bodyEnd, [...atContext, preludeTrim])
          }
        }

        i = j
        stmtStart = j
        continue
      }

      i += 1
    }
  }

  parseBlock(0, clean.length, [])
  return { rules, keyframes, containerQueries, containerDeclarations }
}

function hasTopLevelBrace(text) {
  let quote = null
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '{') return true
  }
  return false
}

function parseDeclarations(bodyText, bodyStartOffset, fullClean) {
  const decls = []
  let i = 0
  let quote = null
  let depthParen = 0
  let depthBracket = 0
  let depthBrace = 0
  let declStart = 0

  function emitDecl(raw, startIdx) {
    const trimmed = raw.trim()
    if (!trimmed || trimmed.startsWith('@')) return
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) return
    const prop = trimmed.slice(0, colonIdx).trim().toLowerCase()
    if (!/^[a-z-][a-z0-9-]*$/i.test(prop) && !prop.startsWith('--')) return
    const value = trimmed.slice(colonIdx + 1).trim().replace(/\s+/g, ' ')
    const leadingWs = raw.length - raw.trimStart().length
    decls.push({
      property: prop,
      value,
      line: lineNumberAt(fullClean, bodyStartOffset + startIdx + leadingWs),
    })
  }

  while (i < bodyText.length) {
    const ch = bodyText[i]
    if (quote) {
      if (ch === '\\') { i += 2; continue }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; i += 1; continue }
    if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === '{') {
      depthBrace += 1
    } else if (ch === '}') {
      depthBrace = Math.max(0, depthBrace - 1)
      if (depthBrace === 0) declStart = i + 1
    } else if (ch === ';' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      emitDecl(bodyText.slice(declStart, i), declStart)
      declStart = i + 1
    }
    i += 1
  }
  if (depthBrace === 0 && declStart < bodyText.length) {
    emitDecl(bodyText.slice(declStart), declStart)
  }
  return decls
}

const BROAD_TRANSITION_ALL_PROPS = new Set(['all'])
export const NON_COMPOSITED_TRANSITION_PROPERTIES = new Set([
  'height',
  'width',
  'min-height',
  'max-height',
  'min-width',
  'max-width',
  'block-size',
  'inline-size',
  'min-block-size',
  'max-block-size',
  'min-inline-size',
  'max-inline-size',
  'grid-template-rows',
  'grid-template-columns',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'padding-block',
  'padding-block-start',
  'padding-block-end',
  'padding-inline',
  'padding-inline-start',
  'padding-inline-end',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'margin-block',
  'margin-block-start',
  'margin-block-end',
  'margin-inline',
  'margin-inline-start',
  'margin-inline-end',
  'inset',
  'inset-block',
  'inset-block-start',
  'inset-block-end',
  'inset-inline',
  'inset-inline-start',
  'inset-inline-end',
  'top',
  'right',
  'bottom',
  'left',
  'flex',
  'flex-basis',
  'flex-grow',
  'flex-shrink',
  'gap',
  'row-gap',
  'column-gap',
  'border-width',
  'border-top-width',
  'border-right-width',
  'border-bottom-width',
  'border-left-width',
  'border-block-width',
  'border-inline-width',
  'font-size',
  'line-height',
  'letter-spacing',
  'filter',
  '-webkit-filter',
  'backdrop-filter',
  '-webkit-backdrop-filter',
  'box-shadow',
  'background-position',
  'background-size',
  'offset-distance',
])
const NON_COMPOSITED_KEYFRAME_PROPS = new Set([
  'box-shadow',
  'offset-distance',
  'width',
  'height',
  'min-width',
  'max-width',
  'min-height',
  'max-height',
  'top',
  'right',
  'bottom',
  'left',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'border-width',
  'font-size',
  'line-height',
  'letter-spacing',
  'background-position',
  'background-size',
  'filter',
  'backdrop-filter',
])
const BASE_ROOT_HAS_TARGETS = ':global\\(\\s*(?:html|body|:root|\\*)\\s*\\)|html|body|:root|\\*'
const BROAD_GROUP_HAS_RE = /(?:^|[\s>+~,(])\.group(?::[a-zA-Z-]+(?:\([^)]*\))?)*:has\(/i

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function selectorEntryToPattern(entry) {
  if (entry instanceof RegExp) return entry.source
  const text = String(entry).trim()
  if (!text) return null
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1)
    return `\\[${escapeRegExp(inner)}[^\\]]*\\]`
  }
  return escapeRegExp(text)
}

function buildRootHasRegex(extraRootHasSelectors = []) {
  const extras = extraRootHasSelectors
    .map(selectorEntryToPattern)
    .filter(Boolean)
  const targetGroup = extras.length > 0
    ? `${BASE_ROOT_HAS_TARGETS}|${extras.join('|')}`
    : BASE_ROOT_HAS_TARGETS
  return new RegExp(
    `(?:^|[\\s>+~,(])(?:${targetGroup})(?:\\[[^\\]]*\\]|\\.[a-zA-Z0-9_-]+|:[a-zA-Z-]+(?:\\([^)]*\\))?)*:has\\(`,
    'i',
  )
}

function matchesHotListSelector(selector, hotListSelectorPatterns = []) {
  if (!hotListSelectorPatterns || hotListSelectorPatterns.length === 0) return false
  const lower = selector.toLowerCase()
  for (const entry of hotListSelectorPatterns) {
    if (entry instanceof RegExp) {
      if (entry.test(selector)) return true
    } else if (typeof entry === 'string' && entry.length > 0) {
      if (lower.includes(entry.toLowerCase())) return true
    }
  }
  return false
}

function isUniversalLeadingHas(selector) {
  let depth = 0
  let quote = null
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '(') { depth += 1; continue }
    if (ch === ')') { depth = Math.max(0, depth - 1); continue }
    if (depth === 0 && selector.slice(i, i + 5).toLowerCase() === ':has(') {
      const prev = i === 0 ? '' : selector[i - 1]
      if (prev === '' || /[\s>+~]/.test(prev)) return true
    }
  }
  return false
}

function countHasOccurrences(selector) {
  const matches = selector.match(/:has\(/gi)
  return matches ? matches.length : 0
}

export function buildAllowlistBudget(entries = []) {
  const budget = new Map()
  for (const entry of entries ?? []) {
    const key = String(entry)
    budget.set(key, (budget.get(key) ?? 0) + 1)
  }
  return budget
}

const SIGNED_TIME_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)m?s$/i
const TIMING_KEYWORD_RE = /^(?:ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end|normal|allow-discrete)$/i
const NON_PROP_FUNC_RE = /^(?:cubic-bezier|steps|linear|calc|min|max|clamp)\(/i

function stripImportantSuffix(rawValue) {
  const trimmed = String(rawValue ?? '').trim()
  if (trimmed.length >= 10 && trimmed.slice(-9).toLowerCase() === 'important') {
    const beforeImportant = trimmed.slice(0, -9).trimEnd()
    if (beforeImportant.endsWith('!')) {
      return beforeImportant.slice(0, -1).trimEnd()
    }
  }
  return trimmed
}

function splitTopLevelWhitespace(str) {
  const tokens = []
  let depthParen = 0
  let quote = null
  let start = -1
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      if (start < 0) start = i
      quote = ch
      continue
    }
    if (ch === '(') {
      if (start < 0) start = i
      depthParen += 1
      continue
    }
    if (ch === ')') {
      depthParen = Math.max(0, depthParen - 1)
      continue
    }
    const isWs = ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f'
    if (isWs && depthParen === 0) {
      if (start >= 0) {
        tokens.push(str.slice(start, i))
        start = -1
      }
    } else if (!isWs && start < 0) {
      start = i
    }
  }
  if (start >= 0) tokens.push(str.slice(start))
  return tokens
}

function extractTargetCompoundSelector(selector) {
  let depthParen = 0
  let depthBracket = 0
  let quote = null
  let lastSplit = -1
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
    else if (depthParen === 0 && depthBracket === 0 && /[\s>+~]/.test(ch)) {
      lastSplit = i
    }
  }
  const tail = selector.slice(lastSplit + 1).trim() || selector.trim()
  // Strip trailing pseudo-classes/elements and attribute predicates from the compound tail
  // so `.cardHalo` and `:global(.dark) .cardHalo[data-open]` resolve to the same class/id target,
  // while bare element tails like `.a > div` and `.b > div` retain their full selector.
  const withoutAttrAndPseudo = tail
    .replace(/\[[^\]]*\]/g, '')
    .replace(/:{1,2}[a-zA-Z-]+(?:\([^)]*\))?/g, '')
  const classOrIdTokens = withoutAttrAndPseudo.match(/[.#][a-zA-Z0-9_-]+/g)
  if (classOrIdTokens && classOrIdTokens.length > 0) {
    return [...new Set(classOrIdTokens)].sort().join('')
  }
  const dataSlotMatch = tail.match(/\[data-(?:slot|testid)\s*=\s*["']?([^"'\]]+)["']?\]/)
  if (dataSlotMatch) {
    return dataSlotMatch[0]
  }
  return selector.trim()
}

export function extractTransitionProperties(property, value) {
  const cleanValue = stripImportantSuffix(value)
  if (
    !cleanValue ||
    /^(?:none|initial|unset|inherit|revert|revert-layer)$/i.test(cleanValue)
  ) {
    return []
  }
  if (property === 'transition-property') {
    return cleanValue.split(',').map(p => p.trim().toLowerCase()).filter(Boolean)
  }
  const items = splitTopLevel(cleanValue, ',').map(p => p.text.trim()).filter(Boolean)
  const props = []
  for (const item of items) {
    const tokens = splitTopLevelWhitespace(item)
    let foundProp = null
    let varFallback = null
    for (const tok of tokens) {
      if (SIGNED_TIME_RE.test(tok)) continue
      if (TIMING_KEYWORD_RE.test(tok)) continue
      if (NON_PROP_FUNC_RE.test(tok)) continue
      if (/^var\(/i.test(tok)) {
        if (!varFallback) varFallback = tok
        continue
      }
      foundProp = tok.toLowerCase()
      break
    }
    const resolved = foundProp ?? varFallback
    if (resolved && resolved !== 'none') props.push(resolved)
    else if (!resolved && tokens.length > 0) props.push('all')
  }
  return props
}

export function analyzeCssContent(filePath, content, options = {}) {
  const parsed = parseCss(content)
  const rootHasRe = buildRootHasRegex(options.extraRootHasSelectors ?? [])
  const hotListPatterns = options.hotListSelectorPatterns ?? []
  const hotListLabel = options.hotListLabel ?? 'hot virtualized list rows'
  const scrollListCardFilePatterns = options.scrollListCardFilePatterns ?? []
  const listRowSelectorPatterns = options.listRowSelectorPatterns ?? []
  const isScrollListCardFile = matchesFilePatterns(filePath, scrollListCardFilePatterns)
  const legacyKeyframes = new Set(options.legacyNonCompositedKeyframes ?? [])
  const legacyTransitionBudget =
    options._legacyTransitionBudget instanceof Map
      ? options._legacyTransitionBudget
      : buildAllowlistBudget(options.legacyNonCompositedTransitions)
  const hazards = []
  const hasSelectors = []
  const selectorBackdropBlur = new Map()
  const selectorMaskImage = new Map()

  for (const kf of parsed.keyframes) {
    if (legacyKeyframes.has(`${filePath}::${kf.name}`)) continue
    const offending = []
    for (const frame of kf.frames) {
      for (const decl of frame.declarations) {
        if (NON_COMPOSITED_KEYFRAME_PROPS.has(decl.property)) {
          offending.push(decl)
        }
      }
    }
    if (offending.length > 0) {
      const offendingProperties = [...new Set(offending.map(d => d.property))].sort()
      hazards.push({
        ruleId: 'css-non-composited-keyframe-property',
        category: 'compositor-pipeline',
        severity: 'error',
        file: filePath,
        line: offending[0].line,
        selector: `@keyframes ${kf.name}`,
        offendingProperties,
        reason: `@keyframes ${kf.name} animates non-composited CSS property (${offendingProperties.join(', ')}), forcing main-thread paint/layout every frame; animate transform/opacity instead.`,
      })
    }
  }

  for (const rule of parsed.rules) {
    const inReducedMotion = rule.atContext.some(ctx => /prefers-reduced-motion\s*:\s*reduce/i.test(ctx))

    for (const sel of rule.selectors) {
      const hasCount = countHasOccurrences(sel.selector)
      if (hasCount > 0) {
        hasSelectors.push({ file: filePath, line: sel.line, selector: sel.selector, hasCount })

        if (rootHasRe.test(sel.selector) || isUniversalLeadingHas(sel.selector)) {
          hazards.push({
            ruleId: 'css-root-has-selector',
            category: 'cssom-invalidation',
            severity: 'error',
            file: filePath,
            line: sel.line,
            selector: sel.selector,
            reason: 'Root/document/shell-anchored :has() forces subtree-wide Blink style invalidation on descendant mutations.',
          })
        } else if (BROAD_GROUP_HAS_RE.test(sel.selector)) {
          hazards.push({
            ruleId: 'css-broad-group-has-selector',
            category: 'cssom-invalidation',
            severity: 'error',
            file: filePath,
            line: sel.line,
            selector: sel.selector,
            reason: 'Unscoped .group:has() forces global style invalidation across every Tailwind .group container.',
          })
        } else if (hasCount >= 2 && /:not\(\s*[^)]*:has\(/i.test(sel.selector)) {
          hazards.push({
            ruleId: 'css-multi-has-exclusion',
            category: 'cssom-invalidation',
            severity: 'error',
            file: filePath,
            line: sel.line,
            selector: sel.selector,
            reason: 'Multi-branch :not(:has(...)) selector multiplies style invalidation work on every subtree change.',
          })
        } else if (matchesHotListSelector(sel.selector, hotListPatterns)) {
          hazards.push({
            ruleId: 'css-hot-list-has-selector',
            category: 'cssom-invalidation',
            severity: 'error',
            file: filePath,
            line: sel.line,
            selector: sel.selector,
            reason: `Descendant :has() inside ${hotListLabel} forces repeated style invalidation on row mount/hover/scroll.`,
          })
        }
      }
    }

    if (!inReducedMotion) {
      const ruleSelector = rule.selectors.map(s => s.selector).join(', ')
      let ruleBlurDecl = null
      let ruleMaskDecl = null
      for (const decl of rule.declarations) {
        if (
          (decl.property === 'backdrop-filter' || decl.property === '-webkit-backdrop-filter')
          && /\bblur\(/i.test(decl.value)
        ) {
          ruleBlurDecl = decl
        }
        if (
          (decl.property === 'mask-image' || decl.property === '-webkit-mask-image' || decl.property === 'mask')
          && !/^(?:none|initial|unset|inherit|revert|revert-layer)(?:\s*!important)?$/i.test(decl.value.trim())
        ) {
          ruleMaskDecl = decl
        }
        collectGpuCssDeclHazards({
          decl,
          filePath,
          rule,
          ruleSelector,
          isScrollListCardFile,
          hotListPatterns,
          listRowSelectorPatterns,
          matchesSelector: matchesHotListSelector,
          stripImportantSuffix,
          hazards,
        })
        if (decl.property === 'transition' || decl.property === 'transition-property') {
          const props = extractTransitionProperties(decl.property, decl.value)
          const offendingAll = props.filter(p => BROAD_TRANSITION_ALL_PROPS.has(p))
          if (offendingAll.length > 0) {
            hazards.push({
              ruleId: 'css-transition-all',
              category: 'compositor-pipeline',
              severity: 'error',
              file: filePath,
              line: decl.line,
              selector: ruleSelector,
              declaration: `${decl.property}: ${decl.value}`,
              offendingProperties: [...new Set(offendingAll)],
              reason: 'Broad "transition: all" (or implicit-all shorthand) animates layout geometry on unrelated reflows/resizes; specify explicit properties instead.',
            })
          }
          const nonComposited = [...new Set(props.filter(p => NON_COMPOSITED_TRANSITION_PROPERTIES.has(p)))].sort()
          if (nonComposited.length > 0) {
            const allowKey = `${filePath}::${ruleSelector}::${nonComposited.join(',')}`
            const remaining = legacyTransitionBudget.get(allowKey) ?? 0
            if (remaining > 0) {
              legacyTransitionBudget.set(allowKey, remaining - 1)
            } else {
              hazards.push({
                ruleId: 'css-non-composited-transition-property',
                category: 'compositor-pipeline',
                severity: 'error',
                file: filePath,
                line: decl.line,
                selector: ruleSelector,
                declaration: `${decl.property}: ${decl.value}`,
                offendingProperties: nonComposited,
                allowKey,
                reason: `Transition on non-composited CSS property (${nonComposited.join(', ')}) forces main-thread layout/paint every frame; animate transform/opacity instead.`,
              })
            }
          }
        }
      }
      if (ruleBlurDecl || ruleMaskDecl) {
        for (const sel of rule.selectors) {
          const targetKey = extractTargetCompoundSelector(sel.selector)
          if (ruleBlurDecl && !selectorBackdropBlur.has(targetKey)) {
            selectorBackdropBlur.set(targetKey, { decl: ruleBlurDecl, selector: sel.selector })
          }
          if (ruleMaskDecl && !selectorMaskImage.has(targetKey)) {
            selectorMaskImage.set(targetKey, { decl: ruleMaskDecl, selector: sel.selector })
          }
        }
      }
    }
  }

  for (const [targetKey, blurEntry] of selectorBackdropBlur.entries()) {
    const maskEntry = selectorMaskImage.get(targetKey)
    if (!maskEntry) continue
    hazards.push({
      ruleId: 'css-masked-backdrop-blur',
      category: 'compositor-pipeline',
      severity: 'error',
      file: filePath,
      line: Math.min(blurEntry.decl.line, maskEntry.decl.line),
      selector: blurEntry.selector,
      declaration:
        `${blurEntry.decl.property}: ${blurEntry.decl.value}; `
        + `${maskEntry.decl.property}: ${maskEntry.decl.value}`,
      reason:
        'Combining backdrop-filter: blur(...) with mask-image triggers offscreen masked backdrop '
        + 'rasterization on WebKit/Retina compositors; use a pure radial-gradient veil instead.',
    })
  }

  return {
    file: filePath,
    ruleCount: parsed.rules.length,
    hasSelectors,
    containerQueries: parsed.containerQueries.map(q => ({ file: filePath, ...q })),
    containerDeclarations: parsed.containerDeclarations.map(d => ({ file: filePath, ...d })),
    hazards,
  }
}

export function analyzeCssTree(root, override = null, options = {}) {
  const roots = options.roots ?? []
  const files = override
    ? Object.keys(override).filter(f => f.endsWith('.css')).sort()
    : discoverCssFiles(root, roots).map(f => relative(root, f).replaceAll('\\', '/'))

  const hazards = []
  const hasSelectors = []
  const containerQueries = []
  const containerDeclarations = []
  let totalRules = 0

  const legacyTransitionBudget = buildAllowlistBudget(options.legacyNonCompositedTransitions)
  const perFileOptions = { ...options, _legacyTransitionBudget: legacyTransitionBudget }

  for (const relPath of files) {
    const content = override ? override[relPath] : readFileSync(resolve(root, relPath), 'utf8')
    const result = analyzeCssContent(relPath, content, perFileOptions)
    totalRules += result.ruleCount
    hazards.push(...result.hazards)
    hasSelectors.push(...result.hasSelectors)
    containerQueries.push(...result.containerQueries)
    containerDeclarations.push(...result.containerDeclarations)
  }

  for (const [allowKey, remaining] of legacyTransitionBudget.entries()) {
    if (remaining <= 0) continue
    const file = allowKey.split('::')[0] || '<config>'
    hazards.push({
      ruleId: 'css-stale-legacy-transition-allowlist',
      category: 'compositor-pipeline',
      severity: 'error',
      file,
      line: 1,
      target: allowKey,
      unusedCount: remaining,
      reason: `Legacy non-composited CSS transition allowlist entry "${allowKey}" has ${remaining} unused slot(s); remove it so the ratchet only shrinks.`,
    })
  }

  return {
    filesScanned: files.length,
    files,
    totalRules,
    hasSelectors,
    containerQueries,
    containerDeclarations,
    hazards,
  }
}
