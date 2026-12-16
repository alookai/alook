import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const DEFAULT_SQLITE_CLI_TIMEOUT_MS = 30_000

const SQL_ALIAS_STOP_WORDS = new Set([
  'as', 'where', 'on', 'inner', 'left', 'right', 'full', 'outer', 'cross', 'natural',
  'join', 'group', 'order', 'limit', 'offset', 'having', 'union', 'except', 'intersect',
  'set', 'using', 'and', 'or', 'values', 'select', 'from', 'when', 'then', 'else', 'end',
])

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function quoteSqlIdentifier(identifier) {
  return `"${identifier.replaceAll('"', '""')}"`
}

export function extractTableAliases(sql, tableName) {
  const aliases = new Set()
  const escaped = escapeRegExp(tableName)
  const pattern = new RegExp(
    `\\b(?:from|join)\\s+(?:(?:"main"|main)\\.)?(?:"${escaped}"|\`${escaped}\`|\\[${escaped}\\]|${escaped})(?:\\s+as)?\\s+(?:"([^"]+)"|\`([^\`]+)\`|\\[([^\\]]+)\\]|([a-zA-Z_][a-zA-Z0-9_]*))`,
    'gi',
  )
  for (const match of sql.matchAll(pattern)) {
    const candidate = match[1] ?? match[2] ?? match[3] ?? match[4]
    if (!candidate) continue
    if (SQL_ALIAS_STOP_WORDS.has(candidate.toLowerCase())) continue
    aliases.add(candidate)
  }
  return [...aliases]
}

function normalizePlanDetail(detail, tableName, aliases) {
  const names = [tableName, ...aliases].map(escapeRegExp)
  const nameAlternation = names.join('|')
  return detail.replace(
    new RegExp(`\\b(SEARCH|SCAN)\\s+(?:main\\.)?(?:${nameAlternation})\\b`, 'g'),
    `$1 ${tableName}`,
  )
}

export function explainQueryPlan(sqlite, query) {
  const rows = sqlite.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params)
  return rows.map(row => row.detail)
}

export function replacePositionalPlaceholders(sql) {
  let out = ''
  let count = 0
  let i = 0
  while (i < sql.length) {
    const ch = sql[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      out += ch
      i++
      while (i < sql.length) {
        const next = sql[i]
        out += next
        i++
        if (next === quote) {
          if (sql[i] === quote) {
            out += sql[i]
            i++
          } else {
            break
          }
        }
      }
      continue
    }
    if (ch === '[') {
      out += ch
      i++
      while (i < sql.length) {
        const next = sql[i]
        out += next
        i++
        if (next === ']') break
      }
      continue
    }
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') {
        out += sql[i]
        i++
      }
      continue
    }
    if (ch === '/' && sql[i + 1] === '*') {
      out += '/*'
      i += 2
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) {
        out += sql[i]
        i++
      }
      if (i < sql.length) {
        out += '*/'
        i += 2
      }
      continue
    }
    if (ch === '?') {
      const next = sql[i + 1]
      if (next !== undefined && next >= '0' && next <= '9') {
        let digits = ''
        let j = i + 1
        while (j < sql.length && sql[j] >= '0' && sql[j] <= '9') {
          digits += sql[j]
          j++
        }
        throw new Error(`Numbered SQLite placeholder ?${digits} is not supported by positional parameter binding`)
      }
      out += `:p${count}`
      count++
      i++
      continue
    }
    out += ch
    i++
  }
  return { sql: out, count }
}

function sqliteParamExpr(value) {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL'
  if (typeof value === 'boolean') return value ? '1' : '0'
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `X'${Buffer.from(value).toString('hex')}'`
  }
  const hex = Buffer.from(String(value), 'utf8').toString('hex')
  return `CAST(X'${hex}' AS TEXT)`
}

