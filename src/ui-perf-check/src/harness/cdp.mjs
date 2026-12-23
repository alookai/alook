import {
  analyzeScenarioTrace,
  isTimingOnlyFailure,
  selectMedianTimingAnalysis,
  selectMedianTimingIndex,
} from '../analyzers/trace.mjs'

export const DEFAULT_LIVE_ROOT_HAS_PATTERN =
  /(?:^|[\s>+~,(])(?:html|body|:root|\*)(?:\[[^\]]*\]|\.[a-zA-Z0-9_-]+|:[a-zA-Z-]+(?:\([^)]*\))?)*:has\(/i

export function assertLocalUrl(urlString) {
  let parsed
  try {
    parsed = new URL(urlString)
  } catch {
    throw new Error(`Invalid --web-url: ${urlString}`)
  }
  const host = parsed.hostname.toLowerCase()
  if (host !== 'localhost' && host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    throw new Error(`Refusing non-local --web-url "${urlString}". Only localhost/127.0.0.1 allowed.`)
  }
  return parsed.origin
}

export async function settleFrames(page, frames = 3) {
  await page.evaluate(
    count => new Promise(resolve => {
      let left = count
      const tick = () => {
        if (--left <= 0) resolve()
        else requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    }),
    frames,
  )
}

export async function installPerfObservers(page) {
  await page.addInitScript(`
    globalThis.__name = globalThis.__name || ((fn) => fn);
    window.__uiPerfCheck = { loafs: [], shifts: [] };
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__uiPerfCheck.loafs.push({
            startTime: e.startTime,
            duration: e.duration,
            blockingDuration: e.blockingDuration ?? 0,
            scripts: Array.isArray(e.scripts) ? e.scripts.map(s => ({
              invoker: s.invoker || '',
              invokerType: s.invokerType || '',
              sourceURL: s.sourceURL || '',
              sourceFunctionName: s.sourceFunctionName || '',
              duration: s.duration ?? 0,
              forcedStyleAndLayoutDuration: s.forcedStyleAndLayoutDuration ?? 0,
            })) : [],
          });
        }
      }).observe({ type: 'long-animation-frame', buffered: false });
    } catch {}
    try {
      const roundRect = (r) => r ? {
        x: Math.round(r.x ?? 0),
        y: Math.round(r.y ?? 0),
        width: Math.round(r.width ?? 0),
        height: Math.round(r.height ?? 0),
      } : null;
      const describeNode = (el) => {
        if (!el || !el.tagName) return { label: '', identified: false };
        const id = el.id ? '#' + el.id : '';
        const testId = el.getAttribute && el.getAttribute('data-testid');
        const slot = !testId && el.getAttribute && el.getAttribute('data-slot');
        const attr = testId ? '[data-testid=' + testId + ']' : (slot ? '[data-slot=' + slot + ']' : '');
        return { label: el.tagName.toLowerCase() + id + attr, identified: Boolean(id || attr) };
      };
      const classSummaryOf = (el) => {
        const raw = typeof el?.className === 'string'
          ? el.className
          : (typeof el?.className?.baseVal === 'string' ? el.className.baseVal : '');
        return raw.trim().split(/\\s+/).filter(Boolean).slice(0, 3).join('.');
      };
      const findAncestorIdent = (el) => {
        let cur = el?.parentElement || null;
        for (let depth = 0; cur && depth < 12; depth += 1) {
          const info = describeNode(cur);
          if (info.identified) return info.label;
          cur = cur.parentElement || null;
        }
        return '';
      };
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const sources = Array.isArray(e.sources) ? e.sources.map(src => {
            const n = src.node;
            const previousRect = roundRect(src.previousRect);
            const currentRect = roundRect(src.currentRect);
            if (!n || !n.tagName) {
              return { node: '<detached>', ancestor: '', classSummary: '', previousRect, currentRect };
            }
            const info = describeNode(n);
            return {
              node: info.label,
              ancestor: info.identified ? '' : findAncestorIdent(n),
              classSummary: info.identified ? '' : classSummaryOf(n),
              previousRect,
              currentRect,
            };
          }) : [];
          window.__uiPerfCheck.shifts.push({
            value: e.value ?? 0,
            hadRecentInput: Boolean(e.hadRecentInput),
            sources,
          });
        }
      }).observe({ type: 'layout-shift', buffered: false });
    } catch {}
  `)
}

export async function resetPerfBuffers(page) {
  await page.evaluate(() => {
    if (window.__uiPerfCheck) {
      window.__uiPerfCheck.loafs = []
      window.__uiPerfCheck.shifts = []
    }
  })
}

export async function drainPerfBuffers(page) {
  return page.evaluate(() => {
    const store = window.__uiPerfCheck ?? { loafs: [], shifts: [] }
    const out = { loafs: [...store.loafs], shifts: [...store.shifts] }
    store.loafs = []
    store.shifts = []
    return out
  })
}

export async function runSingleCdpTrace(cdp, page, scenario, fn, options = {}) {
  const { traceOptions = null, settleFrameCount = 3 } = options
  await settleFrames(page, settleFrameCount)
  await resetPerfBuffers(page)

  const beforeDomNodes = await page.evaluate(() => document.getElementsByTagName('*').length)
  let peakDomNodes = beforeDomNodes
  const sampleDomNodes = async () => {
    const count = await page.evaluate(() => document.getElementsByTagName('*').length)
    if (count > peakDomNodes) peakDomNodes = count
    return count
  }
  const events = []
  const onData = ({ value }) => { if (Array.isArray(value)) events.push(...value) }
  cdp.on('Tracing.dataCollected', onData)
  await cdp.send('Tracing.start', {
    traceConfig: {
      includedCategories: [
        'devtools.timeline',
        'disabled-by-default-devtools.timeline',
        'disabled-by-default-devtools.timeline.stack',
        'blink.user_timing',
      ],
    },
  })

  let result
  try {
    result = await fn({ sampleDomNodes })
    await settleFrames(page, settleFrameCount)
  } finally {
    const done = new Promise(resolveDone => cdp.once('Tracing.tracingComplete', resolveDone))
    await cdp.send('Tracing.end')
    await done
    cdp.off('Tracing.dataCollected', onData)
  }

  const afterDomNodes = await sampleDomNodes()
  const totalDomNodes = Math.max(beforeDomNodes, peakDomNodes, afterDomNodes)
  const { loafs, shifts } = await drainPerfBuffers(page)
  const analysis = analyzeScenarioTrace({
    scenario,
    traceEvents: events,
    totalDomNodes,
    loafEntries: loafs,
    layoutShifts: shifts,
    options: traceOptions,
  })
  return { result, analysis }
}

export async function withCdpTrace(cdp, page, scenario, fn, options = {}) {
  const {
    confirmTimingBreach = true,
    beforeRetry = null,
    traceOptions = null,
    settleFrameCount = 3,
  } = options
  const singleOpts = { traceOptions, settleFrameCount }
  const first = await runSingleCdpTrace(cdp, page, scenario, fn, singleOpts)
  if (!confirmTimingBreach || !isTimingOnlyFailure(first.analysis)) {
    return first
  }

  const attempts = [first]
  for (let retry = 0; retry < 2; retry++) {
    if (typeof beforeRetry === 'function' && (await beforeRetry()) === false) break
    attempts.push(await runSingleCdpTrace(cdp, page, scenario, fn, singleOpts))
  }
  if (attempts.length === 1) return first
  const samples = attempts.map(a => a.analysis)
  const selectedIndex = selectMedianTimingIndex(samples)
  return {
    result: attempts[selectedIndex].result,
    analysis: selectMedianTimingAnalysis(samples),
  }
}

export async function sampleCdpMetrics(cdp) {
  try { await cdp.send('HeapProfiler.collectGarbage') } catch {}
  const { metrics } = await cdp.send('Performance.getMetrics')
  const map = new Map(metrics.map(m => [m.name, m.value]))
  return {
    nodes: Math.round(map.get('Nodes') ?? 0),
    listeners: Math.round(map.get('JSEventListeners') ?? 0),
  }
}

export async function collectBootJsChunks(
  page,
  { chunkPrefix = '/_next/static/chunks/', chunkExtension = '.js' } = {},
) {
  return page.evaluate(({ prefix, ext }) => {
    const entries = performance.getEntriesByType('resource')
    const seen = new Map()
    for (const entry of entries) {
      if (!entry || typeof entry.name !== 'string') continue
      let pathname = ''
      try {
        pathname = new URL(entry.name, location.href).pathname
      } catch {
        continue
      }
      if (!pathname.startsWith(prefix) || !pathname.endsWith(ext)) continue
      const name = pathname.slice(pathname.lastIndexOf('/') + 1)
      if (!seen.has(name)) {
        seen.set(name, {
          name,
          decodedBytes: Number(entry.decodedBodySize ?? 0),
          transferBytes: Number(entry.transferSize ?? 0),
        })
      }
    }
    return [...seen.values()]
  }, { prefix: chunkPrefix, ext: chunkExtension })
}

function serializePattern(pattern) {
  if (!pattern) return null
  if (pattern instanceof RegExp) return { source: pattern.source, flags: pattern.flags }
  if (typeof pattern === 'string') return { source: pattern, flags: 'i' }
  return null
}

export async function collectLiveCssomSnapshot(
  page,
  { rootHasPattern = DEFAULT_LIVE_ROOT_HAS_PATTERN, unrelatedContainerPattern = null } = {},
) {
  const serializedRootHas = serializePattern(rootHasPattern ?? DEFAULT_LIVE_ROOT_HAS_PATTERN)
  const serializedUnrelated = serializePattern(unrelatedContainerPattern)
  return page.evaluate(({ rootHasSpec, unrelatedSpec }) => {
    const rootHasRe = rootHasSpec ? new RegExp(rootHasSpec.source, rootHasSpec.flags) : null
    const unrelatedRe = unrelatedSpec ? new RegExp(unrelatedSpec.source, unrelatedSpec.flags) : null
    const rootHasRules = []
    const containerRules = []
    const walk = list => {
      for (const r of Array.from(list || [])) {
        if (r.selectorText && /:has\(/i.test(r.selectorText)) {
          if (rootHasRe && rootHasRe.test(r.selectorText)) {
            rootHasRules.push(r.selectorText)
          }
        }
        const ctor = r.constructor && r.constructor.name
        if (ctor === 'CSSContainerRule' || (r.cssText && r.cssText.trim().startsWith('@container'))) {
          const cond = r.conditionText || r.cssText.slice(0, r.cssText.indexOf('{')).replace(/^@container\s*/i, '').trim()
          const nameMatch = cond.match(/^([a-zA-Z_-][a-zA-Z0-9_-]*)\s*\(/)
          containerRules.push({ name: nameMatch ? nameMatch[1] : null, condition: cond })
        }
        if (r.cssRules) walk(r.cssRules)
      }
    }
    for (const sheet of Array.from(document.styleSheets)) {
      try { walk(sheet.cssRules) } catch {}
    }
    const activeContainers = new Set()
    for (const el of Array.from(document.querySelectorAll('*'))) {
      const cn = getComputedStyle(el).containerName
      if (cn && cn !== 'none') {
        for (const part of cn.split(/\s+/)) activeContainers.add(part)
      }
    }
    const leakedContainerRules = unrelatedRe
      ? containerRules.filter(r => r.name && !activeContainers.has(r.name) && unrelatedRe.test(r.name))
      : []
    return {
      rootHasRules: [...new Set(rootHasRules)],
      leakedContainerRules,
      totalContainerRules: containerRules.length,
    }
  }, { rootHasSpec: serializedRootHas, unrelatedSpec: serializedUnrelated })
}
