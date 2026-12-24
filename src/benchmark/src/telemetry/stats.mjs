export function distribution(values) {
  const sorted = (Array.isArray(values) ? values : []).filter(Number.isFinite).sort((a, b) => a - b)
  const percentile = (p) => (sorted.length ? sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] : null)
  return {
    n: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    p99: percentile(0.99),
    min: sorted[0] ?? null,
    max: sorted.at(-1) ?? null,
  }
}

export function round2(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.round(value * 100) / 100
}

export function round3(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.round(value * 1000) / 1000
}

export function fmtNum(value, decimals = 1) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(decimals) : 'n/a'
}

export function fmtPair(dist, decimals = 1) {
  if (!dist || dist.n === 0 || !Number.isFinite(dist.p50) || !Number.isFinite(dist.p95)) return 'n/a'
  return `${dist.p50.toFixed(decimals)} / ${dist.p95.toFixed(decimals)}`
}

export function fmtSigned(value, decimals = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a'
  return `${value > 0 ? '+' : ''}${value.toFixed(decimals)}`
}

export function finiteNumbers(values) {
  if (!Array.isArray(values)) return []
  return values.filter(value => typeof value === 'number' && Number.isFinite(value))
}

export function summarizeMetric(values) {
  const clean = finiteNumbers(values)
  const dist = distribution(clean)
  const mean = clean.length > 0
    ? clean.reduce((sum, v) => sum + v, 0) / clean.length
    : null
  return {
    n: dist.n,
    min: dist.min,
    p50: dist.p50,
    p95: dist.p95,
    max: dist.max,
    mean,
  }
}

export async function syncPageClock(page, attempts = 7) {
  let best
  for (let i = 0; i < attempts; i++) {
    const before = performance.now()
    const browser = await page.evaluate(() => performance.timeOrigin + performance.now())
    const after = performance.now()
    const sample = {
      offsetMs: (before + after) / 2 - browser,
      uncertaintyMs: (after - before) / 2,
      roundTripMs: after - before,
    }
    if (!best || sample.roundTripMs < best.roundTripMs) best = sample
  }
  return best
}
