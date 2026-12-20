const DEFAULT_LIMITATIONS = [
  'Static CSS and TypeScript AST scans cover 100% of configured production UI files, but cannot see dynamic runtime styles injected by third-party bundles.',
  'Runtime Chrome CDP Trace proves Chromium Blink engine invariants (forced synchronous layout, style/layout blast radius, O(1) vs O(N) list scaling, K-cycle leak monotonicity, CLS/resize geometry, and LoAF script attribution). WebKit/Safari engine differences are not covered.',
  'Uncovered interactive surfaces are listed explicitly and are not certified hazard-free.',
]

export function buildReport({
  head,
  css,
  source,
  surfaceInventory = null,
  runtime = null,
  declaredSurfaces = [],
  limitations = null,
  extraRuntimeHazards = null,
  maxWarnings = null,
}) {
  const surfaceHazards = surfaceInventory?.hazards ?? []
  const staticSurfaceHazards = surfaceHazards.filter(h => !String(h.ruleId).startsWith('runtime-'))
  const runtimeSurfaceHazards = surfaceHazards.filter(h => String(h.ruleId).startsWith('runtime-'))
  const staticHazards = [...(css?.hazards ?? []), ...(source?.hazards ?? []), ...staticSurfaceHazards]
  const runtimeHazards = [...runtimeSurfaceHazards]
  if (runtime) {
    if (runtime.cssomAnalysis?.hazards) runtimeHazards.push(...runtime.cssomAnalysis.hazards)
    if (runtime.bootBundle?.hazards) runtimeHazards.push(...runtime.bootBundle.hazards)
    if (runtime.bootApis?.hazards) runtimeHazards.push(...runtime.bootApis.hazards)
    for (const p of runtime.scalingProbes ?? []) runtimeHazards.push(...p.hazards)
    for (const p of runtime.leakProbes ?? []) runtimeHazards.push(...p.hazards)
    if (runtime.resizeGeometry?.hazards) runtimeHazards.push(...runtime.resizeGeometry.hazards)
    if (runtime.sidebarDragGeometry?.hazards) runtimeHazards.push(...runtime.sidebarDragGeometry.hazards)
    for (const t of runtime.scenarioTraces ?? []) runtimeHazards.push(...t.hazards)
    if (typeof extraRuntimeHazards === 'function') {
      const extra = extraRuntimeHazards(runtime)
      if (Array.isArray(extra)) runtimeHazards.push(...extra)
    }
  }

  const allHazards = [...staticHazards, ...runtimeHazards]
  const errorHazards = allHazards.filter(h => h.severity !== 'warning')
  const warningHazards = allHazards.filter(h => h.severity === 'warning')
  const runtimeErrors = runtime?.runtimeErrors ?? []

  const surfaceCoverage = runtime?.surfaceCoverage ?? {
    declared: declaredSurfaces.length,
    covered: [],
    uncovered: [...declaredSurfaces],
    coveragePercent: 0,
  }

  const warningGateExceeded = maxWarnings !== null && warningHazards.length > maxWarnings
  let outcome
  if (errorHazards.length > 0 || runtimeErrors.length > 0 || warningGateExceeded) {
    outcome = 'failed'
  } else if (!runtime || surfaceCoverage.uncovered.length > 0) {
    outcome = 'observed-surfaces-passed-with-coverage-gaps'
  } else {
    outcome = 'passed'
  }

  const hazardsByRule = {}
  for (const h of allHazards) {
    hazardsByRule[h.ruleId] = (hazardsByRule[h.ruleId] || 0) + 1
  }

  return {
    schemaVersion: 1,
    head,
    outcome,
    summary: {
      cssFilesScanned: css?.filesScanned ?? 0,
      cssRulesScanned: css?.totalRules ?? 0,
      tsFilesScanned: source?.filesScanned ?? 0,
      staticHazards: staticHazards.length,
      runtimeHazards: runtimeHazards.length,
      errorHazards: errorHazards.length,
      warningHazards: warningHazards.length,
      runtimeErrors: runtimeErrors.length,
      surfaceCoveragePercent: surfaceCoverage.coveragePercent,
      coveredSurfaces: surfaceCoverage.covered.length,
      uncoveredSurfaces: surfaceCoverage.uncovered.length,
      astDiscoveredSurfaces: surfaceInventory?.summary?.totalDiscovered ?? 0,
      astUncoveredSurfaces: surfaceInventory?.summary?.uncoveredCount ?? 0,
      astLegacyBacklog: surfaceInventory?.summary?.legacyBacklog ?? 0,
      hazardsByRule,
    },
    limitations: Array.isArray(limitations) && limitations.length > 0 ? [...limitations] : [...DEFAULT_LIMITATIONS],
    staticInventory: {
      cssFilesScanned: css?.filesScanned ?? 0,
      cssRulesScanned: css?.totalRules ?? 0,
      cssHasSelectorsTotal: css?.hasSelectors?.length ?? 0,
      cssContainerQueriesTotal: css?.containerQueries?.length ?? 0,
      cssContainerDeclarationsTotal: css?.containerDeclarations?.length ?? 0,
      tsFilesScanned: source?.filesScanned ?? 0,
      mutationObservers: source?.mutationObservers ?? [],
      resizeObserversCount: source?.resizeObservers?.length ?? 0,
      layoutReadSitesCount: source?.layoutReadSites?.length ?? 0,
      surfaceInventory: surfaceInventory?.summary ?? null,
    },
    surfaceInventory,
    staticHazards,
    runtime,
    runtimeHazards,
    surfaceCoverage,
  }
}

