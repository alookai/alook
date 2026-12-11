import test from 'node:test'
import assert from 'node:assert/strict'
import { buildReport, markdownReport } from './report.mjs'
import { ALL_DECLARED_SURFACES } from './runtime-probe.mjs'

test('marks static-only zero-hazard run as observed-surfaces-passed-with-coverage-gaps, never falsely passed', () => {
  const report = buildReport({
    head: 'abc1234',
    css: { filesScanned: 10, totalRules: 100, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 50, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    runtime: null,
  })
  assert.equal(report.outcome, 'observed-surfaces-passed-with-coverage-gaps')
  assert.equal(report.surfaceCoverage.covered.length, 0)
  assert.equal(report.surfaceCoverage.uncovered.length, ALL_DECLARED_SURFACES.length)
  const md = markdownReport(report)
  assert.match(md, /observed-surfaces-passed-with-coverage-gaps/)
})

test('marks run passed only when zero error hazards AND 100% declared surfaces covered', () => {
  const report = buildReport({
    head: 'abc1234',
    css: { filesScanned: 10, totalRules: 100, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 50, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    runtime: {
      webUrl: 'http://localhost:3160',
      runtimeErrors: [],
      cssomAnalysis: { route: '/c', rootHasCount: 0, leakedContainerCount: 0, hazards: [] },
      scalingProbes: [],
      leakProbes: [],
      resizeGeometry: { sidebarBounceMaxPx: 0, shellTopDriftPx: 0, userBarDesyncMaxPx: 0, hazards: [] },
      scenarioTraces: [],
      surfaceCoverage: {
        declared: ALL_DECLARED_SURFACES.length,
        covered: [...ALL_DECLARED_SURFACES],
        uncovered: [],
        coveragePercent: 100,
      },
    },
  })
  assert.equal(report.outcome, 'passed')
})

test('marks run failed when static or runtime error hazards exist and includes attribution in markdown', () => {
  const report = buildReport({
    head: 'deadbeef',
    css: {
      filesScanned: 1,
      totalRules: 1,
      hasSelectors: [],
      containerQueries: [],
      containerDeclarations: [],
      hazards: [{ ruleId: 'css-root-has-selector', severity: 'error', file: 'src/web/src/app/globals.css', line: 12, selector: 'body:has(.x)', reason: 'root has' }],
    },
    source: { filesScanned: 1, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    runtime: null,
  })
  assert.equal(report.outcome, 'failed')
  assert.equal(report.summary.errorHazards, 1)
  const md = markdownReport(report)
  assert.match(md, /src\/web\/src\/app\/globals\.css:12/)
  assert.match(md, /css-root-has-selector/)
})

test('fails run and renders markdown section when sidebarDragGeometry reports error hazards', () => {
  const report = buildReport({
    head: 'deadbeef',
    css: { filesScanned: 1, totalRules: 1, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 1, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    runtime: {
      webUrl: 'http://localhost:3160',
      runtimeErrors: [],
      cssomAnalysis: { route: '/c', rootHasCount: 0, leakedContainerCount: 0, hazards: [] },
      scalingProbes: [],
      leakProbes: [],
      resizeGeometry: { sidebarBounceMaxPx: 0, shellTopDriftPx: 0, userBarDesyncMaxPx: 0, hazards: [] },
      sidebarDragGeometry: {
        edgeDragDeltaPx: 0,
        returnDragDeltaPx: 0,
        userBarDesyncMaxPx: 32,
        postSwitchUserBarDesyncPx: 40,
        hazards: [
          {
            ruleId: 'runtime-sidebar-drag-stuck',
            severity: 'error',
            reason: 'Off-center sidebar handle drag failed to resize sidebar.',
          },
        ],
      },
      scenarioTraces: [],
      surfaceCoverage: {
        declared: ALL_DECLARED_SURFACES.length,
        covered: [...ALL_DECLARED_SURFACES],
        uncovered: [],
        coveragePercent: 100,
      },
    },
  })
  assert.equal(report.outcome, 'failed')
  const md = markdownReport(report)
  assert.match(md, /Sidebar Drag & Post-Drag UserBar Alignment/)
  assert.match(md, /runtime-sidebar-drag-stuck/)
})

test('fails run and renders AST surface inventory and /c boot JS bundle sections in markdown', () => {
  const report = buildReport({
    head: 'cafebabe',
    css: { filesScanned: 1, totalRules: 1, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 1, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    surfaceInventory: {
      summary: {
        totalDiscovered: 10,
        overlaysDiscovered: 6,
        routePagesDiscovered: 2,
        routeModulesDiscovered: 2,
        runtimeMapped: 4,
        primitiveWrappers: 1,
        legacyBacklog: 4,
        maxLegacyBacklogCount: 4,
        uncoveredCount: 1,
        staleCount: 0,
        unexercisedCount: 0,
      },
      hazards: [
        {
          ruleId: 'ts-uncovered-interactive-surface',
          severity: 'error',
          file: 'src/web/src/components/community/shell/new-dialog.tsx',
          line: 12,
          target: 'overlay:src/web/src/components/community/shell/new-dialog.tsx',
          reason: 'New interactive surface is not covered.',
        },
      ],
    },
    runtime: {
      webUrl: 'http://localhost:3160',
      runtimeErrors: [],
      cssomAnalysis: { route: '/c', rootHasCount: 0, leakedContainerCount: 0, hazards: [] },
      communityBootBundle: {
        route: '/c',
        chunkCount: 25,
        totalDecodedBytes: 1500 * 1024,
        totalTransferBytes: 450 * 1024,
        largestChunk: { name: 'shell.js', decodedBytes: 220 * 1024, transferBytes: 70 * 1024 },
        budget: { maxJsChunkCount: 75, maxJsDecodedBytes: 7000 * 1024, maxSingleJsChunkDecodedBytes: 1150 * 1024 },
        hazards: [],
      },
      communityBootApis: {
        route: '/c/channels/*',
        totalRequests: 8,
        uniqueRequests: 8,
        requestCounts: [{ key: 'GET /api/community/servers', count: 1 }],
        duplicates: [],
        forbidden: [],
        budget: { maxApiRequests: 16, maxDuplicateRequestCount: 1, forbiddenCount: 1 },
        hazards: [],
      },
      scalingProbes: [],
      leakProbes: [],
      resizeGeometry: { sidebarBounceMaxPx: 0, shellTopDriftPx: 0, userBarDesyncMaxPx: 0, hazards: [] },
      scenarioTraces: [],
      surfaceCoverage: {
        declared: ALL_DECLARED_SURFACES.length,
        covered: [...ALL_DECLARED_SURFACES],
        uncovered: [],
        coveragePercent: 100,
      },
    },
  })
  assert.equal(report.outcome, 'failed')
  assert.equal(report.summary.astUncoveredSurfaces, 1)
  const md = markdownReport(report)
  assert.match(md, /AST Interactive Surface Auto-Discovery/)
  assert.match(md, /Community \(`\/c`\) Authenticated Boot JS Bundle/)
  assert.match(md, /Community \(`\/c\/channels\/\*`\) Authenticated Boot API Requests/)
  assert.match(md, /ts-uncovered-interactive-surface/)
})

test('fails run and renders markdown section when docsSheetProbe reports latency or Read-mode isolation hazards', () => {
  const report = buildReport({
    head: 'deadbeef',
    css: { filesScanned: 1, totalRules: 1, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 1, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    runtime: {
      webUrl: 'http://localhost:3160',
      runtimeErrors: [],
      cssomAnalysis: { route: '/c', rootHasCount: 0, leakedContainerCount: 0, hazards: [] },
      scalingProbes: [],
      leakProbes: [],
      resizeGeometry: { sidebarBounceMaxPx: 0, shellTopDriftPx: 0, userBarDesyncMaxPx: 0, hazards: [] },
      docsSheetProbe: {
        surface: 'docs_sheet',
        docBytes: 51 * 1024,
        openToPaintMs: 4334.3,
        sheetMountMs: 324.1,
        readerDomMs: 4278.7,
        coverRequestCount: 0,
        iframeCount: 0,
        tiptapReadChunkCount: 0,
        micromarkReadChunkCount: 1,
        budget: { maxOpenToPaintMs: 500, maxCoverRequests: 0, maxIframeCount: 0, maxTiptapReadChunks: 0, maxMicromarkReadChunks: 0 },
        hazards: [
          {
            ruleId: 'runtime-docs-open-budget',
            severity: 'error',
            surface: 'docs_sheet',
            reason: 'Opening 51KB Doc took 4334.3ms to paint (budget: ≤ 500ms).',
          },
          {
            ruleId: 'runtime-docs-read-micromark-leak',
            severity: 'error',
            surface: 'docs_sheet',
            reason: 'Docs Read mode loaded 1 browser-side micromark/remark parser chunk(s).',
          },
        ],
      },
      scenarioTraces: [],
      surfaceCoverage: {
        declared: ALL_DECLARED_SURFACES.length,
        covered: [...ALL_DECLARED_SURFACES],
        uncovered: [],
        coveragePercent: 100,
      },
    },
  })
  assert.equal(report.outcome, 'failed')
  assert.equal(report.summary.errorHazards, 2)
  const md = markdownReport(report)
  assert.match(md, /Alook Docs 50KB Sheet Open & Read Isolation/)
  assert.match(md, /runtime-docs-open-budget/)
  assert.match(md, /runtime-docs-read-micromark-leak/)
})

test('passes run while surfacing warning-band timing hazards in summary and markdown attribution', () => {
  const report = buildReport({
    head: 'abc1234',
    css: { filesScanned: 1, totalRules: 1, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 1, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    runtime: {
      webUrl: 'http://localhost:3160',
      runtimeErrors: [],
      cssomAnalysis: { route: '/c', rootHasCount: 0, leakedContainerCount: 0, hazards: [] },
      scalingProbes: [],
      leakProbes: [],
      resizeGeometry: { sidebarBounceMaxPx: 0, shellTopDriftPx: 0, userBarDesyncMaxPx: 0, hazards: [] },
      scenarioTraces: [
        {
          scenario: 'docs_sheet_open_50kb',
          metrics: { totalDomNodes: 640, recalcMaxElements: 100, layoutMaxDirtyObjects: 100, forcedReflowSites: 1, timerFireCount: 5, maxLoafMs: 170, clsScore: 0 },
          forcedReflowDiagnostics: [],
          hazards: [
            {
              ruleId: 'runtime-loaf-forced-layout-stall',
              severity: 'warning',
              scenario: 'docs_sheet_open_50kb',
              reason: 'Long Animation Frame (170ms) spent 54.9ms (in 50–55ms +10% jitter buffer band above W3C Long Task baseline).',
            },
          ],
        },
      ],
      surfaceCoverage: {
        declared: ALL_DECLARED_SURFACES.length,
        covered: [...ALL_DECLARED_SURFACES],
        uncovered: [],
        coveragePercent: 100,
      },
    },
  })
  assert.equal(report.outcome, 'passed')
  assert.equal(report.summary.errorHazards, 0)
  assert.equal(report.summary.warningHazards, 1)
  const md = markdownReport(report)
  assert.match(md, /\*\*0 errors\*\*, 1 warnings/)
  assert.match(md, /\*\*\[WARNING\] `runtime-loaf-forced-layout-stall`\*\*/)
})
