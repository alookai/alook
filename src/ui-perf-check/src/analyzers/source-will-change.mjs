import ts from 'typescript'
import {
  hasNonZeroBackdropBlur,
  isTransientDataAttr,
  LAYOUT_PROPERTIES,
  WILL_CHANGE_RESET_RE,
} from './css-gpu-rules.mjs'

const WILL_CHANGE_UTILITY_RE = /^will-change-(transform|opacity|contents|scroll|\[[^\]]+\])$/i
const BACKDROP_BLUR_UTILITY_RE = /^backdrop-blur(?:-(?!none$)([a-z0-9-]+|\[[^\]]+\]))?$/i
const TRANSIENT_SIMPLE_VARIANTS = new Set([
  'hover',
  'active',
  'focus',
  'focus-visible',
  'group-hover',
  'group-active',
])
const TRANSIENT_MOTION_EXPR_RE = /drag|swip|anim|motion|throw|resiz/i
const NON_TRANSIENT_MOTION_EXPR_RE = /reduced|disable|no[-_]?motion/i
const RESTING_LITERAL_RE = /^(?:false|0|none|idle|closed|hidden|)$/i
const FULLSCREEN_CLASS_RE = /\bfixed\b.*\binset-0\b|\binset-0\b.*\bfixed\b|fullscreen|lightbox/i
const ZERO_BLUR_ARBITRARY_RE = /^0(?:px|rem|em|%)?$/i

export function splitTailwindVariantPrefix(token) {
  let depth = 0
  let lastColon = -1
  for (let i = 0; i < token.length; i++) {
    const ch = token[i]
    if (ch === '[') depth += 1
    else if (ch === ']') {
      if (depth === 0) return null
      depth -= 1
    } else if (ch === ':' && depth === 0) {
      lastColon = i
    }
  }
  if (depth !== 0) return null
  const prefix = lastColon >= 0 ? token.slice(0, lastColon + 1) : ''
  const utility = lastColon >= 0 ? token.slice(lastColon + 1) : token
  if (prefix && !isValidVariantPrefix(prefix)) return null
  return { prefix, utility }
}

function isValidVariantPrefix(prefix) {
  let depth = 0
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i]
    if (ch === '[') {
      depth += 1
      continue
    }
    if (ch === ']') {
      depth -= 1
      continue
    }
    if (depth === 0) {
      const code = ch.charCodeAt(0)
      const isAlnum =
        (code >= 97 && code <= 122) ||
        (code >= 65 && code <= 90) ||
        (code >= 48 && code <= 57)
      if (!isAlnum && ch !== '_' && ch !== ':' && ch !== '/' && ch !== '-' && ch !== '*' && ch !== '@') {
        return false
      }
    }
  }
  return true
}

function splitVariantPrefixParts(prefix) {
  const parts = []
  let depth = 0
  let start = 0
  for (let i = 0; i < prefix.length; i++) {
    const ch = prefix[i]
    if (ch === '[') depth += 1
    else if (ch === ']') depth = Math.max(0, depth - 1)
    else if (ch === ':' && depth === 0) {
      parts.push(prefix.slice(start, i))
      start = i + 1
    }
  }
  return parts
}

export function stripImportantModifier(utility) {
  let core = utility
  if (core.startsWith('!')) core = core.slice(1)
  if (core.endsWith('!')) core = core.slice(0, -1)
  return core
}

export function isReducedMotionPrefix(prefix) {
  return prefix.length > 0 && splitVariantPrefixParts(prefix).some(p => p.toLowerCase() === 'motion-reduce')
}

export function unwrapExpression(expr) {
  let cur = expr
  while (
    cur &&
    (ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur))
  ) {
    cur = cur.expression
  }
  return cur
}

function isTransientTailwindVariant(prefix) {
  if (!prefix) return false
  for (const variant of splitVariantPrefixParts(prefix)) {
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

function readStaticLiteralPolarity(expr) {
  const cur = unwrapExpression(expr)
  if (!cur) return null
  if (
    cur.kind === ts.SyntaxKind.FalseKeyword ||
    cur.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isIdentifier(cur) && cur.text === 'undefined')
  ) {
    return 'falsy'
  }
  if (cur.kind === ts.SyntaxKind.TrueKeyword) return 'truthy'
  if (ts.isNumericLiteral(cur)) return Number(cur.text) === 0 ? 'falsy' : 'truthy'
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
    return RESTING_LITERAL_RE.test(cur.text.trim()) ? 'falsy' : 'truthy'
  }
  return null
}

function isSimpleTransientMotionLeaf(expr) {
  if (!expr) return false
  const text = expr.getText()
  return TRANSIENT_MOTION_EXPR_RE.test(text) && !NON_TRANSIENT_MOTION_EXPR_RE.test(text)
}

