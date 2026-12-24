import { cursorReplacements, findIndexLoops, findSubroutineRanges, indexCursorOpens, insideNestedSubroutine } from './correlated-exists.mjs'
import { SQLITE_STOREP2_FLAG, writtenRegisters } from './flattened-exists-taint.mjs'
import { defaultOrderedStreamColumn, propagateRegisterTaint } from './seek-risks.mjs'

function literalNullRegister(bytecode, before, register) {
  for (let index = before - 1; index >= 0; index--) {
    const row = bytecode[index]
    if (row.addr + 1 !== bytecode[index + 1].addr) return false
    if (row.opcode === 'Null') {
      if (register >= row.p2 && register <= Math.max(row.p2, row.p3)) return true
    } else if (row.opcode === 'Copy' || row.opcode === 'SCopy') {
      const count = row.opcode === 'Copy' ? row.p3 + 1 : 1
      if (register >= row.p2 && register < row.p2 + count) register += row.p1 - row.p2
    } else if (['Variable', 'Integer', 'Int64', 'Real', 'String8', 'String', 'Blob'].includes(row.opcode)) {
      if (row.p2 === register) return false
    } else if (!['Affinity', 'Noop'].includes(row.opcode)) {
      return false
    }
  }
  return false
}

export function literalNullSeeks(db, bytecode, index, constraints, lowCardinality) {
  if (constraints.some(term => term.operator !== '=')) return []
  const columns = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(index.name)
  if (constraints.some((term, offset) => columns[offset]?.name !== term.column)) return []
  const cursors = new Map()
  const seeks = []
  for (const [offset, row] of bytecode.entries()) {
    if (row.addr === 0) cursors.clear()
    if (indexCursorOpens.includes(row.opcode)) {
      if (row.p2 === index.rootpage && row.p3 === 0) cursors.set(row.p1, offset)
      else cursors.delete(row.p1)
    }
    if (cursorReplacements.includes(row.opcode)) cursors.delete(row.p1)
    if (!cursors.has(row.p1) || !['SeekGE', 'SeekLE'].includes(row.opcode) || Number(row.p4) !== constraints.length) continue
    const end = bytecode[offset + 1]
    const exactEquality = end?.addr === row.addr + 1 && end.opcode === (row.opcode === 'SeekGE' ? 'IdxGT' : 'IdxLT') &&
      end.p1 === row.p1 && end.p2 === row.p2 && end.p3 === row.p3 && end.p4 === row.p4 &&
      constraints.every(({ column }, slot) => lowCardinality(column) || literalNullRegister(bytecode, offset, row.p3 + slot))
    if (exactEquality) seeks.push({ offset, openOffset: cursors.get(row.p1) })
  }
  return seeks
}

export function offsetClauseRisks(bytecode, alreadyFlagged) {
  if (alreadyFlagged) return []
  const risks = []
  for (const row of bytecode) {
    if (row.opcode !== 'OffsetLimit') continue
    risks.push({
      table: '*',
      index: null,
      opcode: row.opcode,
      address: row.addr,
      detail: `OffsetLimit at bytecode address ${row.addr}`,
      reason: 'query uses SQL OFFSET which scans and discards skipped rows on every execution; use keyset cursor pagination or bounded cutoff pruning',
    })
  }
  return risks
}

function opaqueParamValue(value) {
  if (value === null || Buffer.isBuffer(value) || value instanceof Uint8Array) return value
  if (typeof value === 'number') return -987654321
  if (typeof value === 'bigint') return -987654321n
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if ((trimmed.startsWith('[') && trimmed.endsWith(']')) || (trimmed.startsWith('{') && trimmed.endsWith('}'))) {
      try {
        JSON.parse(trimmed)
        return value
      } catch {
        // fall through to opaque sentinel string
      }
    }
    return '__db_query_check_opaque__'
  }
  return value
}

