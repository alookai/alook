export const LAYOUT_PROPERTIES = new Set([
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
])

export const FULLSCREEN_OVERLAY_SELECTOR_RE = /fullscreen|lightbox|\.fixed\.inset-0/i
const TRANSIENT_PSEUDO_RE = /:active\b|:hover\b|:focus-visible\b/i
const DATA_ATTR_RE = /\[data-([a-z0-9-]+)(?:\s*[~|^$*]?=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?[^\]]*\]/gi
const TRANSIENT_DATA_NAME_RE = /(?:^|-)(?:motion|drag|dragging|swiping|animating|active|open|phase|visible)(?:-|$)/i
const NON_TRANSIENT_DATA_NAME_RE = /reduced-motion/i
const FALSY_DATA_VALUE_RE = /^(?:false|0|none|idle|closed|hidden|)$/i
export const WILL_CHANGE_RESET_RE = /^(?:auto|initial|unset|inherit|revert|revert-layer)$/i
const BACKDROP_BLUR_CALL_RE = /\bblur\s*\(([^)]*)\)/gi
const ZERO_BLUR_ARG_RE = /^\s*0(?:px|rem|em|%)?\s*$/i

export function isTransientDataAttr(attrName, rawValue) {
  if (!TRANSIENT_DATA_NAME_RE.test(attrName) || NON_TRANSIENT_DATA_NAME_RE.test(attrName)) return false
  if (rawValue === undefined) return true
  return !FALSY_DATA_VALUE_RE.test(String(rawValue).trim())
}

function stripNotPseudo(selector) {
  const input = String(selector ?? '')
  let out = ''
  let i = 0
  while (i < input.length) {
    if (input.slice(i, i + 5).toLowerCase() === ':not(') {
      let depth = 1
      let quote = null
      let j = i + 5
      while (j < input.length && depth > 0) {
        const ch = input[j]
        if (quote) {
          if (ch === '\\') {
            j += 2
            continue
          }
          if (ch === quote) quote = null
        } else if (ch === '"' || ch === "'") {
          quote = ch
        } else if (ch === '(') {
          depth += 1
        } else if (ch === ')') {
          depth -= 1
        }
        j += 1
      }
      i = j
      continue
    }
    out += input[i]
    i += 1
  }
  return out
}

function splitTopLevelCommas(selectorList) {
  const parts = []
  let depthParen = 0
  let depthBracket = 0
  let quote = null
  let start = 0
  for (let i = 0; i < selectorList.length; i++) {
    const ch = selectorList[i]
    if (quote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(') depthParen += 1
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1)
    else if (ch === '[') depthBracket += 1
    else if (ch === ']') depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === ',' && depthParen === 0 && depthBracket === 0) {
      const part = selectorList.slice(start, i).trim().replace(/\s+/g, ' ')
      if (part) parts.push(part)
      start = i + 1
    }
  }
  const tail = selectorList.slice(start).trim().replace(/\s+/g, ' ')
  if (tail) parts.push(tail)
  return parts
}

function resolveEffectiveSelectors(rule) {
  const parentPreludes = (rule.atContext ?? []).filter(ctx => !String(ctx).trim().startsWith('@'))
  const leafSelectors = rule.selectors.map(s => s.selector)
  if (parentPreludes.length === 0) return leafSelectors
  let current = splitTopLevelCommas(parentPreludes[0])
  for (let idx = 1; idx < parentPreludes.length; idx++) {
    const nextParts = splitTopLevelCommas(parentPreludes[idx])
    current = combineNestedSelectors(current, nextParts)
  }
  return combineNestedSelectors(current, leafSelectors)
}

function combineNestedSelectors(parents, children) {
  const out = []
  for (const parent of parents) {
    for (const child of children) {
      const combined = child.includes('&') ? child.replaceAll('&', parent) : `${parent} ${child}`
      out.push(combined.replace(/\s+/g, ' ').trim())
    }
  }
  return out
}

