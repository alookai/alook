import { readFileSync } from 'node:fs'

export const CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION = 1

function compareCodePoint(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

export function loadCorrelatedExistsRatchet(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

export function evaluateCorrelatedExistsRatchet(queries, ratchet, options = {}) {
  const {
    inventorySiteKeys = null,
    enforceTightening = false,
  } = options
  const violations = []
  const hasValidRatchetMap = !ratchet
    || (typeof ratchet.maxSubqueriesBySite === 'object'
      && ratchet.maxSubqueriesBySite !== null
      && !Array.isArray(ratchet.maxSubqueriesBySite))
  const allowedBySite = hasValidRatchetMap ? (ratchet?.maxSubqueriesBySite ?? {}) : {}

  if (ratchet) {
    if (ratchet.schemaVersion !== CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION) {
      violations.push(
        `Invalid correlated-exists ratchet schemaVersion: expected ${CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION}, received ${String(ratchet.schemaVersion)}.`,
      )
    }
    if (!hasValidRatchetMap) {
      violations.push(
        `Invalid correlated-exists ratchet maxSubqueriesBySite: expected a non-null plain object, received ${Array.isArray(ratchet.maxSubqueriesBySite) ? 'array' : String(ratchet.maxSubqueriesBySite)}.`,
      )
    } else {
      const keys = Object.keys(allowedBySite)
      const sortedKeys = [...keys].sort(compareCodePoint)
      if (JSON.stringify(keys) !== JSON.stringify(sortedKeys)) {
        violations.push('correlated-exists-ratchet.json maxSubqueriesBySite keys must remain sorted lexicographically.')
      }
      for (const key of sortedKeys) {
        const cap = allowedBySite[key]
        if (!Number.isInteger(cap) || cap < 1) {
          violations.push(`Invalid correlated-exists ratchet cap for "${key}": expected integer >= 1, received ${String(cap)}.`)
        }
        if (inventorySiteKeys && !inventorySiteKeys.has(key)) {
          violations.push(`Stale correlated-exists ratchet entry "${key}": site no longer exists in DB query inventory; remove it from correlated-exists-ratchet.json.`)
        }
      }
    }
  }

  const maxCountBySite = new Map()
  const queriesBySite = new Map()
  const unattributedQueries = []

  for (const query of queries) {
    const count = query.correlatedExistsRisks?.length ?? 0
    if (count === 0) continue
    const siteKey = query.sites?.[0]
    if (!siteKey) {
      unattributedQueries.push(query)
      continue
    }
    const prev = maxCountBySite.get(siteKey) ?? 0
    if (count > prev) maxCountBySite.set(siteKey, count)
    if (!queriesBySite.has(siteKey)) queriesBySite.set(siteKey, [])
    queriesBySite.get(siteKey).push(query)
  }

  const unratchetedQueries = [...unattributedQueries]
  const ratchetedSites = {}

  for (const [siteKey, actual] of [...maxCountBySite.entries()].sort(([a], [b]) => compareCodePoint(a, b))) {
    const allowed = allowedBySite[siteKey]
    if (allowed === undefined) {
      violations.push(
        `Unratcheted correlated EXISTS in unbounded scan at "${siteKey}" (${actual} correlated EXISTS ${actual === 1 ? 'subquery' : 'subqueries'} per outer row). Eliminate the correlated EXISTS instead of adding to correlated-exists-ratchet.json.`,
      )
      unratchetedQueries.push(...(queriesBySite.get(siteKey) ?? []))
      continue
    }
    if (actual > allowed) {
      violations.push(
        `Ratcheted site "${siteKey}" grew beyond its correlated EXISTS cap: actual=${actual}, allowed=${allowed}. Reduce correlated EXISTS usage instead of raising the cap.`,
      )
      unratchetedQueries.push(...(queriesBySite.get(siteKey) ?? []))
      continue
    }
    ratchetedSites[siteKey] = actual
  }

  for (const query of unattributedQueries) {
    const source = typeof query.source === 'string' ? query.source : `${query.source?.file ?? 'unknown'}:${query.source?.line ?? 0}`
    violations.push(
      `Unattributed correlated EXISTS in unbounded scan at "${source}" (${query.correlatedExistsRisks.length} correlated EXISTS ${query.correlatedExistsRisks.length === 1 ? 'subquery' : 'subqueries'}).`,
    )
  }

  if (ratchet && enforceTightening) {
    for (const [siteKey, allowed] of Object.entries(allowedBySite).sort(([a], [b]) => compareCodePoint(a, b))) {
      if (!Number.isInteger(allowed) || allowed < 1) continue
      if (inventorySiteKeys && !inventorySiteKeys.has(siteKey)) continue
      const actual = maxCountBySite.get(siteKey) ?? 0
      if (actual === 0) {
        violations.push(
          `Stale correlated-exists ratchet entry "${siteKey}": 0 correlated EXISTS in scan detected; remove it from correlated-exists-ratchet.json.`,
        )
      } else if (actual < allowed) {
        violations.push(
          `Ratchet cap for "${siteKey}" can be tightened: actual=${actual}, allowed=${allowed}; lower its cap in correlated-exists-ratchet.json.`,
        )
      }
    }
  }

  return {
    actualBySite: Object.fromEntries([...maxCountBySite.entries()].sort(([a], [b]) => compareCodePoint(a, b))),
    ratchetedSites,
    unratchetedQueries,
    violations,
  }
}
