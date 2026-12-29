import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import ts from 'typescript'
import {
  buildAllowlistBudget,
  extractTransitionProperties,
  matchesFilePatterns,
  NON_COMPOSITED_TRANSITION_PROPERTIES,
} from './css.mjs'
import { inspectInlineGpuStyleEntry, inspectWillChangeClassItem } from './source-will-change.mjs'

export function isProductionUiSourceFile(relPath) {
  return !/(?:^|\/)(?:node_modules|dist|\.next|out|test|tests|__tests__|test-runtime|test-integration|e2e|e2e-ui|__mocks__|fixtures|stories)(?:\/|$)|\.(?:test|spec|dom\.test|stories|d)\.[cm]?[jt]sx?$/i.test(relPath)
}

export function discoverUiSourceFiles(root, roots = []) {
  const results = []
  function walk(dir) {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      const rel = relative(root, full).replaceAll('\\', '/')
      if (!isProductionUiSourceFile(rel)) continue
      if (entry.isDirectory()) walk(full)
      else if (/\.[cm]?[jt]sx?$/.test(entry.name)) results.push(full)
    }
  }
  for (const r of roots) walk(resolve(root, r))
  return [...new Set(results)].sort()
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

function enclosingFunctionName(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if ((ts.isFunctionDeclaration(cur) || ts.isMethodDeclaration(cur)) && cur.name) {
      return cur.name.getText()
    }
    if ((ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) && ts.isVariableDeclaration(cur.parent)) {
      return cur.parent.name.getText()
    }
  }
  return '<module>'
}

function isDocumentRootExpr(expr, rootAliases) {
  const text = expr.getText().replace(/\s+/g, '')
  if (
    text === 'document' ||
    text === 'document.body' ||
    text === 'document.documentElement' ||
    text === 'window.document' ||
    text === 'window.document.body' ||
    text === 'window.document.documentElement'
  ) {
    return text
  }
  if (ts.isIdentifier(expr) && rootAliases.has(expr.text)) {
    return `${expr.text} (${rootAliases.get(expr.text)})`
  }
  return null
}

function readObjectLiteralBool(obj, propName) {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
    if (key !== propName) continue
    if (prop.initializer.kind === ts.SyntaxKind.TrueKeyword) return true
    if (prop.initializer.kind === ts.SyntaxKind.FalseKeyword) return false
  }
  return null
}

function readObjectLiteralStringArray(obj, propName) {
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue
    const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
    if (key !== propName) continue
    if (!ts.isArrayLiteralExpression(prop.initializer)) return null
    const values = []
    for (const el of prop.initializer.elements) {
      if (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el)) {
        values.push(el.text)
      } else {
        return null
      }
    }
    return values
  }
  return null
}

function collectClassStringsFromExpr(expr, out) {
  if (!expr) return
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    out.push({ node: expr, text: expr.text })
    return
  }
  if (ts.isTemplateExpression(expr)) {
    if (expr.head.text) out.push({ node: expr.head, text: expr.head.text })
    for (const span of expr.templateSpans) {
      collectClassStringsFromExpr(span.expression, out)
      if (span.literal.text) out.push({ node: span.literal, text: span.literal.text })
    }
    return
  }
  if (ts.isJsxExpression(expr) && expr.expression) {
    collectClassStringsFromExpr(expr.expression, out)
    return
  }
  if (ts.isParenthesizedExpression(expr)) {
    collectClassStringsFromExpr(expr.expression, out)
    return
  }
  if (ts.isConditionalExpression(expr)) {
    collectClassStringsFromExpr(expr.whenTrue, out)
    collectClassStringsFromExpr(expr.whenFalse, out)
    return
  }
  if (ts.isBinaryExpression(expr)) {
    if (expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      collectClassStringsFromExpr(expr.right, out)
    } else if (expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      collectClassStringsFromExpr(expr.left, out)
      collectClassStringsFromExpr(expr.right, out)
    }
    return
  }
  if (ts.isArrayLiteralExpression(expr)) {
    for (const el of expr.elements) collectClassStringsFromExpr(el, out)
    return
  }
  if (ts.isObjectLiteralExpression(expr)) {
    for (const prop of expr.properties) {
      if (ts.isPropertyAssignment(prop)) {
        if (ts.isStringLiteral(prop.name)) out.push({ node: prop.name, text: prop.name.text })
        collectClassStringsFromExpr(prop.initializer, out)
      }
    }
    return
  }
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression.getText()
    if (/^(?:cn|clsx|twMerge|cx|cva)$/.test(callee)) {
      for (const arg of expr.arguments) collectClassStringsFromExpr(arg, out)
    } else if (
      ts.isPropertyAccessExpression(expr.expression) &&
      /^(?:join|filter|concat|trim)$/.test(expr.expression.name.text)
    ) {
      collectClassStringsFromExpr(expr.expression.expression, out)
      if (expr.expression.name.text === 'concat') {
        for (const arg of expr.arguments) collectClassStringsFromExpr(arg, out)
      }
    }
  }
}

