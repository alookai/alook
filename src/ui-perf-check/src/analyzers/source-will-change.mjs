import ts from 'typescript'
import { LAYOUT_WILL_CHANGE_PROPERTIES } from './css.mjs'

const TAILWIND_WILL_CHANGE_RE =
  /(?:^|\s)((?:[a-z0-9-[\]/*@]+:)*!?will-change-(?:transform|opacity|contents|scroll|\[[^\]]+\])!?)(?=\s|$)/g
const TAILWIND_TRANSIENT_VARIANT_RE = /(?:^|:)(?:hover|active|focus|focus-visible|group-hover|group-active|data-\[)/i
const TRANSIENT_MOTION_EXPR_RE = /drag|swipe|anim|motion|throw|resiz/i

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
      if (!negated && expr && TRANSIENT_MOTION_EXPR_RE.test(expr.getText())) return true
    }
    if (ts.isConditionalExpression(cur)) {
      const { expr, negated } = unwrapNegation(cur.condition)
      const activeBranch = negated ? cur.whenFalse : cur.whenTrue
      if (activeBranch === prev && expr && TRANSIENT_MOTION_EXPR_RE.test(expr.getText())) return true
    }
  }
  return false
}

function extractTailwindArbitraryWillChangeLayoutProps(token) {
  const match = /will-change-\[([^\]]+)\]/i.exec(token)
  if (!match) return []
  const props = match[1]
    .replaceAll('_', ' ')
    .split(',')
    .map(p => p.trim().toLowerCase())
    .filter(Boolean)
  return [...new Set(props.filter(p => LAYOUT_WILL_CHANGE_PROPERTIES.has(p)))].sort()
}

export function inspectWillChangeClassItem({ filePath, item, line, hazards, seen, isListRowFile }) {
  for (const match of item.text.matchAll(TAILWIND_WILL_CHANGE_RE)) {
    const token = match[1].trim()
    const layoutProps = extractTailwindArbitraryWillChangeLayoutProps(token)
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
            `Tailwind "${token}" sets will-change on layout property (${layoutProps.join(', ')}), ` +
            'which cannot be composited and forces per-frame layout/paint; restrict will-change to transform/opacity.',
        })
      }
    }
    if (!isListRowFile) continue
    if (TAILWIND_TRANSIENT_VARIANT_RE.test(token) || isGuardedByTransientMotionExpr(item.node)) continue
    const key = `${line}:will-change:${token}`
    if (seen.has(key)) continue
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
}
