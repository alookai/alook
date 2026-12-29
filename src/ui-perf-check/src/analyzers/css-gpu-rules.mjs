export const LAYOUT_WILL_CHANGE_PROPERTIES = new Set([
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
  'top',
  'right',
  'bottom',
  'left',
  'inset',
  'inset-block',
  'inset-inline',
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
  'flex',
  'flex-basis',
  'flex-grow',
  'flex-shrink',
  'gap',
  'row-gap',
  'column-gap',
  'grid-template-rows',
  'grid-template-columns',
])

const FULLSCREEN_OVERLAY_SELECTOR_RE = /fullscreen|lightbox|\.fixed\.inset-0/i
const TRANSIENT_MOTION_SELECTOR_RE =
  /\[data-[a-z-]*(?:motion|drag|dragging|swiping|animating|active|open|phase|visible)\b|:active\b|:hover\b|:focus-visible\b/i
const WILL_CHANGE_RESET_RE = /^(?:auto|initial|unset|inherit|revert|revert-layer)$/i
const BACKDROP_BLUR_CALL_RE = /\bblur\s*\(([^)]*)\)/gi
const ZERO_BLUR_ARG_RE = /^\s*0(?:px|rem|em|%)?\s*$/i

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

function hasNonZeroBackdropBlur(value) {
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
      const layoutProps = [...new Set(props.filter(p => LAYOUT_WILL_CHANGE_PROPERTIES.has(p)))].sort()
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
      const isRestingListRowRule = rule.selectors.some(
        s => matchesSelector(s.selector, listRowSelectorPatterns) && !TRANSIENT_MOTION_SELECTOR_RE.test(s.selector),
      )
      if (isRestingListRowRule) {
        hazards.push({
          ruleId: 'css-list-row-permanent-will-change',
          category: 'compositor-pipeline',
          severity: 'error',
          file: filePath,
          line: decl.line,
          selector: ruleSelector,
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
    const isScrollListBackdropRule = rule.selectors.some(
      s =>
        !FULLSCREEN_OVERLAY_SELECTOR_RE.test(s.selector) &&
        (isScrollListCardFile || matchesSelector(s.selector, hotListPatterns)),
    )
    if (isScrollListBackdropRule) {
      hazards.push({
        ruleId: 'css-scroll-list-backdrop-blur',
        category: 'compositor-pipeline',
        severity: 'error',
        file: filePath,
        line: decl.line,
        selector: ruleSelector,
        declaration: `${decl.property}: ${decl.value}`,
        reason:
          'backdrop-filter: blur(...) inside a message scroll-list card forces per-frame offscreen ' +
          'WebKit/Blink backdrop resampling while scrolling; use an opaque or subtle-gradient surface instead.',
      })
    }
  }
}