function extractPlanIndexConstraints(plan, schema, tableName) {
  const results = []
  for (const row of plan) {
    const match = /\bSEARCH\s+(\S+)\s+(?:AS\s+\S+\s+)?(?:EXISTS\s+)?USING\s+(?:COVERING\s+)?INDEX\s+(\S+)\s+\(([^()]*)\)/.exec(row.detail)
    if (!match) continue
    const source = schema.find(item => item.type === 'index' && item.name === match[2])
    const resolvedTable = source?.tbl_name ?? match[1]
    if (tableName && resolvedTable !== tableName) continue
    const cols = new Set()
    for (const term of match[3].split(' AND ')) {
      const field = /^([a-zA-Z_][a-zA-Z_0-9]*)[=<>]/.exec(term.trim())
      if (field) cols.add(field[1])
    }
    results.push({ table: resolvedTable, index: match[2], cols })
  }
  return results
}

function scanSqlVerbatim(sql, i) {
  const ch = sql[i]
  if (ch === "'" || ch === '"' || ch === '`') {
    let j = i + 1
    while (j < sql.length) {
      if (sql[j] === ch) {
        if (sql[j + 1] === ch) {
          j += 2
          continue
        }
        return { chunk: sql.slice(i, j + 1), nextIndex: j + 1 }
      }
      j += 1
    }
    return { chunk: sql.slice(i), nextIndex: sql.length }
  }
  if (ch === '-' && sql[i + 1] === '-') {
    const nl = sql.indexOf('\n', i + 2)
    const end = nl === -1 ? sql.length : nl + 1
    return { chunk: sql.slice(i, end), nextIndex: end }
  }
  if (ch === '/' && sql[i + 1] === '*') {
    const close = sql.indexOf('*/', i + 2)
    const end = close === -1 ? sql.length : close + 2
    return { chunk: sql.slice(i, end), nextIndex: end }
  }
  return null
}

function expandShortInLists(sql, params, minSize = 4) {
  let out = ''
  const expandedParams = []
  let paramIdx = 0
  let i = 0
  let expandedAny = false
  while (i < sql.length) {
    const verbatim = scanSqlVerbatim(sql, i)
    if (verbatim) {
      out += verbatim.chunk
      i = verbatim.nextIndex
      continue
    }
    const ch = sql[i]
    if (ch === '?') {
      out += '?'
      if (paramIdx < params.length) expandedParams.push(params[paramIdx])
      paramIdx++
      i++
      continue
    }
    const rest = sql.slice(i)
    const inMatch = /^in\s*\(\s*(\?(?:\s*,\s*\?)*)\s*\)/i.exec(rest)
    const prevCh = i > 0 ? sql[i - 1] : ' '
    if (inMatch && !/[a-zA-Z0-9_$]/.test(prevCh)) {
      const count = (inMatch[1].match(/\?/g) || []).length
      const groupParams = params.slice(paramIdx, paramIdx + count)
      paramIdx += count
      if (count > 0 && count < minSize && groupParams.length === count) {
        expandedAny = true
        const padded = [...groupParams]
        const template = groupParams[groupParams.length - 1]
        while (padded.length < minSize) {
          padded.push(typeof template === 'string' ? `${template}__${padded.length}` : template)
        }
        out += `IN (${padded.map(() => '?').join(', ')})`
        expandedParams.push(...padded)
      } else {
        out += inMatch[0]
        expandedParams.push(...groupParams)
      }
      i += inMatch[0].length
      continue
    }
    out += ch
    i++
  }
  return { expandedAny, sql: out, params: expandedParams }
}

