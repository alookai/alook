import { ALL_DECLARED_SURFACES } from './runtime-probe.mjs'

export function buildReport({ head, css, source, surfaceInventory = null, runtime = null }) {
  const surfaceHazards = surfaceInventory?.hazards ?? []
  const staticSurfaceHazards = surfaceHazards.filter(h => !String(h.ruleId).startsWith('runtime-'))
  const runtimeSurfaceHazards = surfaceHazards.filter(h => String(h.ruleId).startsWith('runtime-'))
  const staticHazards = [...(css?.hazards ?? []), ...(source?.hazards ?? []), ...staticSurfaceHazards]
  const runtimeHazards = [...runtimeSurfaceHazards]
  if (runtime) {
    if (runtime.cssomAnalysis?.hazards) runtimeHazards.push(...runtime.cssomAnalysis.hazards)
    if (runtime.communityBootBundle?.hazards) runtimeHazards.push(...runtime.communityBootBundle.hazards)
    if (runtime.communityBootApis?.hazards) runtimeHazards.push(...runtime.communityBootApis.hazards)
    for (const p of runtime.scalingProbes ?? []) runtimeHazards.push(...p.hazards)
    for (const p of runtime.leakProbes ?? []) runtimeHazards.push(...p.hazards)
    if (runtime.resizeGeometry?.hazards) runtimeHazards.push(...runtime.resizeGeometry.hazards)
    if (runtime.sidebarDragGeometry?.hazards) runtimeHazards.push(...runtime.sidebarDragGeometry.hazards)
    if (runtime.docsSheetProbe?.hazards) runtimeHazards.push(...runtime.docsSheetProbe.hazards)
    for (const t of runtime.scenarioTraces ?? []) runtimeHazards.push(...t.hazards)
  }

  const allHazards = [...staticHazards, ...runtimeHazards]
  const errorHazards = allHazards.filter(h => h.severity !== 'warning')
  const warningHazards = allHazards.filter(h => h.severity === 'warning')
  const runtimeErrors = runtime?.runtimeErrors ?? []

  const surfaceCoverage = runtime?.surfaceCoverage ?? {
    declared: ALL_DECLARED_SURFACES.length,
    covered: [],
    uncovered: [...ALL_DECLARED_SURFACES],
    coveragePercent: 0,
  }

  let outcome
  if (errorHazards.length > 0 || runtimeErrors.length > 0) {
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
    limitations: [
      'Static CSS and TypeScript AST scans cover 100% of production files under src/web/src, but cannot see dynamic runtime styles injected by third-party bundles.',
      'Runtime Chrome CDP Trace proves Chromium Blink engine invariants (forced synchronous layout, style/layout blast radius, O(1) vs O(N) list scaling, K-cycle leak monotonicity, CLS/resize geometry, and LoAF script attribution). WebKit/Safari engine differences are not covered.',
      'Uncovered interactive surfaces are listed explicitly and are not certified hazard-free.',
    ],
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

export function markdownReport(report) {
  const s = report.summary
  const lines = [
    `# UI Performance Structural & Engine Check`,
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
    if (report.runtime.communityBootBundle) {
      const b = report.runtime.communityBootBundle
      const largest = b.largestChunk
        ? `${b.largestChunk.name} (${(b.largestChunk.decodedBytes / 1024).toFixed(1)} KiB decoded)`
        : 'none'
      lines.push(
        '### Community (`/c`) Authenticated Boot JS Bundle',
        `- JS chunks loaded: **${b.chunkCount}** (budget: ≤ ${b.budget.maxJsChunkCount})`,
        `- Total decoded JS: **${(b.totalDecodedBytes / 1024).toFixed(1)} KiB** (budget: ≤ ${(b.budget.maxJsDecodedBytes / 1024).toFixed(1)} KiB)`,
        `- Total transferred JS: **${(b.totalTransferBytes / 1024).toFixed(1)} KiB**`,
        `- Largest JS chunk: **${largest}** (budget: ≤ ${(b.budget.maxSingleJsChunkDecodedBytes / 1024).toFixed(1)} KiB)`,
        '',
      )
    }

    if (report.runtime.communityBootApis) {
      const a = report.runtime.communityBootApis
      lines.push(
        '### Community (`/c/channels/*`) Authenticated Boot API Requests',
        `- Total \`/api/community/*\` requests: **${a.totalRequests}** (${a.uniqueRequests} unique, budget: ≤ ${a.budget.maxApiRequests})`,
        `- Duplicate identical requests: **${a.duplicates.length}** (budget: max ${a.budget.maxDuplicateRequestCount}x per URL)`,
        `- Forbidden non-channel boot requests: **${a.forbidden.length}**`,
        '',
      )
      if (a.requestCounts?.length) {
        lines.push('| Request | Count |', '|---|---:|')
        for (const item of a.requestCounts) {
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
        `- UserBar desync max: **${g.userBarDesyncMaxPx}px**`,
        '',
      )
    }

    if (report.runtime.sidebarDragGeometry) {
      const d = report.runtime.sidebarDragGeometry
      lines.push(
        '### Sidebar Drag & Post-Drag UserBar Alignment',
        `- Off-center handle drag Δ: forward **${d.edgeDragDeltaPx}px**, return **${d.returnDragDeltaPx}px** (invariant: ≥ 20px)`,
        `- Mid-drag UserBar desync max: **${d.userBarDesyncMaxPx}px** (invariant: ≤ 1px)`,
        `- Post-drag channel-switch UserBar desync max: **${d.postSwitchUserBarDesyncPx}px** (invariant: ≤ 1px)`,
        '',
      )
    }

    if (report.runtime.docsSheetProbe) {
      const d = report.runtime.docsSheetProbe
      lines.push(
        '### Alook Docs 50KB Sheet Open & Read Isolation',
        `- Document size: **${(d.docBytes / 1024).toFixed(1)} KiB**`,
        `- Click -> Reader paint: **${d.openToPaintMs}ms** (sheet=${d.sheetMountMs}ms, dom=${d.readerDomMs}ms; budget: ≤ ${d.budget.maxOpenToPaintMs}ms)`,
        `- Read isolation: \`/cover\`=**${d.coverRequestCount}**, \`iframe\`=**${d.iframeCount}**, Tiptap chunks=**${d.tiptapReadChunkCount}**, micromark chunks=**${d.micromarkReadChunkCount}**`,
        '',
      )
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
        '| Scenario | DOM | Max Style Recalc Els | Max Dirty Layout Objs | Forced Reflow Sites | TimerFire | Max LoAF (ms) | CLS |',
        '|---|---:|---:|---:|---:|---:|---:|---:|',
      )
      for (const t of report.runtime.scenarioTraces) {
        const m = t.metrics
        lines.push(`| \`${t.scenario}\` | ${m.totalDomNodes} | ${m.recalcMaxElements} | ${m.layoutMaxDirtyObjects} | ${m.forcedReflowSites} | ${m.timerFireCount ?? 0} | ${m.maxLoafMs} | ${m.clsScore} |`)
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
      `- **Discovered**: ${si.totalDiscovered} (${si.overlaysDiscovered} community overlays, ${si.routePagesDiscovered} \`/c\` App Router pages, ${si.routeModulesDiscovered} \`CommunityModuleRoute\` entries)`,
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
