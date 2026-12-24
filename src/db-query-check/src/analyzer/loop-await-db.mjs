import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { walkMatchingFiles } from '../config.mjs'

export const LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION = 1

const DB_METHODS = new Set(['select', 'insert', 'update', 'delete', 'batch'])
const D1_METHODS = new Set(['prepare', 'batch'])
const ITER_CALLBACK_METHODS = new Set(['map', 'flatMap', 'forEach'])
const DB_IDENT_RE = /^(?:db|tx|d1|sqlite)$/i
const DB_SUFFIX_RE = /(?:Db|DB)$/
const TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?tsx?$|(?:^|\/)(?:test|tests|test-integration|__tests__)\/)/

function compareCodePoint(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function isLoopNode(node) {
  return ts.isForStatement(node)
    || ts.isForOfStatement(node)
    || ts.isForInStatement(node)
    || ts.isWhileStatement(node)
    || ts.isDoStatement(node)
}

function functionScopeName(node) {
  if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isMethodDeclaration(node)) && node.name) {
    return node.name.getText()
  }
  const parent = node.parent
  if (parent && ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) return parent.name.text
  if (parent && ts.isPropertyAssignment(parent)) return parent.name.getText()
  return null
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
  if (ts.isIdentifier(expr) && expr.text === 'withD1Retry') return 'withD1Retry'
  if (!ts.isPropertyAccessExpression(expr)) return null
  const method = expr.name.text
  const chain = propertyChain(expr)
  const queriesIdx = chain.indexOf('queries')
  if (queriesIdx >= 0 && queriesIdx < chain.length - 1) return chain.slice(queriesIdx).join('.')
  const recv = chain.length >= 2 ? chain[chain.length - 2] : ''
  if (DB_METHODS.has(method) && (DB_IDENT_RE.test(recv) || DB_SUFFIX_RE.test(recv))) {
    return `${recv}.${method}`
  }
  if (D1_METHODS.has(method) && (recv === 'DB' || recv === 'd1' || recv === 'rawD1' || DB_SUFFIX_RE.test(recv))) {
    return `${recv}.${method}`
  }
  return null
}

function findDirectDbCallInAwaitedExpr(node) {
  let found = null
  function visit(cur) {
    if (found) return
    if (ts.isAwaitExpression(cur)) return
    if (ts.isCallExpression(cur)) {
      const hit = isDirectDbCall(cur)
      if (hit) {
        found = hit
        return
      }
    }
    ts.forEachChild(cur, visit)
  }
  visit(node)
  return found
}

function isAsyncIterCallback(node) {
  if (!ts.isArrowFunction(node) && !ts.isFunctionExpression(node)) return false
  if (!node.modifiers?.some(m => m.kind === ts.SyntaxKind.AsyncKeyword)) return false
  const parent = node.parent
  if (!parent || !ts.isCallExpression(parent) || parent.arguments[0] !== node) return false
  return ts.isPropertyAccessExpression(parent.expression) && ITER_CALLBACK_METHODS.has(parent.expression.name.text)
}

export function scanLoopAwaitDbSource(sourceText, relPath) {
  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true)
  const findings = []
  function visit(node, inLoop, fnName) {
    if (isFunctionBoundary(node)) {
      const nextFn = functionScopeName(node) ?? fnName
      ts.forEachChild(node, child => visit(child, isAsyncIterCallback(node), nextFn))
      return
    }
    const nextInLoop = inLoop || isLoopNode(node)
    if (inLoop && ts.isAwaitExpression(node)) {
      const callee = findDirectDbCallInAwaitedExpr(node.expression)
      if (callee) {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        const scope = fnName ?? '<top-level>'
        findings.push({ file: relPath, line: line + 1, site: `${relPath}#${scope}`, callee })
      }
    }
    ts.forEachChild(node, child => visit(child, nextInLoop, fnName))
  }
  visit(sf, false, null)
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
  const violations = []
  const validMap = !ratchet
    || (typeof ratchet.maxHitsBySite === 'object' && ratchet.maxHitsBySite !== null && !Array.isArray(ratchet.maxHitsBySite))
  const allowedBySite = validMap ? (ratchet?.maxHitsBySite ?? {}) : {}

  if (ratchet) {
    if (ratchet.schemaVersion !== LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION) {
      violations.push(`Invalid loop-await-db ratchet schemaVersion: expected ${LOOP_AWAIT_DB_RATCHET_SCHEMA_VERSION}, received ${String(ratchet.schemaVersion)}.`)
    }
    if (!validMap) {
      violations.push(`Invalid loop-await-db ratchet maxHitsBySite in ${ratchetLabel}.`)
    } else {
      const keys = Object.keys(allowedBySite)
      const sorted = [...keys].sort(compareCodePoint)
      if (JSON.stringify(keys) !== JSON.stringify(sorted)) {
        violations.push(`${ratchetLabel} maxHitsBySite keys must remain sorted lexicographically.`)
      }
      for (const key of sorted) {
        const cap = allowedBySite[key]
        if (!Number.isInteger(cap) || cap < 1) {
          violations.push(`Invalid loop-await-db ratchet cap for "${key}": expected integer >= 1, received ${String(cap)}.`)
        }
      }
    }
  }

  const actualBySite = new Map()
  for (const hit of findings) {
    actualBySite.set(hit.site, (actualBySite.get(hit.site) ?? 0) + 1)
  }
  const ratchetedSites = {}
  for (const [site, actual] of [...actualBySite.entries()].sort(([a], [b]) => compareCodePoint(a, b))) {
    const allowed = allowedBySite[site]
    if (allowed === undefined) {
      violations.push(`Unratcheted loop-await-db N+1 risk at "${site}" (${actual} awaited DB call(s) inside loop). Batch/collapse instead of adding to ${ratchetLabel}.`)
    } else if (actual > allowed) {
      violations.push(`Ratcheted loop-await-db site "${site}" grew: actual=${actual}, allowed=${allowed}. Batch/collapse instead of raising ${ratchetLabel}.`)
    } else {
      ratchetedSites[site] = actual
    }
  }
  if (ratchet && enforceTightening) {
    for (const [site, allowed] of Object.entries(allowedBySite).sort(([a], [b]) => compareCodePoint(a, b))) {
      if (!Number.isInteger(allowed) || allowed < 1) continue
      const actual = actualBySite.get(site) ?? 0
      if (actual === 0) {
        violations.push(`Stale loop-await-db ratchet entry "${site}": no awaited DB calls remain in loop; remove it from ${ratchetLabel}.`)
      } else if (actual < allowed) {
        violations.push(`Over-capped loop-await-db ratchet entry "${site}": actual=${actual}, allowed=${allowed}; tighten ${ratchetLabel} to ${actual}.`)
      }
    }
  }
  return {
    actualBySite: Object.fromEntries([...actualBySite.entries()].sort(([a], [b]) => compareCodePoint(a, b))),
    ratchetedSites,
    violations,
  }
}