function measureVmStepsViaSqliteCli(sqliteBuffer, queries, timeoutMs = DEFAULT_SQLITE_CLI_TIMEOUT_MS) {
  if (queries.length === 0) return { vmSteps: [], fullscanSteps: [] }
  const dir = mkdtempSync(join(tmpdir(), 'db-query-check-vm-'))
  const dbPath = join(dir, 'snapshot.sqlite')
  try {
    writeFileSync(dbPath, sqliteBuffer)
    const lines = ['.bail on', '.mode json', '.parameter init']
    for (const query of queries) {
      const rewritten = replacePositionalPlaceholders(query.sql)
      if (rewritten.count !== query.params.length) {
        throw new Error(`Placeholder count mismatch (${rewritten.count} vs ${query.params.length}) for SQL: ${query.sql}`)
      }
      lines.push('.stats off')
      lines.push('DELETE FROM temp.sqlite_parameters;')
      for (let i = 0; i < query.params.length; i++) {
        lines.push(`INSERT INTO temp.sqlite_parameters(key, value) VALUES (':p${i}', ${sqliteParamExpr(query.params[i])});`)
      }
      lines.push('.stats on')
      const trimmedSql = rewritten.sql.trim()
      let sqlEnd = trimmedSql.length
      while (sqlEnd > 0 && trimmedSql[sqlEnd - 1] === ';') sqlEnd -= 1
      lines.push(`${trimmedSql.slice(0, sqlEnd)}\n;`)
    }
    let stdout
    try {
      stdout = execFileSync('sqlite3', [dbPath], {
        input: lines.join('\n') + '\n',
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: 50 * 1024 * 1024,
      })
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new Error('sqlite3 CLI is required to measure SQLite VM steps')
      }
      throw error
    }
    const vmSteps = [...stdout.matchAll(/^Virtual Machine Steps:\s+(\d+)$/gm)].map(match => Number(match[1]))
    const fullscanSteps = [...stdout.matchAll(/^Fullscan Steps:\s+(\d+)$/gm)].map(match => Number(match[1]))
    if (vmSteps.length !== queries.length || fullscanSteps.length !== queries.length) {
      throw new Error(
        `sqlite3 .stats count mismatch: expected ${queries.length}, got vmSteps=${vmSteps.length}, fullscanSteps=${fullscanSteps.length}`,
      )
    }
    return { vmSteps, fullscanSteps }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export function measureSqlCost(sqlite, queries, options = {}) {
  const {
    tables = [],
    planParityTables = tables.slice(0, 1),
    checkPlanParity = true,
    checkTableScans = true,
    sqliteCliTimeoutMs = DEFAULT_SQLITE_CLI_TIMEOUT_MS,
  } = options
  const snapshot = sqlite.serialize()
  const SqliteCtor = sqlite.constructor
  const planParitySet = new Set(planParityTables)
  const rowsReadByTable = {}
  const perQueryRowsReadByTable = {}
  const planParityErrors = []
  const tableScanErrors = []

  const origPlans = queries.map(query => explainQueryPlan(sqlite, query))
  if (checkTableScans && tables.length > 0) {
    for (let idx = 0; idx < queries.length; idx++) {
      const query = queries[idx]
      const aliasesByTable = tables.map(table => [table, extractTableAliases(query.sql, table)])
      for (const rawLine of origPlans[idx]) {
        for (const [table, aliases] of aliasesByTable) {
          const normalized = normalizePlanDetail(rawLine, table, aliases)
          if (new RegExp(`^SCAN\\s+${escapeRegExp(table)}\\b`).test(normalized)) {
            tableScanErrors.push(`Q${idx} performed full table/index SCAN on ${table}: ${rawLine}`)
          }
        }
      }
    }
  }

  for (let tableIndex = 0; tableIndex < tables.length; tableIndex++) {
    const table = tables[tableIndex]
    const udfName = `_dbqc_count_row_${tableIndex}`
    const quotedTable = quoteSqlIdentifier(table)
    const perQueryCounts = []
    const clone = new SqliteCtor(snapshot)
    try {
      let count = 0
      clone.function(udfName, { deterministic: false }, _rowid => {
        count++
        return 1
      })
      clone.exec(`CREATE TEMP VIEW ${quotedTable} AS SELECT * FROM main.${quotedTable} WHERE ${udfName}(rowid) = 1`)
      for (let idx = 0; idx < queries.length; idx++) {
        const query = queries[idx]
        if (checkPlanParity && planParitySet.has(table)) {
          const aliases = extractTableAliases(query.sql, table)
          const origPlan = origPlans[idx].map(line => normalizePlanDetail(line, table, aliases))
          const viewPlan = explainQueryPlan(clone, query).map(line => normalizePlanDetail(line, table, aliases))
          if (JSON.stringify(origPlan) !== JSON.stringify(viewPlan)) {
            planParityErrors.push(`Q${idx} plan drifted under ${table} row-read view: orig=${origPlan.join(' | ')} vs view=${viewPlan.join(' | ')}`)
          }
        }
        count = 0
        const stmt = clone.prepare(query.sql)
        if (stmt.reader) {
          stmt.all(...query.params)
        }
        perQueryCounts.push(count)
      }
    } finally {
      clone.close()
    }
    perQueryRowsReadByTable[table] = perQueryCounts
    rowsReadByTable[table] = perQueryCounts.reduce((sum, value) => sum + value, 0)
  }

  const cliStats = measureVmStepsViaSqliteCli(snapshot, queries, sqliteCliTimeoutMs)
  return {
    sqlCount: queries.length,
    rowsReadByTable,
    perQueryRowsReadByTable,
    vmSteps: cliStats.vmSteps.reduce((sum, count) => sum + count, 0),
    fullscanSteps: cliStats.fullscanSteps.reduce((sum, count) => sum + count, 0),
    perQueryVmSteps: cliStats.vmSteps,
    perQueryFullscanSteps: cliStats.fullscanSteps,
    planParityErrors,
    tableScanErrors,
  }
}