export function markdownReport(report, options = {}) {
  const companionLabel = options.companionLabel ?? 'companion panel'
  const postDragSwitchLabel = options.postDragSwitchLabel ?? 'route-switch'
  const bootBundleHeading = options.bootBundleHeading ?? 'Authenticated Boot JS Bundle'
  const bootApisHeading = options.bootApisHeading ?? 'Authenticated Boot API Requests'
  const bootApisLabel = options.bootApisLabel ?? 'API'
  const surfaceLabels = {
    overlays: options.surfaceInventoryLabels?.overlays ?? 'interactive overlays',
    routePages: options.surfaceInventoryLabels?.routePages ?? 'App Router pages',
    routeModules: options.surfaceInventoryLabels?.routeModules ?? 'route module entries',
  }

  const s = report.summary
  const lines = [
    '# UI Performance Structural & Engine Check',
    '',
    `- **Outcome**: \`${report.outcome}\``,
    `- **Commit**: \`${report.head}\``,
    `- **Static inventory**: ${s.cssFilesScanned} CSS files (${s.cssRulesScanned} rules), ${s.tsFilesScanned} TS/TSX files`,
    `- **Hazards**: **${s.errorHazards} errors**, ${s.warningHazards} warnings (${s.staticHazards} static, ${s.runtimeHazards} runtime)`,
    `- **Runtime surface coverage**: ${s.coveredSurfaces}/${s.coveredSurfaces + s.uncoveredSurfaces} (${s.surfaceCoveragePercent}%)`,
    '',
  ]

  if (Object.keys(s.hazardsByRule).length > 0) {
    lines.push('## Hazard Summary by Rule', '', '| Rule ID | Count |', '|---|---:|')
    for (const [rule, count] of Object.entries(s.hazardsByRule).sort((a, b) => b[1] - a[1])) {
      lines.push(`| \`${rule}\` | ${count} |`)
    }
    lines.push('')
  }

  lines.push('## Runtime Engine Evidence', '')
  if (!report.runtime) {
    lines.push('_Runtime probe was not executed in this run (static-only mode)._', '')
  } else {
    const bootBundle = report.runtime.bootBundle ?? options.getBootBundle?.(report.runtime) ?? null
    if (bootBundle) {
      const largest = bootBundle.largestChunk
        ? `${bootBundle.largestChunk.name} (${(bootBundle.largestChunk.decodedBytes / 1024).toFixed(1)} KiB decoded)`
        : 'none'
      lines.push(
        `### ${bootBundleHeading}`,
        `- JS chunks loaded: **${bootBundle.chunkCount}** (budget: ≤ ${bootBundle.budget.maxJsChunkCount})`,
        `- Total decoded JS: **${(bootBundle.totalDecodedBytes / 1024).toFixed(1)} KiB** (budget: ≤ ${(bootBundle.budget.maxJsDecodedBytes / 1024).toFixed(1)} KiB)`,
        `- Total transferred JS: **${(bootBundle.totalTransferBytes / 1024).toFixed(1)} KiB**`,
        `- Largest JS chunk: **${largest}** (budget: ≤ ${(bootBundle.budget.maxSingleJsChunkDecodedBytes / 1024).toFixed(1)} KiB)`,
        '',
      )
    }

    const bootApis = report.runtime.bootApis ?? options.getBootApis?.(report.runtime) ?? null
    if (bootApis) {
      lines.push(
        `### ${bootApisHeading}`,
        `- Total ${bootApisLabel} requests: **${bootApis.totalRequests}** (${bootApis.uniqueRequests} unique, budget: ≤ ${bootApis.budget.maxApiRequests})`,
        `- Duplicate identical requests: **${bootApis.duplicates.length}** (budget: max ${bootApis.budget.maxDuplicateRequestCount}x per URL)`,
        `- Forbidden boot requests: **${bootApis.forbidden.length}**`,
        ...(bootApis.errorResponses ? [`- Error responses (4xx/5xx): **${bootApis.errorResponses.length}** (budget: ≤ ${bootApis.budget.maxErrorStatusCount ?? 0})`] : []),
        ...(bootApis.serialWaterfalls ? [`- Serial waterfalls: **${bootApis.serialWaterfalls.length}**`] : []),
        '',
      )
      if (bootApis.requestCounts?.length) {
        lines.push('| Request | Count |', '|---|---:|')
        for (const item of bootApis.requestCounts) {
          lines.push(`| \`${item.key}\` | ${item.count} |`)
        }
        lines.push('')
      }
    }

    if (report.runtime.scalingProbes?.length) {
      lines.push('### Algorithmic List DOM Scaling (`O(1)` vs `O(N)`)', '', '| Surface | Small (N -> DOM / Rows) | Large (N -> DOM / Rows) | ΔDOM / Δitems | ΔRows / Δitems | Complexity |', '|---|---|---|---:|---:|---|')
      for (const p of report.runtime.scalingProbes) {
        const sRows = p.smallMountedRows !== null && p.smallMountedRows !== undefined ? ` / ${p.smallMountedRows}` : ''
        const lRows = p.largeMountedRows !== null && p.largeMountedRows !== undefined ? ` / ${p.largeMountedRows}` : ''
        const rRatio = p.rowsPerExtraItem !== null && p.rowsPerExtraItem !== undefined ? p.rowsPerExtraItem : 'n/a'
        lines.push(`| \`${p.surface}\` | ${p.smallItems} -> ${p.smallDomNodes}${sRows} | ${p.largeItems} -> ${p.largeDomNodes}${lRows} | ${p.nodesPerExtraItem} | ${rRatio} | **${p.complexity}** |`)
      }
      lines.push('')
    }

    if (report.runtime.resizeGeometry) {
      const g = report.runtime.resizeGeometry
      lines.push(
        '### Resize Geometry Stability',
        `- Sidebar bounce max: **${g.sidebarBounceMaxPx}px** (invariant: ≤ 1px)`,
        `- Shell top drift max: **${g.shellTopDriftPx}px** (invariant: ≤ 1px)`,
        `- ${companionLabel} desync max: **${g.userBarDesyncMaxPx}px**`,
        '',
      )
    }

    if (report.runtime.sidebarDragGeometry) {
      const d = report.runtime.sidebarDragGeometry
      lines.push(
        `### Sidebar Drag & Post-Drag ${companionLabel} Alignment`,
        `- Off-center handle drag Δ: forward **${d.edgeDragDeltaPx}px**, return **${d.returnDragDeltaPx}px** (invariant: ≥ 20px)`,
        `- Mid-drag ${companionLabel} desync max: **${d.userBarDesyncMaxPx}px** (invariant: ≤ 1px)`,
        `- Post-drag ${postDragSwitchLabel} ${companionLabel} desync max: **${d.postSwitchUserBarDesyncPx}px** (invariant: ≤ 1px)`,
        '',
      )
    }

    if (typeof options.extraRuntimeSections === 'function') {
      const extraLines = options.extraRuntimeSections(report)
      if (Array.isArray(extraLines) && extraLines.length > 0) {
        lines.push(...extraLines)
      }
    } else if (Array.isArray(options.extraRuntimeSections) && options.extraRuntimeSections.length > 0) {
      lines.push(...options.extraRuntimeSections)
    }

    if (report.runtime.leakProbes?.length) {
      lines.push('### Repeated-Cycle Navigation Leak Probes', '', '| Cycle | Samples (Nodes) | Samples (Listeners) | Net ΔNodes | Net ΔListeners |', '|---|---|---|---:|---:|')
      for (const p of report.runtime.leakProbes) {
        lines.push(`| \`${p.cycleName}\` | ${p.samples.map(x => x.nodes).join(' -> ')} | ${p.samples.map(x => x.listeners).join(' -> ')} | ${p.nodeDelta} | ${p.listenerDelta} |`)
      }
      lines.push('')
    }

    if (report.runtime.scenarioTraces?.length) {
      lines.push(
        '### Blink Trace Metrics by Scenario',
        '',
        '| Scenario | DOM | Max Style Recalc Els | Max Dirty Layout Objs | Forced Reflow Sites | Forced Layout (ms) | TimerFire | Max LoAF (ms) | CLS |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
      )
      for (const t of report.runtime.scenarioTraces) {
        const m = t.metrics
        lines.push(`| \`${t.scenario}\` | ${m.totalDomNodes} | ${m.recalcMaxElements} | ${m.layoutMaxDirtyObjects} | ${m.forcedReflowSites} | ${m.forcedLayoutTotalMs ?? 0} | ${m.timerFireCount ?? 0} | ${m.maxLoafMs} | ${m.clsScore} |`)
      }
      lines.push('')

      const topForced = report.runtime.scenarioTraces
        .flatMap(t => t.forcedReflowDiagnostics ?? [])
        .sort((a, b) => b.totalMs - a.totalMs)
        .slice(0, 10)
      if (topForced.length > 0) {
        lines.push(
          '### Top Forced Synchronous Layout Call Sites (Diagnostic Telemetry)',
          '',
          '| Scenario | Event | Count | Max (ms) | Total (ms) | Call Site |',
          '|---|---|---:|---:|---:|---|',
        )
        for (const f of topForced) {
          lines.push(`| \`${f.scenario}\` | \`${f.eventName}\` | ${f.count} | ${f.maxMs} | ${f.totalMs} | \`${f.topFrame}\` |`)
        }
        lines.push('')
      }
    }

    if (report.runtimeHazards.length > 0) {
      lines.push('### Runtime Hazards (with Attribution)', '')
      for (const h of report.runtimeHazards) {
        lines.push(`- **[${h.severity.toUpperCase()}] \`${h.ruleId}\`** (${h.scenario ?? h.surface ?? h.cycleName ?? h.route}): ${h.reason}`)
        if (Array.isArray(h.stack) && h.stack.length) {
          lines.push(`  - Stack: \`${h.stack.join(' <- ')}\``)
        }
        if (h.topScript) {
          lines.push(`  - Top script: \`${h.topScript.invoker} -> ${h.topScript.sourceFunctionName} @ ${h.topScript.sourceURL}\` (${h.topScript.duration}ms, forced layout ${h.topScript.forcedStyleAndLayoutDuration}ms)`)
        }
      }
      lines.push('')
    }
  }

  if (report.staticHazards.length > 0) {
    lines.push('## Static Source & CSS Hazards', '')
    const grouped = new Map()
    for (const h of report.staticHazards) {
      if (!grouped.has(h.ruleId)) grouped.set(h.ruleId, [])
      grouped.get(h.ruleId).push(h)
    }
    for (const [ruleId, items] of grouped) {
      lines.push(`### \`${ruleId}\` (${items.length})`, '')
      for (const h of items.slice(0, 30)) {
        const detail = h.selector || h.declaration || h.classToken || h.options || h.target || ''
        lines.push(`- \`${h.file}:${h.line}\` — \`${detail}\``)
      }
      if (items.length > 30) lines.push(`- _...and ${items.length - 30} more_`)
      lines.push('')
    }
  }

  if (report.surfaceInventory?.summary) {
    const si = report.surfaceInventory.summary
    lines.push(
      '## AST Interactive Surface Auto-Discovery',
      '',
      `- **Discovered**: ${si.totalDiscovered} (${si.overlaysDiscovered} ${surfaceLabels.overlays}, ${si.routePagesDiscovered} ${surfaceLabels.routePages}, ${si.routeModulesDiscovered} ${surfaceLabels.routeModules})`,
      `- **Mapped to runtime CDP probes**: ${si.runtimeMapped}`,
      `- **Primitive shell wrappers**: ${si.primitiveWrappers}`,
      `- **Frozen legacy backlog**: ${si.legacyBacklog}/${si.maxLegacyBacklogCount}`,
      `- **Violations**: ${si.uncoveredCount} uncovered, ${si.staleCount} stale, ${si.unexercisedCount} unexercised`,
      '',
    )
  }

  lines.push(
    '## Surface Coverage & Limitations',
    '',
    `- **Covered (${report.surfaceCoverage.covered.length})**: ${report.surfaceCoverage.covered.join(', ') || 'none'}`,
    `- **Uncovered (${report.surfaceCoverage.uncovered.length})**: ${report.surfaceCoverage.uncovered.join(', ') || 'none'}`,
    '',
    ...report.limitations.map(l => `- ${l}`),
    '',
  )
  return lines.join('\n')
}