const TAILWIND_TRANSITION_ALL_RE = /(?:^|\s)(?:[a-z0-9_[\]:/-]+:)?transition-all(?=\s|$)/g

function splitTailwindVariantPrefix(token) {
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

function stripImportantModifier(utility) {
  let core = utility
  if (core.startsWith('!')) core = core.slice(1)
  if (core.endsWith('!')) core = core.slice(0, -1)
  return core
}

function isReducedMotionPrefix(prefix) {
  return prefix.length > 0 && prefix.toLowerCase().split(':').includes('motion-reduce')
}

function unwrapExpression(expr) {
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

function collectStaticStringValues(expr, out) {
  const cur = unwrapExpression(expr)
  if (!cur) return
  if (ts.isStringLiteral(cur) || ts.isNoSubstitutionTemplateLiteral(cur)) {
    out.push({ node: cur, text: cur.text })
    return
  }
  if (ts.isTemplateExpression(cur)) {
    let variants = [cur.head.text]
    for (const span of cur.templateSpans) {
      const literalText = span.literal.text
      const subValues = []
      collectStaticStringValues(span.expression, subValues)
      if (subValues.length > 0 && variants.length * subValues.length <= 8) {
        const next = []
        for (const base of variants) {
          for (const sub of subValues) {
            next.push(`${base}${sub.text}${literalText}`)
          }
        }
        variants = next
      } else {
        const placeholder = /^m?s(?:\s|,|$)/i.test(literalText) ? '0' : 'var(--dynamic)'
        variants = variants.map(base => `${base}${placeholder}${literalText}`)
      }
    }
    for (const text of variants) {
      out.push({ node: cur, text })
    }
    return
  }
  if (ts.isConditionalExpression(cur)) {
    collectStaticStringValues(cur.whenTrue, out)
    collectStaticStringValues(cur.whenFalse, out)
    return
  }
  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      collectStaticStringValues(cur.right, out)
    } else if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      collectStaticStringValues(cur.left, out)
      collectStaticStringValues(cur.right, out)
    }
  }
}

function collectInlineStyleTransitions(expr, out) {
  if (!expr) return
  if (ts.isJsxExpression(expr) && expr.expression) {
    collectInlineStyleTransitions(expr.expression, out)
    return
  }
  const cur = unwrapExpression(expr)
  if (!cur) return
  if (ts.isConditionalExpression(cur)) {
    collectInlineStyleTransitions(cur.whenTrue, out)
    collectInlineStyleTransitions(cur.whenFalse, out)
    return
  }
  if (ts.isBinaryExpression(cur)) {
    const op = cur.operatorToken.kind
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) {
      collectInlineStyleTransitions(cur.right, out)
    } else if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      collectInlineStyleTransitions(cur.left, out)
      collectInlineStyleTransitions(cur.right, out)
    }
    return
  }
  if (ts.isObjectLiteralExpression(cur)) {
    for (const prop of cur.properties) {
      if (ts.isSpreadAssignment(prop)) {
        collectInlineStyleTransitions(prop.expression, out)
        continue
      }
      if (!ts.isPropertyAssignment(prop)) continue
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
      if (
        key !== 'transition' &&
        key !== 'transitionProperty' &&
        key !== 'willChange' &&
        key !== 'backdropFilter' &&
        key !== 'WebkitBackdropFilter'
      ) continue
      const values = []
      collectStaticStringValues(prop.initializer, values)
      for (const item of values) {
        out.push({
          propName: key,
          cssProperty: key === 'transitionProperty' ? 'transition-property' : 'transition',
          node: item.node,
          value: item.text,
        })
      }
    }
  }
}

