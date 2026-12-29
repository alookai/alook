import ts from 'typescript'
import {
  hasNonZeroBackdropBlur,
  isTransientDataAttr,
  LAYOUT_PROPERTIES,
  WILL_CHANGE_RESET_RE,
} from './css-gpu-rules.mjs'

const WILL_CHANGE_UTILITY_RE = /^will-change-(transform|opacity|contents|scroll|\[[^\]]+\])$/i
const BACKDROP_BLUR_UTILITY_RE = /^backdrop-blur(?:-(xs|sm|md|lg|xl|2xl|3xl|\[[^\]]+\]))?$/i
const TRANSIENT_SIMPLE_VARIANTS = new Set([
  'hover',
  'active',
  'focus',
  'focus-visible',
  'group-hover',
  'group-active',
])
const TRANSIENT_MOTION_EXPR_RE = /drag|swipe|anim|motion|throw|resiz/i
const NON_TRANSIENT_MOTION_EXPR_RE = /reduced|disable|no[-_]?motion/i
const FULLSCREEN_CLASS_RE = /\bfixed\b.*\binset-0\b|\binset-0\b.*\bfixed\b|fullscreen|lightbox/i
const ZERO_BLUR_ARBITRARY_RE = /^0(?:px|rem|em|%)?$/i

function splitVariants(token) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]
    if (ch === '[') depth += 1
    else if (ch === ']') depth = Math.max(0, depth - 1)
    else if (ch === ':' && depth === 0) {
      parts.push(token.slice(start, i))
      start = i + 1
    }
  }
  return { variants: parts, utility: token.slice(start) }
}

function isTransientTailwindVariant(token) {
  const { variants } = splitVariants(token)
  for (const variant of variants) {
    const lower = variant.toLowerCase()
    if (TRANSIENT_SIMPLE_VARIANTS.has(lower)) return true
    const dataMatch = /^(?:group-|peer-)?data-\[([^\]]+)\](?:\/[a-z0-9-]+)?$/i.exec(variant)
    if (dataMatch) {
      const expr = dataMatch[1]
      const eqIdx = expr.indexOf('=')
      const name = (eqIdx === -1 ? expr : expr.slice(0, eqIdx)).trim()
      const val = eqIdx === -1 ? undefined : expr.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '')
      if (isTransientDataAttr(name, val)) return true
    }
  }
  return false
}

function unwrapNegation(expr) {
  let cur = expr
  let negated = false
  while (cur) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression
    } else if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.ExclamationToken) {
      negated = !negated
      cur = cur.operand
    } else {
      break
    }
  }
  return { expr: cur, negated }
}

function isTransientMotionExpr(expr) {
  if (!expr) return false
  const text = expr.getText()
  return TRANSIENT_MOTION_EXPR_RE.test(text) && !NON_TRANSIENT_MOTION_EXPR_RE.test(text)
}

function isGuardedByTransientMotionExpr(node) {
  let prev = node
  for (let cur = node.parent; cur; prev = cur, cur = cur.parent) {
    if (ts.isJsxAttribute(cur) || ts.isVariableDeclaration(cur)) break
    if (
      ts.isBinaryExpression(cur) &&
      cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      cur.right === prev
    ) {
      const { expr, negated } = unwrapNegation(cur.left)
      if (!negated && isTransientMotionExpr(expr)) return true
    }
    if (ts.isConditionalExpression(cur)) {
      const { expr, negated } = unwrapNegation(cur.condition)
      const activeBranch = negated ? cur.whenFalse : cur.whenTrue
      if (activeBranch === prev && isTransientMotionExpr(expr)) return true
    }
  }
  return false
}

function parseWillChangeProps(rawValue) {
  const cleaned = String(rawValue ?? '').replaceAll('_', ' ').replace(/\s*!important\s*$/i, '').trim()
  if (!cleaned || WILL_CHANGE_RESET_RE.test(cleaned)) return { isReset: true, layoutProps: [] }
  const props = cleaned.split(',').map(p => p.trim().toLowerCase()).filter(Boolean)
  const layoutProps = [...new Set(props.filter(p => LAYOUT_PROPERTIES.has(p)))].sort()
  return { isReset: false, layoutProps }
}