function isTransientMotionSelector(selector) {
  const stripped = stripNotPseudo(selector)
  if (TRANSIENT_PSEUDO_RE.test(stripped)) return true
  for (const match of stripped.matchAll(DATA_ATTR_RE)) {
    const val = match[2] ?? match[3] ?? match[4]
    if (isTransientDataAttr(match[1], val)) return true
  }
  return false
}

export function matchesFilePatterns(filePath, patterns = []) {
  if (!patterns || patterns.length === 0) return false
  const normalized = String(filePath ?? '').replaceAll('\\', '/')
  const lower = normalized.toLowerCase()
  for (const entry of patterns) {
    if (entry instanceof RegExp) {
      if (entry.test(normalized)) return true
    } else if (typeof entry === 'string' && entry.length > 0) {
      if (lower.includes(entry.toLowerCase())) return true
    }
  }
  return false
}

export function hasNonZeroBackdropBlur(value) {
  for (const match of String(value ?? '').matchAll(BACKDROP_BLUR_CALL_RE)) {
    if (!ZERO_BLUR_ARG_RE.test(match[1])) return true
  }
  return false
}

export function collectGpuCssDeclHazards({
  decl,
  filePath,
  rule,
  ruleSelector,
  isScrollListCardFile,
  hotListPatterns,
  listRowSelectorPatterns,
  matchesSelector,
  stripImportantSuffix,
  hazards,
}) {
  if (decl.property === 'will-change') {
    const cleanWillChange = stripImportantSuffix(decl.value)
    if (cleanWillChange && !WILL_CHANGE_RESET_RE.test(cleanWillChange)) {
      const props = cleanWillChange.split(',').map(p => p.trim().toLowerCase()).filter(Boolean)
      const layoutProps = [...new Set(props.filter(p => LAYOUT_PROPERTIES.has(p)))].sort()
      if (layoutProps.length > 0) {
        hazards.push({
          ruleId: 'css-will-change-layout-prop',
          category: 'compositor-pipeline',
          severity: 'error',
          file: filePath,
          line: decl.line,
          selector: ruleSelector,
          declaration: `${decl.property}: ${decl.value}`,
          offendingProperties: layoutProps,
          reason:
            `will-change includes layout property (${layoutProps.join(', ')}), ` +
            'which cannot be composited and forces per-frame layout/paint; restrict will-change to transform/opacity.',
        })
      }
      const effectiveSelectors = resolveEffectiveSelectors(rule)
      const isRestingListRowRule = effectiveSelectors.some(
        sel => matchesSelector(sel, listRowSelectorPatterns) && !isTransientMotionSelector(sel),
      )
      if (isRestingListRowRule) {
        hazards.push({
          ruleId: 'css-list-row-permanent-will-change',
          category: 'compositor-pipeline',
          severity: 'error',
          file: filePath,
          line: decl.line,
          selector: effectiveSelectors.join(', ') || ruleSelector,
          declaration: `${decl.property}: ${decl.value}`,
          reason:
            'Permanent resting will-change on repeated list/sidebar rows multiplies GPU backing layers; ' +
            'gate will-change strictly on an active motion/drag state or omit it.',
        })
      }
    }
  }
  if (
    (decl.property === 'backdrop-filter' || decl.property === '-webkit-backdrop-filter') &&
    hasNonZeroBackdropBlur(decl.value)
  ) {
    const effectiveSelectors = resolveEffectiveSelectors(rule)
    const isScrollListBackdropRule = effectiveSelectors.some(
      sel =>
        !FULLSCREEN_OVERLAY_SELECTOR_RE.test(sel) &&
        (isScrollListCardFile || matchesSelector(sel, hotListPatterns)),
    )
    if (isScrollListBackdropRule) {
      hazards.push({
        ruleId: 'css-scroll-list-backdrop-blur',
        category: 'compositor-pipeline',
        severity: 'error',
        file: filePath,
        line: decl.line,
        selector: effectiveSelectors.join(', ') || ruleSelector,
        declaration: `${decl.property}: ${decl.value}`,
        reason:
          'backdrop-filter: blur(...) inside a message scroll-list card forces per-frame offscreen ' +
          'WebKit/Blink backdrop resampling while scrolling; use an opaque or subtle-gradient surface instead.',
      })
    }
  }
}