function formatHazardMetric(h) {
  const timed = h.forcedLayoutTotalMs ?? (h.ruleId === 'runtime-loaf-forced-layout-stall' ? h.forcedStyleAndLayoutMs : h.frameDurationMs)
  if (timed != null && h.warnThresholdMs != null) return `${timed}ms (warn>${h.warnThresholdMs}ms, err>${h.errorThresholdMs}ms)`
  if (h.timerFireCount != null && h.threshold != null) return `${h.timerFireCount} > ${h.threshold}`
  return h.reason || h.selector || h.declaration || h.classToken || h.target || ''
}

export function formatHazardBreakdown(report) {
  const hazards = [...(report.runtimeHazards ?? []), ...(report.staticHazards ?? [])]
  if (hazards.length === 0) return []
  hazards.sort((a, b) => Number(a.severity === 'warning') - Number(b.severity === 'warning'))
  return hazards.map(h => {
    const severity = String(h.severity ?? 'error').toUpperCase()
    const scope = h.scenario ?? h.surface ?? h.cycleName ?? h.route ?? (h.file ? (h.line != null ? `${h.file}:${h.line}` : h.file) : 'global')
    const frame = h.topFrame || h.stack?.[0] || h.forcedBy || (h.topScript && `${h.topScript.sourceFunctionName} @ ${h.topScript.sourceURL}`) || null
    return `[${severity}] ${h.ruleId} (${scope}): ${formatHazardMetric(h)}${frame ? ` | frame=${frame}` : ''}`
  })
}
