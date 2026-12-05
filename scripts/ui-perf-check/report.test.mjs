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
