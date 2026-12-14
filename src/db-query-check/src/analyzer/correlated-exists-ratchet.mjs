import { readFileSync } from 'node:fs'

export const CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION = 1

function compareCodePoint(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

export function loadCorrelatedExistsRatchet(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

function isZeroToleranceRisk(risk) {
  return risk?.zeroTolerance === true || risk?.kind === 'uncorrelated-exists-semijoin-in-scan'
}

export function evaluateCorrelatedExistsRatchet(queries, ratchet, options = {}) {
  const {
    inventorySiteKeys = null,
    enforceTightening = false,
    ratchetLabel = 'correlated-exists-ratchet.json',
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
        violations.push(`${ratchetLabel} maxSubqueriesBySite keys must remain sorted lexicographically.`)
      }
      for (const key of sortedKeys) {
        const cap = allowedBySite[key]
        if (!Number.isInteger(cap) || cap < 1) {
          violations.push(`Invalid correlated-exists ratchet cap for "${key}": expected integer >= 1, received ${String(cap)}.`)
        }
        if (inventorySiteKeys && !inventorySiteKeys.has(key)) {
          violations.push(`Stale correlated-exists ratchet entry "${key}": site no longer exists in DB query inventory; remove it from ${ratchetLabel}.`)
        }
      }
    }
  }

  const maxCountBySite = new Map()
  const queriesBySite = new Map()
  const unattributedQueries = []
  const zeroToleranceQueries = []

  for (const query of queries) {
    const risks = query.correlatedExistsRisks ?? []
    if (risks.length === 0) continue
    const zeroToleranceCount = risks.filter(isZeroToleranceRisk).length
    const ratchetableCount = risks.length - zeroToleranceCount
    const siteKey = query.sites?.[0]
    if (zeroToleranceCount > 0) {
      const source = siteKey ?? (typeof query.source === 'string' ? query.source : `${query.source?.file ?? 'unknown'}:${query.source?.line ?? 0}`)
      violations.push(
        `Zero-tolerance uncorrelated semi-join EXISTS in outer scan at "${source}" (${zeroToleranceCount} uncorrelated semi-join EXISTS ${zeroToleranceCount === 1 ? 'subquery' : 'subqueries'}). Drive from the guard table first instead of ratcheting in ${ratchetLabel}.`,
      )
      zeroToleranceQueries.push(query)
    }
    if (ratchetableCount === 0) continue
    if (!siteKey) {
      unattributedQueries.push(query)
      continue
    }
    const prev = maxCountBySite.get(siteKey) ?? 0
    if (ratchetableCount > prev) maxCountBySite.set(siteKey, ratchetableCount)
    if (!queriesBySite.has(siteKey)) queriesBySite.set(siteKey, [])
    queriesBySite.get(siteKey).push(query)
  }

  const unratchetedQueries = [...zeroToleranceQueries, ...unattributedQueries]
  const ratchetedSites = {}

  for (const [siteKey, actual] of [...maxCountBySite.entries()].sort(([a], [b]) => compareCodePoint(a, b))) {
    const allowed = allowedBySite[siteKey]
    if (allowed === undefined) {
      violations.push(
        `Unratcheted correlated EXISTS in unbounded scan at "${siteKey}" (${actual} correlated EXISTS ${actual === 1 ? 'subquery' : 'subqueries'} per outer row). Eliminate the correlated EXISTS instead of adding to ${ratchetLabel}.`,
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
    const ratchetableCount = (query.correlatedExistsRisks ?? []).filter(risk => !isZeroToleranceRisk(risk)).length
    const source = typeof query.source === 'string' ? query.source : `${query.source?.file ?? 'unknown'}:${query.source?.line ?? 0}`
    violations.push(
      `Unattributed correlated EXISTS in unbounded scan at "${source}" (${ratchetableCount} correlated EXISTS ${ratchetableCount === 1 ? 'subquery' : 'subqueries'}).`,
    )
  }

  if (ratchet && enforceTightening) {
    for (const [siteKey, allowed] of Object.entries(allowedBySite).sort(([a], [b]) => compareCodePoint(a, b))) {
      if (!Number.isInteger(allowed) || allowed < 1) continue
      if (inventorySiteKeys && !inventorySiteKeys.has(siteKey)) continue
      const actual = maxCountBySite.get(siteKey) ?? 0
      if (actual === 0) {
        violations.push(
          `Stale correlated-exists ratchet entry "${siteKey}": 0 correlated EXISTS in scan detected; remove it from ${ratchetLabel}.`,
        )
      } else if (actual < allowed) {
        violations.push(
          `Ratchet cap for "${siteKey}" can be tightened: actual=${actual}, allowed=${allowed}; lower its cap in ${ratchetLabel}.`,
        )
      }
    }
  }

  return {
    actualBySite: Object.fromEntries([...maxCountBySite.entries()].sort(([a], [b]) => compareCodePoint(a, b))),
    ratchetedSites,
    unratchetedQueries: [...new Set(unratchetedQueries)],
    violations,
  }
}
