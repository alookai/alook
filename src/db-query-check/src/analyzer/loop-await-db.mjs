import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { walkMatchingFiles } from '../config.mjs'
import { compareCodePoint, evaluateMonotonicSiteRatchet } from './correlated-exists-ratchet.mjs'

export const LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION = 1

const DB_METHODS = new Set(['select', 'insert', 'update', 'delete', 'batch'])
const D1_METHODS = new Set(['prepare', 'batch'])
const ITER_CALLBACK_METHODS = new Set(['map', 'flatMap', 'forEach'])
const DIRECT_DB_FNS = new Set(['withD1Retry', 'runBatch', 'runAtomicBatch'])
const ROUTE_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all'])
const BATCH_BUILD_METHODS = new Set(['select', 'insert', 'update', 'delete'])
const DB_IDENT_RE = /^(?:db|tx|d1|sqlite)$/i
const DB_SUFFIX_RE = /(?:Db|DB)$/
const TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?tsx?$|(?:^|\/)(?:test|tests|test-integration|__tests__)\/)/

function isChunkCall(expr) {
  if (!expr || !ts.isCallExpression(expr)) return false
  const callee = expr.expression
  return (ts.isIdentifier(callee) && callee.text === 'chunk')
    || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'chunk')
}

function isChunkForOf(node) {
  return ts.isForOfStatement(node) && isChunkCall(node.expression)
}

function isLoopNode(node) {
  if (isChunkForOf(node)) return false
  return ts.isForStatement(node)
    || ts.isForOfStatement(node)
    || ts.isForInStatement(node)
    || ts.isWhileStatement(node)
    || ts.isDoStatement(node)
}

function enclosingRouteScope(node) {
  const parent = node.parent
  if (!parent || !ts.isCallExpression(parent) || !ts.isPropertyAccessExpression(parent.expression)) return null
  const method = parent.expression.name.text
  if (!ROUTE_METHODS.has(method)) return null
  const first = parent.arguments[0]
  if (!first || (!ts.isStringLiteral(first) && !ts.isNoSubstitutionTemplateLiteral(first))) return null
  return `${method.toUpperCase()} ${first.text}`
}

function functionScopeName(node) {
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) && node.name) {
    return node.name.getText()
  }
  const parent = node.parent
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
  if (parent && ts.isPropertyAssignment(parent)) return parent.name.getText()
  return enclosingRouteScope(node)
}

function isFunctionBoundary(node) {
  return ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node)
    || ts.isConstructorDeclaration(node)
}

function propertyChain(expr) {
  const parts = []
  let cur = expr
  while (ts.isPropertyAccessExpression(cur)) {
    parts.unshift(cur.name.text)
    cur = cur.expression
  }
  if (ts.isIdentifier(cur)) parts.unshift(cur.text)
  else if (cur.kind === ts.SyntaxKind.ThisKeyword) parts.unshift('this')
  return parts
}

function isDirectDbCall(call) {
  const expr = call.expression
  if (ts.isIdentifier(expr) && DIRECT_DB_FNS.has(expr.text)) return { callee: expr.text, isBuilder: false }
  if (!ts.isPropertyAccessExpression(expr)) return null
  const method = expr.name.text
  const chain = propertyChain(expr)
  const queriesIdx = chain.indexOf('queries')
  if (queriesIdx >= 0 && queriesIdx < chain.length - 1) {
    return { callee: chain.slice(queriesIdx).join('.'), isBuilder: false }
  }
  const recv = chain.length >= 2 ? chain[chain.length - 2] : ''
  if (DB_METHODS.has(method) && (DB_IDENT_RE.test(recv) || DB_SUFFIX_RE.test(recv))) {
    return { callee: `${recv}.${method}`, isBuilder: BATCH_BUILD_METHODS.has(method) }
  }
  if (D1_METHODS.has(method) && (recv === 'DB' || recv === 'd1' || recv === 'rawD1' || DB_SUFFIX_RE.test(recv))) {
    return { callee: `${recv}.${method}`, isBuilder: method === 'prepare' }
  }
  return null
}

function findDirectDbCallInAwaitedExpr(node) {
  let found = null
  function visit(cur) {
    if (found || ts.isAwaitExpression(cur)) return
    if (ts.isCallExpression(cur)) {
      const hit = isDirectDbCall(cur)
      if (hit) {
        found = hit.callee
        return
      }
    }
    ts.forEachChild(cur, visit)
  }
  visit(node)
  return found
}

