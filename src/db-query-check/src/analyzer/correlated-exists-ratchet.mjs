import { readFileSync } from 'node:fs'

export const CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION = 1

export function compareCodePoint(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

export function loadCorrelatedExistsRatchet(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'))
}

export function evaluateMonotonicSiteRatchet({
  actualBySite,
  ratchet,
  schemaVersion,
  mapKey,
  label,
  ratchetLabel,
  enforceTightening = false,
  validSiteKeys = null,
  onUnratcheted,
  messages,
}) {
  const violations = []
  const hasValidMap = !ratchet
    || (typeof ratchet[mapKey] === 'object' && ratchet[mapKey] !== null && !Array.isArray(ratchet[mapKey]))
  const allowedBySite = hasValidMap ? (ratchet?.[mapKey] ?? {}) : {}

  if (ratchet) {
    if (ratchet.schemaVersion !== schemaVersion) {
      violations.push(
        `Invalid ${label} ratchet schemaVersion: expected ${schemaVersion}, received ${String(ratchet.schemaVersion)}.`,
      )
    }
    if (!hasValidMap) {
      violations.push(
        `Invalid ${label} ratchet ${mapKey}: expected a non-null plain object, received ${Array.isArray(ratchet[mapKey]) ? 'array' : String(ratchet[mapKey])}.`,
      )
    } else {
      const keys = Object.keys(allowedBySite)
      const sortedKeys = [...keys].sort(compareCodePoint)
      if (JSON.stringify(keys) !== JSON.stringify(sortedKeys)) {
        violations.push(`${ratchetLabel} ${mapKey} keys must remain sorted lexicographically.`)
      }
      for (const key of sortedKeys) {
        const cap = allowedBySite[key]
        if (!Number.isInteger(cap) || cap < 1) {
          violations.push(`Invalid ${label} ratchet cap for "${key}": expected integer >= 1, received ${String(cap)}.`)
        }
        if (validSiteKeys && !validSiteKeys.has(key)) {
          violations.push(messages.missingFromInventory(key, ratchetLabel))
        }
      }
    }
  }

  const ratchetedSites = {}
  for (const [siteKey, actual] of [...actualBySite.entries()].sort(([a], [b]) => compareCodePoint(a, b))) {
    const allowed = allowedBySite[siteKey]
    if (allowed === undefined) {
      violations.push(messages.unratcheted(siteKey, actual, ratchetLabel))
      onUnratcheted?.(siteKey)
    } else if (actual > allowed) {
      violations.push(messages.grew(siteKey, actual, allowed, ratchetLabel))
      onUnratcheted?.(siteKey)
    } else {
      ratchetedSites[siteKey] = actual
    }
  }

  if (ratchet && enforceTightening) {
    for (const [siteKey, allowed] of Object.entries(allowedBySite).sort(([a], [b]) => compareCodePoint(a, b))) {
      if (!Number.isInteger(allowed) || allowed < 1) continue
      if (validSiteKeys && !validSiteKeys.has(siteKey)) continue
      const actual = actualBySite.get(siteKey) ?? 0
      if (actual === 0) violations.push(messages.stale(siteKey, ratchetLabel))
      else if (actual < allowed) violations.push(messages.overCapped(siteKey, actual, allowed, ratchetLabel))
    }
  }

  return {
    actualBySite: Object.fromEntries([...actualBySite.entries()].sort(([a], [b]) => compareCodePoint(a, b))),
    ratchetedSites,
    violations,
  }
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
  const extraViolations = []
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
      extraViolations.push(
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
  const base = evaluateMonotonicSiteRatchet({
    actualBySite: maxCountBySite,
    ratchet,
    schemaVersion: CORRELATED_EXISTS_RATCHET_SCHEMA_VERSION,
    mapKey: 'maxSubqueriesBySite',
    label: 'correlated-exists',
    ratchetLabel,
    enforceTightening,
    validSiteKeys: inventorySiteKeys,
    onUnratcheted: siteKey => unratchetedQueries.push(...(queriesBySite.get(siteKey) ?? [])),
    messages: {
      missingFromInventory: (key, lbl) => `Stale correlated-exists ratchet entry "${key}": site no longer exists in DB query inventory; remove it from ${lbl}.`,
      unratcheted: (key, actual, lbl) => `Unratcheted correlated EXISTS in unbounded scan at "${key}" (${actual} correlated EXISTS ${actual === 1 ? 'subquery' : 'subqueries'} per outer row). Eliminate the correlated EXISTS instead of adding to ${lbl}.`,
      grew: (key, actual, allowed) => `Ratcheted site "${key}" grew beyond its correlated EXISTS cap: actual=${actual}, allowed=${allowed}. Reduce correlated EXISTS usage instead of raising the cap.`,
      stale: (key, lbl) => `Stale correlated-exists ratchet entry "${key}": 0 correlated EXISTS in scan detected; remove it from ${lbl}.`,
      overCapped: (key, actual, allowed, lbl) => `Ratchet cap for "${key}" can be tightened: actual=${actual}, allowed=${allowed}; lower its cap in ${lbl}.`,
    },
  })

  for (const query of unattributedQueries) {
    const ratchetableCount = (query.correlatedExistsRisks ?? []).filter(risk => !isZeroToleranceRisk(risk)).length
    const source = typeof query.source === 'string' ? query.source : `${query.source?.file ?? 'unknown'}:${query.source?.line ?? 0}`
    extraViolations.push(
      `Unattributed correlated EXISTS in unbounded scan at "${source}" (${ratchetableCount} correlated EXISTS ${ratchetableCount === 1 ? 'subquery' : 'subqueries'}).`,
    )
  }

  return {
    actualBySite: base.actualBySite,
    ratchetedSites: base.ratchetedSites,
    unratchetedQueries: [...new Set(unratchetedQueries)],
    violations: [...base.violations, ...extraViolations],
  }
}