function reportTransitionProperties({
  filePath,
  line,
  classToken,
  label,
  props,
  hazards,
  seenAll,
  legacyTransitionClassBudget,
}) {
  if (props.includes('all')) {
    const key = `${line}:${classToken}`
    if (!seenAll.has(key)) {
      seenAll.add(key)
      hazards.push({
        ruleId: 'ts-transition-all-class',
        category: 'compositor-pipeline',
        severity: 'error',
        file: filePath,
        line,
        classToken,
        reason: `${label} "${classToken}" transitions all CSS properties including layout geometry; specify explicit GPU-composited properties instead.`,
      })
    }
  }
  const nonComposited = [...new Set(props.filter(p => NON_COMPOSITED_TRANSITION_PROPERTIES.has(p)))].sort()
  if (nonComposited.length === 0) return
  const allowKey = `${filePath}::${classToken}`
  const remaining = legacyTransitionClassBudget.get(allowKey) ?? 0
  if (remaining > 0) {
    legacyTransitionClassBudget.set(allowKey, remaining - 1)
    return
  }
  hazards.push({
    ruleId: 'ts-non-composited-transition-class',
    category: 'compositor-pipeline',
    severity: 'error',
    file: filePath,
    line,
    classToken,
    offendingProperties: nonComposited,
    allowKey,
    reason: `${label} "${classToken}" transitions non-composited CSS property (${nonComposited.join(', ')}), forcing main-thread layout/paint every frame; animate transform/opacity instead.`,
  })
}

function inspectTransitionTextLiteral(filePath, sf, node, text, hazards, seenAll, legacyTransitionClassBudget) {
  if (!text.toLowerCase().includes('transition')) return
  const line = lineOf(sf, node)

  for (const token of text.split(/\s+/)) {
    if (!token || !token.toLowerCase().includes('transition')) continue
    const parts = splitTailwindVariantPrefix(token)
    if (!parts || isReducedMotionPrefix(parts.prefix)) continue
    const utility = stripImportantModifier(parts.utility)
    const lowerUtility = utility.toLowerCase()

    if (lowerUtility.startsWith('transition-[') && utility.endsWith(']') && utility.length > 13) {
      const inner = utility.slice(12, -1)
      const props = inner
        .split(',')
        .map(part => part.replaceAll('_', ' ').trim().toLowerCase())
        .filter(Boolean)
      reportTransitionProperties({
        filePath,
        line,
        classToken: token,
        label: 'Tailwind',
        props,
        hazards,
        seenAll,
        legacyTransitionClassBudget,
      })
      continue
    }

    if (utility.startsWith('[') && utility.endsWith(']') && utility.length > 2) {
      const inner = utility.slice(1, -1)
      const colonIdx = inner.indexOf(':')
      if (colonIdx <= 0) continue
      const cssProp = inner.slice(0, colonIdx).toLowerCase()
      if (cssProp !== 'transition' && cssProp !== 'transition-property') continue
      const rawValue = inner.slice(colonIdx + 1).replaceAll('_', ' ')
      const props = extractTransitionProperties(cssProp, rawValue)
      reportTransitionProperties({
        filePath,
        line,
        classToken: token,
        label: 'Tailwind arbitrary property',
        props,
        hazards,
        seenAll,
        legacyTransitionClassBudget,
      })
    }
  }
}

function containsDirectCall(fnNode, targetFnNames) {
  const found = []
  function walk(n) {
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText()
      if (/^(?:window\.)?(?:requestAnimationFrame|setTimeout|queueMicrotask)$/.test(callee)) {
        return
      }
      const base = callee.replace(/^(?:window|globalThis)\./, '')
      if (targetFnNames.has(base)) {
        found.push({ name: base, node: n })
      }
    }
    ts.forEachChild(n, walk)
  }
  if (fnNode.body) walk(fnNode.body)
  return found
}

function unwrapCallbackExpr(expr) {
  if (!expr) return null
  if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return expr
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression.getText()
    if (/^(?:React\.)?useCallback$/.test(callee) && expr.arguments.length >= 1) {
      return unwrapCallbackExpr(expr.arguments[0])
    }
  }
  return null
}

function findNearestEnclosingScope(node) {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (
      ts.isFunctionDeclaration(cur) ||
      ts.isArrowFunction(cur) ||
      ts.isFunctionExpression(cur) ||
      ts.isMethodDeclaration(cur) ||
      ts.isSourceFile(cur)
    ) {
      return cur
    }
  }
  return null
}

function isAncestorOf(ancestor, node) {
  for (let cur = node; cur; cur = cur.parent) {
    if (cur === ancestor) return true
  }
  return false
}