export function inListNullPlannerTrapRisks(db, sql, params, schema, tenantOwned, lowCardinality, existingRisks, boundedIndexWork) {
  if (!params.length || !/\bis\s+null\b/i.test(sql) || !/\bin\s*\(\s*\?/i.test(sql)) return []
  const expanded = expandShortInLists(sql, params, 4)
  if (!expanded.expandedAny) return []
  let expandedPlan
  let expandedBytecode
  try {
    expandedPlan = db.prepare(`EXPLAIN QUERY PLAN ${expanded.sql}`).all(...expanded.params)
    expandedBytecode = db.prepare(`EXPLAIN ${expanded.sql}`).all(...expanded.params)
  } catch {
    return []
  }
  const alreadyReportedIndexes = new Set(existingRisks.map(r => `${r.table}:${r.index}`))
  const risks = []
  const seen = new Set()
  for (const row of expandedPlan) {
    const match = /\bSEARCH .*? USING (?:COVERING )?INDEX (\S+) \(([^()]*)\)/.exec(row.detail)
    if (!match) continue
    const source = schema.find(item => item.type === 'index' && item.name === match[1])
    if (!source || !tenantOwned(source.tbl_name)) continue
    const key = `${source.tbl_name}:${source.name}`
    if (alreadyReportedIndexes.has(key) || seen.has(key)) continue
    const constraints = match[2].split(' AND ').map(term => {
      const field = /^([a-zA-Z_][a-zA-Z_0-9]*)([=<>])/.exec(term)
      return field ? { column: field[1], operator: field[2] } : undefined
    })
    if (!constraints.length || constraints.some(term => !term)) continue
    const seeks = literalNullSeeks(db, expandedBytecode, source, constraints, lowCardinality)
    for (const seek of seeks) {
      if (boundedIndexWork(expandedBytecode, source.rootpage, expanded.params, seek) !== undefined) continue
      seen.add(key)
      const { addr: address, opcode, p1: cursor } = expandedBytecode[seek.offset]
      risks.push({
        table: source.tbl_name,
        index: source.name,
        columns: constraints.map(term => term.column),
        cursor,
        opcode,
        address,
        detail: `multi-element IN (...) degrades to ${opcode} on index ${source.name} (${constraints.map(t => t.column).join(', ')})`,
        reason: `multi-element IN (...) with IS NULL degrades to literal-NULL index ${source.name} on ${source.tbl_name}; drive from json_each(...) CROSS JOIN instead`,
      })
      break
    }
  }
  return risks
}

function parseLiteralPartialPredicates(indexSql) {
  const whereMatch = /\bWHERE\s+([\s\S]+)$/i.exec(indexSql ?? '')
  if (!whereMatch) return []
  const clause = whereMatch[1].trim()
  if (/\bOR\b/i.test(clause)) return []
  const predicates = []
  for (const rawTerm of clause.split(/\bAND\b/i)) {
    let term = rawTerm.trim()
    while (term.startsWith('(') && term.endsWith(')')) term = term.slice(1, -1).trim()
    const match = /^(?:["`]?([a-zA-Z_][a-zA-Z_0-9]*)["`]?)\s*=\s*(-?\d+|'(?:''|[^'])*')$/i.exec(term)
    if (!match) continue
    const rawLiteral = match[2]
    const value = rawLiteral.startsWith("'") ? rawLiteral.slice(1, -1).replaceAll("''", "'") : Number(rawLiteral)
    predicates.push({ col: match[1], rawLiteral, value })
  }
  return predicates
}

function inlineBoundPartialColumnParams(sql, params, predicates) {
  const byCol = predicates.map(pred => ({
    ...pred,
    colRe: new RegExp(`(^|[\\s(,])(?:["\`]?[a-zA-Z_][a-zA-Z_0-9]*["\`]?\\.)?["\`]?${pred.col}["\`]?\\s*=\\s*$`, 'i'),
  }))
  let out = ''
  const nextParams = []
  let paramIdx = 0
  let replaced = 0
  const setScopeStack = [false]
  let lastWord = ''

  for (let i = 0; i < sql.length; ) {
    const verbatim = scanSqlVerbatim(sql, i)
    if (verbatim) {
      out += verbatim.chunk
      lastWord = ''
      i = verbatim.nextIndex
      continue
    }
    const ch = sql[i]
    if (/[a-zA-Z0-9_]/.test(ch)) {
      lastWord += ch
      out += ch
      i += 1
      continue
    }
    if (lastWord) {
      const upper = lastWord.toUpperCase()
      const top = setScopeStack.length - 1
      if (upper === 'SET') setScopeStack[top] = true
      else if (upper === 'WHERE' || upper === 'RETURNING' || upper === 'FROM') setScopeStack[top] = false
      lastWord = ''
    }
    if (ch === '(') setScopeStack.push(false)
    else if (ch === ')' && setScopeStack.length > 1) setScopeStack.pop()
    if (ch === '?') {
      const boundVal = params[paramIdx]
      const inUpdateSet = setScopeStack[setScopeStack.length - 1]
      const matched = !inUpdateSet
        ? byCol.find(p => (boundVal === p.value || (typeof p.value === 'number' && typeof boundVal === 'boolean' && Number(boundVal) === p.value)) && p.colRe.test(out))
        : null
      if (matched) {
        out += matched.rawLiteral
        replaced += 1
      } else {
        out += ch
        nextParams.push(boundVal)
      }
      paramIdx += 1
      i += 1
      continue
    }
    out += ch
    i += 1
  }
  return replaced > 0 ? { sql: out, params: nextParams } : null
}

function missedPartialIndexByBoundParamRisks(db, sql, params, plan, schema) {
  if (!params.length) return []
  const usedIndexes = new Set()
  const nonPartialSearchesByTable = new Map()
  for (const row of plan) {
    const match = /\b(?:SEARCH|SCAN)\s+(\S+)\s+(?:AS\s+\S+\s+)?(?:EXISTS\s+)?USING\s+(?:COVERING\s+)?INDEX\s+(\S+)\b/.exec(row.detail)
    if (!match) continue
    usedIndexes.add(match[2])
    const source = schema.find(item => item.type === 'index' && item.name === match[2])
    if (!source || /\bWHERE\b/i.test(source.sql ?? '')) continue
    const list = nonPartialSearchesByTable.get(source.tbl_name) ?? []
    list.push(source.name)
    nonPartialSearchesByTable.set(source.tbl_name, list)
  }
  if (!nonPartialSearchesByTable.size) return []

  const origTempBtrees = plan.filter(row => /\bUSE TEMP B-TREE\b/.test(row.detail)).length
  const risks = []
  const seen = new Set()
  for (const [table, fallbackIndexes] of nonPartialSearchesByTable) {
    const candidates = schema.filter(
      item => item.type === 'index' && item.tbl_name === table && !usedIndexes.has(item.name) && /\bWHERE\b/i.test(item.sql ?? ''),
    )
    for (const candidate of candidates) {
      const preds = parseLiteralPartialPredicates(candidate.sql)
      if (!preds.length) continue
      const rewritten = inlineBoundPartialColumnParams(sql, params, preds)
      if (!rewritten) continue
      let rewrittenPlan
      try {
        rewrittenPlan = db.prepare(`EXPLAIN QUERY PLAN ${rewritten.sql}`).all(...rewritten.params)
      } catch {
        continue
      }
      const usesCandidate = rewrittenPlan.some(
        row => new RegExp(`\\bSEARCH\\s+.*?\\bUSING\\s+(?:COVERING\\s+)?INDEX\\s+${candidate.name}\\b`).test(row.detail),
      )
      if (!usesCandidate) continue
      const rewrittenScansTable = rewrittenPlan.some(row => new RegExp(`\\bSCAN\\s+${table}\\b`).test(row.detail))
      const rewrittenTempBtrees = rewrittenPlan.filter(row => /\bUSE TEMP B-TREE\b/.test(row.detail)).length
      if (rewrittenScansTable || rewrittenTempBtrees > origTempBtrees) continue
      const key = `${table}:${candidate.name}`
      if (seen.has(key)) continue
      seen.add(key)
      const colsLabel = preds.map(p => `${p.col} = ?`).join(' AND ')
      risks.push({
        table,
        index: fallbackIndexes[0],
        detail: `partial index ${candidate.name} on ${table} missed via bound ${colsLabel} (fell back to ${fallbackIndexes[0]})`,
        reason: `bound parameter on ${colsLabel} prevents SQLite/D1 from matching partial index ${candidate.name}; inline the partial-index predicate as a SQL literal`,
      })
    }
  }
  return risks
}

export function partialIndexBindPeekRisks(db, sql, params, plan, schema) {
  if (!params.length) return []
  const missedRisks = missedPartialIndexByBoundParamRisks(db, sql, params, plan, schema)
  const usedPartialIndexes = new Map()
  for (const row of plan) {
    const match = /\bSEARCH\s+(\S+)\s+(?:AS\s+\S+\s+)?(?:EXISTS\s+)?USING\s+(?:COVERING\s+)?INDEX\s+(\S+)\s+\(([^()]*)\)/.exec(row.detail)
    if (!match) continue
    const source = schema.find(item => item.type === 'index' && item.name === match[2])
    if (!source?.sql || !/\bWHERE\b/i.test(source.sql)) continue
    const cols = new Set()
    for (const term of match[3].split(' AND ')) {
      const field = /^([a-zA-Z_][a-zA-Z_0-9]*)[=<>]/.exec(term.trim())
      if (field) cols.add(field[1])
    }
    usedPartialIndexes.set(source.name, { source, cols })
  }
  if (!usedPartialIndexes.size) return missedRisks
  const opaqueParams = params.map(opaqueParamValue)
  let opaquePlan
  try {
    opaquePlan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...opaqueParams)
  } catch {
    return missedRisks
  }
  const opaqueIndexes = new Set()
  for (const row of opaquePlan) {
    const match = /\b(?:SEARCH|SCAN) .*? USING (?:COVERING )?INDEX (\S+)\b/.exec(row.detail)
    if (match) opaqueIndexes.add(match[1])
  }
  const origTempBtrees = plan.filter(row => /\bUSE TEMP B-TREE\b/.test(row.detail)).length
  const opaqueTempBtrees = opaquePlan.filter(row => /\bUSE TEMP B-TREE\b/.test(row.detail)).length
  const risks = [...missedRisks]
  for (const [name, { source, cols }] of usedPartialIndexes) {
    if (opaqueIndexes.has(name)) continue
    const preds = parseLiteralPartialPredicates(source.sql)
    const requiredCols = new Set([...cols, ...preds.map(p => p.col)])
    const opaqueScansTable = opaquePlan.some(row => new RegExp(`\\bSCAN\\s+${source.tbl_name}\\b`).test(row.detail))
    const opaqueTableSearches = extractPlanIndexConstraints(opaquePlan, schema, source.tbl_name)
    const hasEquivalentFallback = !opaqueScansTable &&
      opaqueTempBtrees <= origTempBtrees &&
      opaqueTableSearches.some(entry => [...requiredCols].every(col => entry.cols.has(col)))
    if (hasEquivalentFallback) continue
    risks.push({
      table: source.tbl_name,
      index: source.name,
      detail: `partial index ${source.name} on ${source.tbl_name}`,
      reason: `partial index ${source.name} matched only via local STAT4 bind-peeking on bound parameters and degrades on Cloudflare D1; inline the partial-index predicate as SQL literals`,
    })
  }
  return risks
}

export function rangeScanCorrelatedExistsRisks(db, plan, schema, getForeignKeys) {
  const indexByName = new Map(schema.filter(item => item.type === 'index').map(item => [item.name, item]))
  const outerRangeScans = []
  const childExistsProbes = []
  const usedDrivingIndexes = new Set()

  for (const row of plan) {
    const detail = row.detail ?? ''
    const existsMatch = /\bSEARCH\s+\S+\s+(?:AS\s+\S+\s+)?EXISTS\s+USING\s+(?:COVERING\s+)?INDEX\s+(\S+)\s+\(([^()]*)\)/.exec(detail)
    if (existsMatch) {
      const source = indexByName.get(existsMatch[1])
      if (!source) continue
      const eqCols = new Set()
      for (const term of existsMatch[2].split(' AND ')) {
        const field = /^([a-zA-Z_][a-zA-Z_0-9]*)=/.exec(term.trim())
        if (field) eqCols.add(field[1])
      }
      if (eqCols.size >= 2) childExistsProbes.push({ table: source.tbl_name, index: source.name, eqCols, detail })
      continue
    }
    const searchMatch = /\bSEARCH\s+\S+\s+(?:AS\s+\S+\s+)?USING\s+(?:COVERING\s+)?INDEX\s+(\S+)\s+\(([^()]*)\)/.exec(detail)
    if (!searchMatch) continue
    const source = indexByName.get(searchMatch[1])
    if (!source) continue
    usedDrivingIndexes.add(source.name)
    const eqCols = new Set()
    let hasRange = false
    for (const term of searchMatch[2].split(' AND ')) {
      const trimmed = term.trim()
      const eqField = /^([a-zA-Z_][a-zA-Z_0-9]*)=/.exec(trimmed)
      if (eqField) eqCols.add(eqField[1])
      else if (/^[a-zA-Z_][a-zA-Z_0-9]*[<>]/.test(trimmed)) hasRange = true
    }
    if (eqCols.size > 0 && hasRange) {
      outerRangeScans.push({ table: source.tbl_name, index: source.name, eqCols, detail })
    }
  }

  if (!outerRangeScans.length || !childExistsProbes.length) return []
  const indexColsCache = new Map()
  const getIndexCols = name => {
    if (indexColsCache.has(name)) return indexColsCache.get(name)
    const cols = db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno').all(name).map(c => c.name)
    indexColsCache.set(name, cols)
    return cols
  }

  const risks = []
  const seen = new Set()
  for (const child of childExistsProbes) {
    const fks = getForeignKeys(child.table)
    const childIndexes = schema.filter(
      item => item.type === 'index' && item.tbl_name === child.table && !item.name.startsWith('sqlite_autoindex_'),
    )
    for (const outer of outerRangeScans) {
      if (outer.table === child.table) continue
      const fk = fks.find(entry => entry.table === outer.table && child.eqCols.has(entry.from))
      if (!fk) continue
      const filterCols = [...child.eqCols].filter(col => col !== fk.from)
      if (!filterCols.length) continue
      const drivingIndex = childIndexes.find(idx => {
        if (usedDrivingIndexes.has(idx.name)) return false
        const cols = getIndexCols(idx.name)
        return cols.length >= 3 && filterCols.includes(cols[0]) && outer.eqCols.has(cols[1])
      })
      if (!drivingIndex) continue
      const key = `${outer.table}:${outer.index}:${child.table}:${drivingIndex.name}`
      if (seen.has(key)) continue
      seen.add(key)
      risks.push({
        table: outer.table,
        index: outer.index,
        detail: `${outer.detail} + ${child.detail}`,
        reason: `range scan on ${outer.table} (${outer.index}) filtered by correlated EXISTS on ${child.table} (${child.index}) scans O(parent_range); drive from ${child.table} via composite index ${drivingIndex.name} instead`,
      })
    }
  }
  return risks
}

export function uncorrelatedVirtualTableJoinRisks(db, bytecode, roots, params, recordBound, boundedIndexWork) {
  const ranges = findSubroutineRanges(bytecode)
  const containingSubroutine = offset => ranges.findLast(r => offset > r.start && offset < r.end) ?? null
  const loops = findIndexLoops(db, bytecode, roots, new Map()).filter(loop => !loop.uniqueExact)
  if (!loops.length) return []

  const vfilters = []
  for (let i = 0; i < bytecode.length; i++) {
    const op = bytecode[i]
    if (op.opcode !== 'VFilter') continue
    const hasVNext = bytecode.slice(i + 1).some(next => next.addr > 0 && next.opcode === 'VNext' && next.p1 === op.p1 && next.p2 === op.addr + 1)
    if (hasVNext) vfilters.push({ offset: i, op, sub: containingSubroutine(i) })
  }
  if (!vfilters.length) return []

  const risks = []
  const reported = new Set()
  for (const vf of vfilters) {
    const enclosing = loops.filter(outer =>
      outer.offset < vf.offset && outer.stepOffset > vf.offset && containingSubroutine(outer.offset) === vf.sub
    )
    if (!enclosing.length) continue
    const outerCursors = new Set()
    for (const outer of enclosing) {
      outerCursors.add(outer.cursor)
      if (outer.companionTableCursor !== undefined) outerCursors.add(outer.companionTableCursor)
    }
    const outermostStart = Math.min(...enclosing.map(o => o.offset))
    const outerTainted = new Set()
    const constInts = new Map()
    for (let i = outermostStart + 1; i < vf.offset; i++) {
      if (insideNestedSubroutine(i, outermostStart, vf.offset, ranges)) continue
      const op = bytecode[i]
      if (op.opcode === 'Integer') {
        constInts.set(op.p2, op.p1)
        outerTainted.delete(op.p2)
        continue
      }
      if (op.opcode === 'DeferredSeek' && outerCursors.has(op.p1)) {
        outerCursors.add(op.p3)
        continue
      }
      if (['Column', 'VColumn'].includes(op.opcode)) {
        constInts.delete(op.p3)
        if (outerCursors.has(op.p1)) outerTainted.add(op.p3)
        else outerTainted.delete(op.p3)
        continue
      }
      if (['Rowid', 'IdxRowid'].includes(op.opcode)) {
        constInts.delete(op.p2)
        if (outerCursors.has(op.p1)) outerTainted.add(op.p2)
        else outerTainted.delete(op.p2)
        continue
      }
      if (propagateRegisterTaint(op, outerTainted)) {
        for (const reg of writtenRegisters(op)) constInts.delete(reg)
      } else {
        for (const reg of writtenRegisters(op)) {
          outerTainted.delete(reg)
          constInts.delete(reg)
        }
      }
    }
    const argc = constInts.get(vf.op.p3 + 1) ?? 1
    let bindsOuter = false
    for (let slot = 0; slot < Math.max(1, argc); slot++) {
      if (outerTainted.has(vf.op.p3 + 2 + slot)) bindsOuter = true
    }
    if (bindsOuter) continue
    const outer = enclosing[enclosing.length - 1]
    const seek = { offset: outer.offset, openOffset: outer.openOffset }
    const location = { cursor: outer.cursor, opcode: outer.opcode, address: outer.addr }
    if (recordBound(outer.source, boundedIndexWork(bytecode, outer.source.rootpage, params, seek), location)) continue
    const key = `${outer.offset}:${vf.offset}`
    if (reported.has(key)) continue
    reported.add(key)
    risks.push({
      table: outer.source.tbl_name,
      index: outer.source.name,
      ...location,
      detail: `VFilter at bytecode address ${vf.op.addr} nested inside ${outer.opcode} on index ${outer.source.name} (address ${outer.addr})`,
      reason: `virtual table scan nested inside non-unique index loop on ${outer.source.tbl_name} (${outer.source.name}) binds no outer column; drive from the virtual table with CROSS JOIN instead`,
    })
  }
  return risks
}

export function orCollapsedStreamSeekRisks(
  db,
  bytecode,
  roots,
  schema,
  params,
  recordBound,
  boundedIndexWork,
  orderedStreamColumn = defaultOrderedStreamColumn,
) {
  const ranges = findSubroutineRanges(bytecode)
  const loops = findIndexLoops(db, bytecode, roots, new Map()).filter(loop => !loop.uniqueExact && !loop.exactEquality && loop.boundCols >= 2)
  if (!loops.length) return []

  const indexColsCache = new Map()
  const getIndexCols = name => {
    if (!indexColsCache.has(name)) {
      indexColsCache.set(name, db.prepare('SELECT seqno, cid, name FROM pragma_index_xinfo(?) WHERE key = 1 ORDER BY seqno').all(name))
    }
    return indexColsCache.get(name)
  }
  const tableColsCache = new Map()
  const getTableCols = table => {
    if (!tableColsCache.has(table)) {
      tableColsCache.set(table, db.prepare(`PRAGMA table_info("${table.replaceAll('"', '""')}")`).all())
    }
    return tableColsCache.get(table)
  }

  const risks = []
  const reported = new Set()
  for (const loop of loops) {
    if (loop.companionTableCursor === undefined) continue
    const idxCols = getIndexCols(loop.source.name)
    const seekStreamCol = idxCols[loop.boundCols - 1]
    if (!seekStreamCol?.name || !orderedStreamColumn(seekStreamCol.name)) continue
    const prefixNames = idxCols.slice(0, loop.boundCols - 1).map(c => c.name)

    let usesRowSet = false
    for (let i = loop.offset + 1; i < loop.stepOffset; i++) {
      if (bytecode[i].opcode === 'RowSetAdd') {
        usesRowSet = true
        break
      }
    }
    if (usesRowSet) continue

    const tableCols = getTableCols(loop.source.tbl_name)
    const altStreamCols = new Map()
    for (const item of schema) {
      if (item.type !== 'index' || item.tbl_name !== loop.source.tbl_name || item.name === loop.source.name) continue
      const cols = getIndexCols(item.name)
      if (cols.length < prefixNames.length + 1) continue
      if (prefixNames.some((name, idx) => cols[idx]?.name !== name)) continue
      const alt = cols[prefixNames.length]
      if (!alt?.name || alt.name === seekStreamCol.name || !orderedStreamColumn(alt.name)) continue
      const tblCol = tableCols.find(c => c.name === alt.name)
      if (tblCol) altStreamCols.set(tblCol.cid, { name: alt.name, indexName: item.name })
    }
    if (!altStreamCols.size) continue

    const stepAddr = bytecode[loop.stepOffset].addr
    const regToAlt = new Map()
    const literalRegs = new Set()
    let hit = null
    for (let i = loop.offset + 2; i < loop.stepOffset; i++) {
      if (insideNestedSubroutine(i, loop.offset, loop.stepOffset, ranges)) continue
      const op = bytecode[i]
      if (op.opcode === 'Column') {
        literalRegs.delete(op.p3)
        if (op.p1 === loop.companionTableCursor && altStreamCols.has(op.p2)) regToAlt.set(op.p3, altStreamCols.get(op.p2))
        else regToAlt.delete(op.p3)
        continue
      }
      if (['Integer', 'Int64', 'Real', 'String8', 'String', 'Blob', 'Null'].includes(op.opcode)) {
        literalRegs.add(op.p2)
        regToAlt.delete(op.p2)
        continue
      }
      if (op.opcode === 'Copy' || op.opcode === 'SCopy') {
        const count = op.opcode === 'Copy' ? (op.p3 ?? 0) + 1 : 1
        for (let slot = 0; slot < count; slot++) {
          if (regToAlt.has(op.p1 + slot)) regToAlt.set(op.p2 + slot, regToAlt.get(op.p1 + slot))
          else regToAlt.delete(op.p2 + slot)
          if (literalRegs.has(op.p1 + slot)) literalRegs.add(op.p2 + slot)
          else literalRegs.delete(op.p2 + slot)
        }
        continue
      }
      if (['Lt', 'Le', 'Gt', 'Ge'].includes(op.opcode) && (op.p5 & SQLITE_STOREP2_FLAG) === 0 && op.p2 > op.addr && op.p2 < stepAddr) {
        if (regToAlt.has(op.p3) && !literalRegs.has(op.p1)) {
          hit = regToAlt.get(op.p3)
          break
        }
        if (regToAlt.has(op.p1) && !literalRegs.has(op.p3)) {
          hit = regToAlt.get(op.p1)
          break
        }
      }
      for (const reg of writtenRegisters(op)) {
        regToAlt.delete(reg)
        literalRegs.delete(reg)
      }
    }
    if (!hit) continue
    const seek = { offset: loop.offset, openOffset: loop.openOffset }
    const location = { cursor: loop.cursor, opcode: loop.opcode, address: loop.addr }
    if (recordBound(loop.source, boundedIndexWork(bytecode, loop.source.rootpage, params, seek), location)) continue
    const key = `${loop.offset}:${hit.name}`
    if (reported.has(key)) continue
    reported.add(key)
    risks.push({
      table: loop.source.tbl_name,
      index: loop.source.name,
      columns: [...prefixNames, seekStreamCol.name],
      unboundedColumn: hit.name,
      ...location,
      detail: `${loop.opcode} on index ${loop.source.name} at bytecode address ${loop.addr}, cursor ${loop.cursor}`,
      reason: `range seek on ${loop.source.name} (${[...prefixNames, seekStreamCol.name].join(', ')}) collapses an OR branch that range-filters indexed stream column ${hit.name} post-seek; prevent stream-column factoring so SQLite uses MULTI-INDEX OR or seeks ${hit.indexName}`,
    })
  }
  return risks
}