function evalTransientMotionCondition(expr, wantPositive = true) {
  const cur = unwrapExpression(expr)
  if (!cur) return false
  if (ts.isPrefixUnaryExpression(cur) && cur.operator === ts.SyntaxKind.ExclamationToken) {
    return evalTransientMotionCondition(cur.operand, !wantPositive)
  }
  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      return wantPositive
        ? evalTransientMotionCondition(cur.left, true) || evalTransientMotionCondition(cur.right, true)
        : evalTransientMotionCondition(cur.left, false) && evalTransientMotionCondition(cur.right, false)
    }
    if (op === ts.SyntaxKind.BarBarToken) {
      return wantPositive
        ? evalTransientMotionCondition(cur.left, true) && evalTransientMotionCondition(cur.right, true)
        : evalTransientMotionCondition(cur.left, false) || evalTransientMotionCondition(cur.right, false)
    }
    if (
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken
    ) {
      const isEq = op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.EqualsEqualsToken
      const leftLit = readStaticLiteralPolarity(cur.left)
      const rightLit = readStaticLiteralPolarity(cur.right)
      if (leftLit && rightLit) return false
      const litPolarity = leftLit ?? rightLit
      const otherExpr = leftLit ? cur.right : rightLit ? cur.left : null
      if (!litPolarity || !otherExpr) return false
      const effectivePositive = litPolarity === 'falsy' ? !isEq : isEq
      return evalTransientMotionCondition(otherExpr, wantPositive ? effectivePositive : !effectivePositive)
    }
    return false
  }
  return wantPositive && isSimpleTransientMotionLeaf(cur)
}

function isGuardedByTransientMotionExpr(node) {
  let prev = node
  for (let cur = node.parent; cur; prev = cur, cur = cur.parent) {
    if (ts.isJsxAttribute(cur) || ts.isVariableDeclaration(cur)) break
    if (
      ts.isBinaryExpression(cur) &&
      cur.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken &&
      cur.right === prev &&
      evalTransientMotionCondition(cur.left, true)
    ) {
      return true
    }
    if (ts.isConditionalExpression(cur)) {
      if (cur.whenTrue === prev && evalTransientMotionCondition(cur.condition, true)) return true
      if (cur.whenFalse === prev && evalTransientMotionCondition(cur.condition, false)) return true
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

function pushBackdropBlurHazard({ filePath, line, token, label = 'Tailwind', hazards, seen }) {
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
      `${label} "${token}" inside a message scroll-list card forces per-frame offscreen WebKit/Blink ` +
      'backdrop resampling while scrolling; use an opaque or subtle-gradient surface instead.',
  })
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
    const parts = splitTailwindVariantPrefix(token)
    if (!parts || isReducedMotionPrefix(parts.prefix)) continue
    const core = stripImportantModifier(parts.utility)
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
        isTransientVariant: isTransientTailwindVariant(parts.prefix),
        hazards,
        seen,
      })
      continue
    }
    if (core.startsWith('[') && core.endsWith(']') && core.length > 2) {
      const inner = core.slice(1, -1)
      const colonIdx = inner.indexOf(':')
      if (colonIdx > 0) {
        const cssProp = inner.slice(0, colonIdx).trim().toLowerCase()
        const rawValue = inner.slice(colonIdx + 1).replaceAll('_', ' ')
        if (cssProp === 'will-change') {
          pushWillChangeHazards({
            filePath,
            line,
            token,
            rawProps: rawValue,
            node: item.node,
            isListRowFile,
            isTransientVariant: isTransientTailwindVariant(parts.prefix),
            hazards,
            seen,
          })
          continue
        }
        if (
          (cssProp === 'backdrop-filter' || cssProp === '-webkit-backdrop-filter') &&
          isScrollListCardFile &&
          !isFullscreenClass &&
          hasNonZeroBackdropBlur(rawValue)
        ) {
          pushBackdropBlurHazard({ filePath, line, token, hazards, seen })
          continue
        }
      }
    }
    if (!isScrollListCardFile || isFullscreenClass) continue
    const blurMatch = BACKDROP_BLUR_UTILITY_RE.exec(core)
    if (!blurMatch) continue
    const size = blurMatch[1]
    if (size && size.startsWith('[') && ZERO_BLUR_ARBITRARY_RE.test(size.slice(1, -1).trim())) continue
    pushBackdropBlurHazard({ filePath, line, token, hazards, seen })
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
    pushBackdropBlurHazard({
      filePath,
      line,
      token: `style:${entry.propName}=${entry.value}`,
      label: 'Inline',
      hazards,
      seen,
    })
  }
}