function resolveLocalFn(localFns, name, usageNode) {
  const candidates = localFns.get(name)
  if (!candidates || candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0].fn
  for (let cur = usageNode; cur; cur = cur.parent) {
    const match = candidates.find(c => c.scope === cur)
    if (match) return match.fn
  }
  const containing = candidates.find(c => c.scope && isAncestorOf(c.scope, usageNode))
  return containing ? containing.fn : candidates[0].fn
}

function isResizingEarlyReturnIf(stmt) {
  if (!ts.isIfStatement(stmt)) return false
  const condText = stmt.expression.getText()
  if (!/resiz/i.test(condText)) return false
  const thenBlock = stmt.thenStatement
  if (ts.isReturnStatement(thenBlock)) return true
  if (ts.isBlock(thenBlock)) {
    return thenBlock.statements.some(s => ts.isReturnStatement(s))
  }
  return false
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildRootContainerRegex(extraRootContainerRefs = []) {
  const baseRefs = ['document\\.documentElement', 'document\\.body']
  const extras = extraRootContainerRefs
    .map(entry => {
      if (entry instanceof RegExp) return entry.source
      const text = String(entry).trim()
      return text ? escapeRegExp(text) : null
    })
    .filter(Boolean)
  return new RegExp(`^(?:${[...baseRefs, ...extras].join('|')})$`)
}

function collectOnResizeHazards(
  sf,
  filePath,
  fnNode,
  localFns,
  hazards,
  seen,
  { checkSyncReads = true, rootContainerRe } = {},
  visitedFns = new Set(),
  depth = 0,
) {
  if (!fnNode || !fnNode.body || depth > 2 || visitedFns.has(fnNode)) return
  visitedFns.add(fnNode)

  function walk(n) {
    if (ts.isBlock(n)) {
      for (const stmt of n.statements) {
        if (isResizingEarlyReturnIf(stmt)) {
          walk(stmt.thenStatement)
          return
        }
        walk(stmt)
      }
      return
    }
    if (ts.isCallExpression(n)) {
      const callee = n.expression.getText()
      if (/^(?:window\.)?(?:requestAnimationFrame|setTimeout|queueMicrotask)$/.test(callee)) {
        return
      }
      const base = callee.replace(/^(?:window|globalThis)\./, '')
      if (checkSyncReads && (base === 'getComputedStyle' || base.endsWith('.getBoundingClientRect'))) {
        const line = lineOf(sf, n)
        const key = `sync-read:${line}:${base}`
        if (!seen.has(key)) {
          seen.add(key)
          hazards.push({
            ruleId: 'ts-sync-layout-read-in-resize-callback',
            category: 'forced-reflow',
            severity: 'error',
            file: filePath,
            line,
            target: base,
            reason: `Synchronous ${base}() inside high-frequency drag/onResize callback forces synchronous layout on every drag pixel.`,
          })
        }
      }

      if (
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === 'setProperty' &&
        n.arguments.length >= 1 &&
        (ts.isStringLiteral(n.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(n.arguments[0])) &&
        n.arguments[0].text.startsWith('--')
      ) {
        const styleTarget = n.expression.expression.getText().replace(/\s+/g, '')
        const containerExpr = styleTarget.replace(/\??\.style$/, '')
        if (rootContainerRe.test(containerExpr)) {
          const propName = n.arguments[0].text
          const line = lineOf(sf, n)
          const key = `root-var:${line}:${propName}`
          if (!seen.has(key)) {
            seen.add(key)
            hazards.push({
              ruleId: 'ts-root-css-var-in-resize-callback',
              category: 'cssom-invalidation',
              severity: 'error',
              file: filePath,
              line,
              target: `${containerExpr}.style.setProperty("${propName}", ...)`,
              reason: `Writing inherited CSS custom property "${propName}" onto root/shell container "${containerExpr}" inside resize/drag callback triggers full-tree style recalculation on every frame.`,
            })
          }
        }
      }

      if (ts.isIdentifier(n.expression)) {
        const targetFn = resolveLocalFn(localFns, n.expression.text, n)
        if (targetFn) {
          collectOnResizeHazards(sf, filePath, targetFn, localFns, hazards, seen, { checkSyncReads, rootContainerRe }, visitedFns, depth + 1)
        }
      }
    }
    ts.forEachChild(n, walk)
  }

  walk(fnNode.body)
}

export function analyzeSourceContent(filePath, content, options = {}) {
  const scriptKind = filePath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : filePath.endsWith('.jsx')
      ? ts.ScriptKind.JSX
      : filePath.endsWith('.js') || filePath.endsWith('.mjs')
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, scriptKind)
  const rootContainerRe = buildRootContainerRegex(options.extraRootContainerRefs ?? [])
  const legacyTransitionClassBudget =
    options._legacyTransitionClassBudget instanceof Map
      ? options._legacyTransitionClassBudget
      : buildAllowlistBudget(options.legacyNonCompositedTransitionClasses)

  const hazards = []
  const seenClassHazards = new Set()
  const isListRowFile = matchesFilePatterns(filePath, options.listRowFilePatterns ?? [])
  const isScrollListCardFile = matchesFilePatterns(filePath, options.scrollListCardFilePatterns ?? [])
  const mutationObservers = []
  const resizeObservers = []
  const layoutReadSites = []

  const rootAliases = new Map()
  const mutationObserverVars = new Map()
  const localFns = new Map()
  const onResizeHandlers = []
  const seenResizeHazards = new Set()
  const HIGH_FREQ_DRAG_EVENTS = new Set(['pointermove', 'mousemove', 'touchmove'])

  function registerLocalFn(name, fnNode, declNode) {
    const scope = findNearestEnclosingScope(declNode)
    if (!localFns.has(name)) localFns.set(name, [])
    localFns.get(name).push({ fn: fnNode, scope })
  }

  function visit(node) {
    if (ts.isFunctionDeclaration(node) && node.name) {
      registerLocalFn(node.name.text, node, node)
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const fn = unwrapCallbackExpr(node.initializer)
      if (fn) registerLocalFn(node.name.text, fn, node)
      const initText = node.initializer.getText().replace(/\s+/g, '')
      if (
        initText === 'document' ||
        initText === 'document.body' ||
        initText === 'document.documentElement' ||
        initText === 'window.document.body' ||
        initText === 'window.document.documentElement'
      ) {
        rootAliases.set(node.name.text, initText)
      }
      if (
        ts.isNewExpression(node.initializer) &&
        node.initializer.expression.getText().replace(/^(?:window|globalThis)\./, '') === 'MutationObserver'
      ) {
        mutationObserverVars.set(node.name.text, {
          node: node.initializer,
          callback: node.initializer.arguments?.[0] ?? null,
          line: lineOf(sf, node.initializer),
        })
      }
    }

    if (
      ts.isNewExpression(node) &&
      node.expression.getText().replace(/^(?:window|globalThis)\./, '') === 'ResizeObserver'
    ) {
      resizeObservers.push({
        file: filePath,
        line: lineOf(sf, node),
        fn: enclosingFunctionName(node),
      })
    }

    if (ts.isCallExpression(node)) {
      const callee = node.expression.getText().replace(/^(?:window|globalThis)\./, '')
      if (callee === 'getComputedStyle' || callee.endsWith('.getBoundingClientRect')) {
        layoutReadSites.push({
          file: filePath,
          line: lineOf(sf, node),
          api: callee === 'getComputedStyle' ? 'getComputedStyle' : 'getBoundingClientRect',
          fn: enclosingFunctionName(node),
        })
      }
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'observe' &&
      node.arguments.length >= 2 &&
      ts.isObjectLiteralExpression(node.arguments[1])
    ) {
      const receiver = node.expression.expression
      let moInfo = null
      if (ts.isIdentifier(receiver) && mutationObserverVars.has(receiver.text)) {
        moInfo = mutationObserverVars.get(receiver.text)
      } else if (
        ts.isNewExpression(receiver) &&
        receiver.expression.getText().replace(/^(?:window|globalThis)\./, '') === 'MutationObserver'
      ) {
        moInfo = { node: receiver, callback: receiver.arguments?.[0] ?? null, line: lineOf(sf, receiver) }
      }

      if (moInfo) {
        const targetExpr = node.arguments[0]
        const optsObj = node.arguments[1]
        const rootTarget = isDocumentRootExpr(targetExpr, rootAliases)
        const subtree = readObjectLiteralBool(optsObj, 'subtree') === true
        const childList = readObjectLiteralBool(optsObj, 'childList') === true
        const attributes = readObjectLiteralBool(optsObj, 'attributes') === true
        const attributeFilter = readObjectLiteralStringArray(optsObj, 'attributeFilter')
        const line = lineOf(sf, node)

        mutationObservers.push({
          file: filePath,
          line,
          target: rootTarget ?? targetExpr.getText(),
          isDocumentRoot: Boolean(rootTarget),
          subtree,
          childList,
          attributes,
          attributeFilter,
          fn: enclosingFunctionName(node),
        })

        if (rootTarget) {
          if (subtree && childList) {
            hazards.push({
              ruleId: 'ts-global-subtree-mutation-observer',
              category: 'dom-observer',
              severity: 'error',
              file: filePath,
              line,
              target: rootTarget,
              options: optsObj.getText().replace(/\s+/g, ' '),
              reason: `MutationObserver on ${rootTarget} with { subtree: true, childList: true } fires on every DOM insertion/removal across the entire app.`,
            })
          } else if (subtree && attributes && (!attributeFilter || attributeFilter.includes('class') || attributeFilter.includes('style'))) {
            hazards.push({
              ruleId: 'ts-global-subtree-mutation-observer',
              category: 'dom-observer',
              severity: 'error',
              file: filePath,
              line,
              target: rootTarget,
              options: optsObj.getText().replace(/\s+/g, ' '),
              reason: `MutationObserver on ${rootTarget} watching subtree class/style/all attributes fires on every hover/focus/animation mutation across the entire app.`,
            })
          } else if (attributes && attributeFilter && attributeFilter.includes('style')) {
            hazards.push({
              ruleId: 'ts-root-style-mutation-observer',
              category: 'dom-observer',
              severity: 'error',
              file: filePath,
              line,
              target: rootTarget,
              options: optsObj.getText().replace(/\s+/g, ' '),
              reason: `MutationObserver watching "style" attribute on ${rootTarget} fires on every CSS custom property write (e.g. window resize / safe-area updates).`,
            })
          }

          if (moInfo.callback && (ts.isArrowFunction(moInfo.callback) || ts.isFunctionExpression(moInfo.callback))) {
            const syncReads = containsDirectCall(moInfo.callback, new Set(['getComputedStyle']))
            for (const read of syncReads) {
              hazards.push({
                ruleId: 'ts-sync-style-read-in-root-observer',
                category: 'forced-reflow',
                severity: 'error',
                file: filePath,
                line: lineOf(sf, read.node),
                target: rootTarget,
                reason: 'Synchronous getComputedStyle() directly inside root MutationObserver callback forces synchronous style recalculation on DOM mutations.',
              })
            }
          }
        }
      }
    }

    if (ts.isJsxAttribute(node) && node.name.getText() === 'onResize' && node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
      onResizeHandlers.push({ expr: node.initializer.expression, checkSyncReads: true })
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'addEventListener' &&
      node.arguments.length >= 2 &&
      (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))
    ) {
      const evt = node.arguments[0].text
      if (HIGH_FREQ_DRAG_EVENTS.has(evt)) {
        onResizeHandlers.push({ expr: node.arguments[1], checkSyncReads: true })
      } else if (evt === 'resize') {
        onResizeHandlers.push({ expr: node.arguments[1], checkSyncReads: false })
      }
    }

    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      inspectTransitionTextLiteral(
        filePath,
        sf,
        node,
        node.text,
        hazards,
        seenClassHazards,
        legacyTransitionClassBudget,
      )
    }

    if (ts.isJsxAttribute(node) && node.name.getText() === 'style' && node.initializer) {
      const styleEntries = []
      collectInlineStyleTransitions(node.initializer, styleEntries)
      for (const entry of styleEntries) {
        const line = lineOf(sf, entry.node)
        if (entry.propName === 'transition' || entry.propName === 'transitionProperty') {
          reportTransitionProperties({
            filePath,
            line,
            classToken: `style:${entry.propName}=${entry.value}`,
            label: 'Inline style',
            props: extractTransitionProperties(entry.cssProperty, entry.value),
            hazards,
            seenAll: seenClassHazards,
            legacyTransitionClassBudget,
          })
        } else {
          inspectInlineGpuStyleEntry({
            entry,
            filePath,
            line,
            hazards,
            seen: seenClassHazards,
            isListRowFile,
            isScrollListCardFile,
          })
        }
      }
    }

    if (ts.isJsxAttribute(node) && node.name.getText() === 'className' && node.initializer) {
      const classStrings = []
      collectClassStringsFromExpr(node.initializer, classStrings)
      inspectClassStrings(filePath, sf, classStrings, hazards, seenClassHazards, isListRowFile, isScrollListCardFile)
    } else if (ts.isCallExpression(node) && /^(?:cva|cn|clsx|twMerge)$/.test(node.expression.getText())) {
      const classStrings = []
      for (const arg of node.arguments) collectClassStringsFromExpr(arg, classStrings)
      inspectClassStrings(filePath, sf, classStrings, hazards, seenClassHazards, isListRowFile, isScrollListCardFile)
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      /(?:CLASS|STYLE|BASE|ICON|BUTTON|PILL)/i.test(node.name.text) &&
      node.initializer
    ) {
      const classStrings = []
      collectClassStringsFromExpr(node.initializer, classStrings)
      inspectClassStrings(filePath, sf, classStrings, hazards, seenClassHazards, isListRowFile, isScrollListCardFile)
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  for (const { expr, checkSyncReads } of onResizeHandlers) {
    const inlineFn = unwrapCallbackExpr(expr)
    if (inlineFn) {
      collectOnResizeHazards(sf, filePath, inlineFn, localFns, hazards, seenResizeHazards, { checkSyncReads, rootContainerRe })
    } else if (ts.isIdentifier(expr)) {
      const targetFn = resolveLocalFn(localFns, expr.text, expr)
      if (targetFn) {
        collectOnResizeHazards(sf, filePath, targetFn, localFns, hazards, seenResizeHazards, { checkSyncReads, rootContainerRe })
      }
    }
  }
  return {
    file: filePath,
    hazards,
    mutationObservers,
    resizeObservers,
    layoutReadSites,
  }
}

function inspectClassStrings(
  filePath,
  sf,
  classStrings,
  hazards,
  seen,
  isListRowFile = false,
  isScrollListCardFile = false,
) {
  for (const item of classStrings) {
    const line = lineOf(sf, item.node)
    for (const match of item.text.matchAll(TAILWIND_TRANSITION_ALL_RE)) {
      const token = match[0].trim()
      const key = `${line}:${token}`
      if (seen.has(key)) continue
      seen.add(key)
      hazards.push({
        ruleId: 'ts-transition-all-class',
        category: 'compositor-pipeline',
        severity: 'error',
        file: filePath,
        line,
        classToken: token,
        reason: `Tailwind "${token}" transitions all CSS properties including layout geometry (width/height/top/left/margin/padding) on unrelated reflows; specify explicit properties instead.`,
      })
    }
    inspectWillChangeClassItem({ filePath, item, line, hazards, seen, isListRowFile, isScrollListCardFile })
  }
}

export function analyzeSourceTree(root, override = null, options = {}) {
  const roots = options.roots ?? []
  const files = override
    ? Object.keys(override).filter(f => /\.[cm]?[jt]sx?$/.test(f)).sort()
    : discoverUiSourceFiles(root, roots).map(f => relative(root, f).replaceAll('\\', '/'))

  const hazards = []
  const mutationObservers = []
  const resizeObservers = []
  const layoutReadSites = []

  const legacyTransitionClassBudget = buildAllowlistBudget(options.legacyNonCompositedTransitionClasses)
  const perFileOptions = { ...options, _legacyTransitionClassBudget: legacyTransitionClassBudget }

  for (const relPath of files) {
    const content = override ? override[relPath] : readFileSync(resolve(root, relPath), 'utf8')
    const result = analyzeSourceContent(relPath, content, perFileOptions)
    hazards.push(...result.hazards)
    mutationObservers.push(...result.mutationObservers)
    resizeObservers.push(...result.resizeObservers)
    layoutReadSites.push(...result.layoutReadSites)
  }

  for (const [allowKey, remaining] of legacyTransitionClassBudget.entries()) {
    if (remaining <= 0) continue
    const file = allowKey.split('::')[0] || '<config>'
    hazards.push({
      ruleId: 'ts-stale-legacy-transition-allowlist',
      category: 'compositor-pipeline',
      severity: 'error',
      file,
      line: 1,
      target: allowKey,
      unusedCount: remaining,
      reason: `Legacy non-composited transition class allowlist entry "${allowKey}" has ${remaining} unused slot(s); remove it so the ratchet only shrinks.`,
    })
  }

  return {
    filesScanned: files.length,
    files,
    hazards,
    mutationObservers,
    resizeObservers,
    layoutReadSites,
  }
}