function pushWillChangeHazards({
  filePath,
  line,
  token,
  rawProps,
  node,
  isListRowFile,
  isTransientVariant,
  hazards,
  seen,
}) {
  const { isReset, layoutProps } = parseWillChangeProps(rawProps)
  if (isReset) return
  if (layoutProps.length > 0) {
    const layoutKey = `${line}:will-change-layout:${token}`
    if (!seen.has(layoutKey)) {
      seen.add(layoutKey)
      hazards.push({
        ruleId: 'css-will-change-layout-prop',
        category: 'compositor-pipeline',
        severity: 'error',
        file: filePath,
        line,
        classToken: token,
        offendingProperties: layoutProps,
        reason:
          `"${token}" sets will-change on layout property (${layoutProps.join(', ')}), ` +
          'which cannot be composited and forces per-frame layout/paint; restrict will-change to transform/opacity.',
      })
    }
  }
  if (!isListRowFile || isTransientVariant || isGuardedByTransientMotionExpr(node)) return
  const key = `${line}:will-change:${token}`
  if (seen.has(key)) return
  seen.add(key)
  hazards.push({
    ruleId: 'css-list-row-permanent-will-change',
    category: 'compositor-pipeline',
    severity: 'error',
    file: filePath,
    line,
    classToken: token,
    reason:
      `Permanent resting "${token}" on repeated list/sidebar rows multiplies GPU backing layers; ` +
      'gate will-change on active drag/motion state or omit it.',
  })
}

function stripImportant(utility) {
  let core = utility
  if (core.startsWith('!')) core = core.slice(1)
  if (core.endsWith('!')) core = core.slice(0, -1)
  return core
}

export function inspectWillChangeClassItem({
  filePath,
  item,
  line,
  hazards,
  seen,
  isListRowFile,
  isScrollListCardFile,
}) {
  const tokens = item.text.split(/\s+/).filter(Boolean)
  const isFullscreenClass = FULLSCREEN_CLASS_RE.test(item.text)
  for (const token of tokens) {
    const { utility } = splitVariants(token)
    const core = stripImportant(utility)
    const wcMatch = WILL_CHANGE_UTILITY_RE.exec(core)
    if (wcMatch) {
      const arg = wcMatch[1]
      const rawProps = arg.startsWith('[') ? arg.slice(1, -1) : arg
      pushWillChangeHazards({
        filePath,
        line,
        token,
        rawProps,
        node: item.node,
        isListRowFile,
        isTransientVariant: isTransientTailwindVariant(token),
        hazards,
        seen,
      })
      continue
    }
    if (!isScrollListCardFile || isFullscreenClass) continue
    const blurMatch = BACKDROP_BLUR_UTILITY_RE.exec(core)
    if (!blurMatch) continue
    const size = blurMatch[1]
    if (size && size.startsWith('[') && ZERO_BLUR_ARBITRARY_RE.test(size.slice(1, -1).trim())) continue
    const key = `${line}:backdrop-blur:${token}`
    if (seen.has(key)) continue
    seen.add(key)
    hazards.push({
      ruleId: 'css-scroll-list-backdrop-blur',
      category: 'compositor-pipeline',
      severity: 'error',
      file: filePath,
      line,
      classToken: token,
      reason:
        `Tailwind "${token}" inside a message scroll-list card forces per-frame offscreen WebKit/Blink ` +
        'backdrop resampling while scrolling; use an opaque or subtle-gradient surface instead.',
    })
  }
}

export function inspectInlineGpuStyleEntry({
  entry,
  filePath,
  line,
  hazards,
  seen,
  isListRowFile,
  isScrollListCardFile,
}) {
  if (entry.propName === 'willChange') {
    pushWillChangeHazards({
      filePath,
      line,
      token: `style:willChange=${entry.value}`,
      rawProps: entry.value,
      node: entry.node,
      isListRowFile,
      isTransientVariant: false,
      hazards,
      seen,
    })
    return
  }
  if (
    isScrollListCardFile &&
    (entry.propName === 'backdropFilter' || entry.propName === 'WebkitBackdropFilter') &&
    hasNonZeroBackdropBlur(entry.value)
  ) {
    const token = `style:${entry.propName}=${entry.value}`
    const key = `${line}:backdrop-blur:${token}`
    if (seen.has(key)) return
    seen.add(key)
    hazards.push({
      ruleId: 'css-scroll-list-backdrop-blur',
      category: 'compositor-pipeline',
      severity: 'error',
      file: filePath,
      line,
      classToken: token,
      reason:
        `Inline "${token}" inside a message scroll-list card forces per-frame offscreen WebKit/Blink ` +
        'backdrop resampling while scrolling; use an opaque or subtle-gradient surface instead.',
    })
  }
}