function iterCallbackContext(node) {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return null
  const parent = node.parent
  if (!parent || !ts.isCallExpression(parent) || parent.arguments[0] !== node) return null
  if (!ts.isPropertyAccessExpression(parent.expression) || !ITER_CALLBACK_METHODS.has(parent.expression.name.text)) {
    return null
  }
  if (isChunkCall(parent.expression.expression)) return null
  const outer = parent.parent
  const passedToBatch = outer && ts.isCallExpression(outer) && (
    (ts.isIdentifier(outer.expression) && (outer.expression.text === 'runBatch' || outer.expression.text === 'runAtomicBatch'))
    || (ts.isPropertyAccessExpression(outer.expression) && outer.expression.name.text === 'batch')
  )
  const isAsync = Boolean(node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword))
  const inPromiseCombinator = outer && ts.isCallExpression(outer) && ts.isPropertyAccessExpression(outer.expression)
    && ts.isIdentifier(outer.expression.expression) && outer.expression.expression.text === 'Promise'
  return {
    isAsync,
    passedToBatch: Boolean(passedToBatch),
    executesBuilders: isAsync || Boolean(inPromiseCombinator) || parent.expression.name.text === 'forEach',
  }
}

export function scanLoopAwaitDbSource(sourceText, relPath) {
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true)
  const findings = []
  const record = (node, fnName, callee) => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    findings.push({ file: relPath, line: line + 1, site: `${relPath}#${fnName ?? '<top-level>'}`, callee })
  }

  function visit(node, mode, fnName) {
    if (isFunctionBoundary(node)) {
      const iterCtx = iterCallbackContext(node)
      const nextFn = functionScopeName(node) ?? fnName
      const nextMode = iterCtx && !iterCtx.passedToBatch ? { kind: 'iter', ...iterCtx } : { kind: 'none' }
      ts.forEachChild(node, child => visit(child, nextMode, nextFn))
      return
    }
    if (mode.kind !== 'none' && ts.isAwaitExpression(node)) {
      const callee = findDirectDbCallInAwaitedExpr(node.expression)
      if (callee) {
        record(node, fnName, callee)
        return
      }
    }
    if (mode.kind === 'iter' && ts.isCallExpression(node)) {
      const hit = isDirectDbCall(node)
      if (hit && (!hit.isBuilder || mode.executesBuilders)) {
        record(node, fnName, hit.callee)
        return
      }
    }
    const nextMode = isLoopNode(node) ? { kind: 'loop' } : mode
    ts.forEachChild(node, child => visit(child, nextMode, fnName))
  }
  visit(sf, { kind: 'none' }, null)
  return findings
}

export function collectLoopAwaitDbFiles(root, roots = []) {
  const files = []
  for (const dir of roots) {
    files.push(...walkMatchingFiles(root, dir, relPath => /\.tsx?$/.test(relPath) && !relPath.endsWith('.d.ts') && !TEST_FILE_RE.test(relPath)))
  }
  return [...new Set(files)].sort(compareCodePoint)
}

export function scanLoopAwaitDbFiles(root, roots = []) {
  const files = collectLoopAwaitDbFiles(root, roots)
  const findings = []
  for (const relPath of files) {
    findings.push(...scanLoopAwaitDbSource(readFileSync(resolve(root, relPath), 'utf8'), relPath))
  }
  return { files, findings }
}

export function loadLoopAwaitDbRatchet(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

export function evaluateLoopAwaitDbRatchet(findings, ratchet, options = {}) {
  const { enforceTightening = true, ratchetLabel = 'loop-await-db-ratchet.json' } = options
  const actualBySite = new Map()
  for (const hit of findings) actualBySite.set(hit.site, (actualBySite.get(hit.site) ?? 0) + 1)
  return evaluateMonotonicSiteRatchet({
    actualBySite,
    ratchet,
    schemaVersion: LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION,
    mapKey: 'maxHitsBySite',
    label: 'loop-await-db',
    ratchetLabel,
    enforceTightening,
    messages: {
      missingFromInventory: () => '',
      unratcheted: (site, actual, lbl) => `Unratcheted loop-await-db N+1 risk at "${site}" (${actual} DB call(s) inside loop/iterator). Batch/collapse instead of adding to ${lbl}.`,
      grew: (site, actual, allowed, lbl) => `Ratcheted loop-await-db site "${site}" grew: actual=${actual}, allowed=${allowed}. Batch/collapse instead of raising ${lbl}.`,
      stale: (site, lbl) => `Stale loop-await-db ratchet entry "${site}": no DB calls remain in loop/iterator; remove it from ${lbl}.`,
      overCapped: (site, actual, allowed, lbl) => `Over-capped loop-await-db ratchet entry "${site}": actual=${actual}, allowed=${allowed}; tighten ${lbl} to ${actual}.`,
    },
  })
}
