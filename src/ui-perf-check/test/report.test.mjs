import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildReport,
  defineUiPerfCheckConfig,
  discoverSelfTests,
  formatHazardBreakdown,
  markdownReport,
  runUiPerfCheck,
} from '../src/index.mjs'

const DECLARED_SURFACES = [
  'shell_cssom',
  'room_list',
  'room_switch',
  'settings_modal',
]

test('marks static-only zero-hazard run as observed-surfaces-passed-with-coverage-gaps, never falsely passed', () => {
  const report = buildReport({
    head: 'abc1234',
    css: { filesScanned: 10, totalRules: 100, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 50, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    runtime: null,
    declaredSurfaces: DECLARED_SURFACES,
  })
  assert.equal(report.outcome, 'observed-surfaces-passed-with-coverage-gaps')
  assert.equal(report.surfaceCoverage.covered.length, 0)
  assert.equal(report.surfaceCoverage.uncovered.length, DECLARED_SURFACES.length)
  const md = markdownReport(report)
  assert.match(md, /observed-surfaces-passed-with-coverage-gaps/)
})

test('marks run passed only when zero error hazards AND 100% declared surfaces covered', () => {
  const report = buildReport({
    head: 'abc1234',
    css: { filesScanned: 10, totalRules: 100, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 50, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    declaredSurfaces: DECLARED_SURFACES,
    runtime: {
      webUrl: 'http://localhost:3160',
      runtimeErrors: [],
      cssomAnalysis: { route: '/w', rootHasCount: 0, leakedContainerCount: 0, hazards: [] },
      scalingProbes: [],
      leakProbes: [],
      resizeGeometry: { sidebarBounceMaxPx: 0, shellTopDriftPx: 0, userBarDesyncMaxPx: 0, hazards: [] },
      scenarioTraces: [],
      surfaceCoverage: {
        declared: DECLARED_SURFACES.length,
        covered: [...DECLARED_SURFACES],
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
      hazards: [{ ruleId: 'css-root-has-selector', severity: 'error', file: 'ui/styles/globals.css', line: 12, selector: 'body:has(.x)', reason: 'root has' }],
    },
    source: { filesScanned: 1, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    runtime: null,
    declaredSurfaces: DECLARED_SURFACES,
  })
  assert.equal(report.outcome, 'failed')
  assert.equal(report.summary.errorHazards, 1)
  const md = markdownReport(report)
  assert.match(md, /ui\/styles\/globals\.css:12/)
  assert.match(md, /css-root-has-selector/)
})

test('fails run and renders custom companionLabel and extraRuntimeSections/extraRuntimeHazards in markdown', () => {
  const report = buildReport({
    head: 'deadbeef',
    css: { filesScanned: 1, totalRules: 1, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 1, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    declaredSurfaces: DECLARED_SURFACES,
    extraRuntimeHazards: runtime => runtime.customSheetProbe?.hazards ?? [],
    runtime: {
      webUrl: 'http://localhost:3160',
      runtimeErrors: [],
      cssomAnalysis: { route: '/w', rootHasCount: 0, leakedContainerCount: 0, hazards: [] },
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
      customSheetProbe: {
        openToPaintMs: 920,
        hazards: [
          {
            ruleId: 'runtime-custom-sheet-budget',
            severity: 'error',
            surface: 'custom_sheet',
            reason: 'Opening sheet took 920ms (budget: <= 500ms).',
          },
        ],
      },
      scenarioTraces: [],
      surfaceCoverage: {
        declared: DECLARED_SURFACES.length,
        covered: [...DECLARED_SURFACES],
        uncovered: [],
        coveragePercent: 100,
      },
    },
  })
  assert.equal(report.outcome, 'failed')
  assert.equal(report.summary.errorHazards, 2)
  const md = markdownReport(report, {
    companionLabel: 'StatusBar',
    postDragSwitchLabel: 'room-switch',
    extraRuntimeSections: r => (
      r.runtime?.customSheetProbe
        ? ['### Custom Sheet Probe', `- Open time: **${r.runtime.customSheetProbe.openToPaintMs}ms**`, '']
        : []
    ),
  })
  assert.match(md, /Sidebar Drag & Post-Drag StatusBar Alignment/)
  assert.match(md, /Custom Sheet Probe/)
  assert.match(md, /runtime-sidebar-drag-stuck/)
  assert.match(md, /runtime-custom-sheet-budget/)
})

test('renders AST surface inventory, boot JS bundle, and boot API sections with customizable headings', () => {
  const report = buildReport({
    head: 'cafebabe',
    css: { filesScanned: 1, totalRules: 1, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 1, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    declaredSurfaces: DECLARED_SURFACES,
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
          file: 'ui/components/new-dialog.tsx',
          line: 12,
          target: 'overlay:ui/components/new-dialog.tsx',
          reason: 'New interactive surface is not covered.',
        },
      ],
    },
    runtime: {
      webUrl: 'http://localhost:3160',
      runtimeErrors: [],
      cssomAnalysis: { route: '/w', rootHasCount: 0, leakedContainerCount: 0, hazards: [] },
      bootBundle: {
        route: '/w',
        chunkCount: 25,
        totalDecodedBytes: 1500 * 1024,
        totalTransferBytes: 450 * 1024,
        largestChunk: { name: 'shell.js', decodedBytes: 220 * 1024, transferBytes: 70 * 1024 },
        budget: { maxJsChunkCount: 75, maxJsDecodedBytes: 7000 * 1024, maxSingleJsChunkDecodedBytes: 1150 * 1024 },
        hazards: [],
      },
      bootApis: {
        route: '/w/rooms/*',
        totalRequests: 8,
        uniqueRequests: 8,
        requestCounts: [{ key: 'GET /api/chat/rooms', count: 1 }],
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
        declared: DECLARED_SURFACES.length,
        covered: [...DECLARED_SURFACES],
        uncovered: [],
        coveragePercent: 100,
      },
    },
  })
  assert.equal(report.outcome, 'failed')
  assert.equal(report.summary.astUncoveredSurfaces, 1)
  const md = markdownReport(report, {
    bootBundleHeading: 'Workspace (`/w`) Boot JS Bundle',
    bootApisHeading: 'Workspace (`/w/rooms/*`) Boot API Requests',
    bootApisLabel: '`/api/chat/*`',
  })
  assert.match(md, /AST Interactive Surface Auto-Discovery/)
  assert.match(md, /Workspace \(`\/w`\) Boot JS Bundle/)
  assert.match(md, /Workspace \(`\/w\/rooms\/\*`\) Boot API Requests/)
  assert.match(md, /ts-uncovered-interactive-surface/)
})

test('passes run while surfacing warning-band timing hazards in summary and markdown attribution', () => {
  const report = buildReport({
    head: 'abc1234',
    css: { filesScanned: 1, totalRules: 1, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 1, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    declaredSurfaces: DECLARED_SURFACES,
    runtime: {
      webUrl: 'http://localhost:3160',
      runtimeErrors: [],
      cssomAnalysis: { route: '/w', rootHasCount: 0, leakedContainerCount: 0, hazards: [] },
      scalingProbes: [],
      leakProbes: [],
      resizeGeometry: { sidebarBounceMaxPx: 0, shellTopDriftPx: 0, userBarDesyncMaxPx: 0, hazards: [] },
      scenarioTraces: [
        {
          scenario: 'sheet_open_50kb',
          metrics: { totalDomNodes: 640, recalcMaxElements: 100, layoutMaxDirtyObjects: 100, forcedReflowSites: 1, timerFireCount: 5, maxLoafMs: 170, clsScore: 0 },
          forcedReflowDiagnostics: [],
          hazards: [
            {
              ruleId: 'runtime-loaf-forced-layout-stall',
              severity: 'warning',
              scenario: 'sheet_open_50kb',
              reason: 'Long Animation Frame (170ms) spent 54.9ms (in 50–55ms +10% jitter buffer band above W3C Long Task baseline).',
            },
          ],
        },
      ],
      surfaceCoverage: {
        declared: DECLARED_SURFACES.length,
        covered: [...DECLARED_SURFACES],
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

test('defineUiPerfCheckConfig validates inputs and runUiPerfCheck writes report.json and report.md in static-only mode', async () => {
  assert.throws(() => defineUiPerfCheckConfig(null), /requires a configuration object/)
  assert.throws(() => defineUiPerfCheckConfig({}), /requires a root directory path/)

  const dir = mkdtempSync(join(tmpdir(), 'ui-perf-check-runner-'))
  try {
    mkdirSync(join(dir, 'ui/components'), { recursive: true })
    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(join(dir, 'ui/components/app.css'), '.panel { transition: opacity 150ms ease; }\n')
    writeFileSync(join(dir, 'ui/components/app.tsx'), 'export const App = () => <div className="transition-opacity" />\n')
    writeFileSync(join(dir, 'tests/sample.test.mjs'), 'import test from "node:test"; test("ok", () => {})\n')

    const discovered = discoverSelfTests(dir, ['tests'])
    assert.deepEqual(discovered, [join(dir, 'tests/sample.test.mjs')])

    const cfg = defineUiPerfCheckConfig({
      root: dir,
      outputDir: '.out',
      selfTestDirs: ['tests'],
      declaredSurfaces: ['shell_cssom'],
      css: { roots: ['ui'] },
      source: { roots: ['ui'] },
    })
    assert.equal(cfg.css.roots[0], 'ui')
    assert.equal(cfg.trace.forcedReflowLoopMinCount, 6)

    const helpExit = await runUiPerfCheck(cfg, ['--help'])
    assert.equal(helpExit, 0)

    const exitCode = await runUiPerfCheck(cfg, ['--static-only', '--skip-self-tests'])
    assert.equal(exitCode, 0)

    const reportJson = JSON.parse(readFileSync(join(dir, '.out/report.json'), 'utf8'))
    const reportMd = readFileSync(join(dir, '.out/report.md'), 'utf8')
    assert.equal(reportJson.schemaVersion, 1)
    assert.equal(reportJson.outcome, 'observed-surfaces-passed-with-coverage-gaps')
    assert.equal(reportJson.summary.cssFilesScanned, 1)
    assert.equal(reportJson.summary.tsFilesScanned, 1)
    assert.match(reportMd, /UI Performance Structural & Engine Check/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runUiPerfCheck returns exit code 1 on error hazards, --require-complete gaps, missing runtime runner, and thrown errors writing failure.json', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-perf-check-fail-'))
  try {
    mkdirSync(join(dir, 'ui/components'), { recursive: true })
    writeFileSync(join(dir, 'ui/components/clean.css'), '.panel { transition: opacity 150ms ease; }\n')
    writeFileSync(join(dir, 'ui/components/clean.tsx'), 'export const Panel = () => <div className="transition-opacity" />\n')

    const baseCfg = defineUiPerfCheckConfig({
      root: dir,
      outputDir: '.out',
      declaredSurfaces: ['shell_cssom', 'room_list'],
      css: { roots: ['ui'] },
      source: { roots: ['ui'] },
    })

    // 1. --require-complete fails when declared surfaces are uncovered (static-only coverage gap)
    const gapExit = await runUiPerfCheck(baseCfg, ['--static-only', '--require-complete', '--skip-self-tests'])
    assert.equal(gapExit, 1)
    const gapReport = JSON.parse(readFileSync(join(dir, '.out/report.json'), 'utf8'))
    assert.equal(gapReport.outcome, 'observed-surfaces-passed-with-coverage-gaps')
    assert.equal(gapReport.surfaceCoverage.uncovered.length, 2)

    // 2. Non-zero error hazards return exit code 1 with outcome "failed"
    writeFileSync(join(dir, 'ui/components/hazard.css'), 'body:has(.modal) { overflow: hidden; }\n')
    const hazardExit = await runUiPerfCheck(baseCfg, ['--static-only', '--skip-self-tests'])
    assert.equal(hazardExit, 1)
    const hazardReport = JSON.parse(readFileSync(join(dir, '.out/report.json'), 'utf8'))
    assert.equal(hazardReport.outcome, 'failed')
    assert.equal(hazardReport.summary.errorHazards, 1)
    assert.equal(hazardReport.staticHazards[0].ruleId, 'css-root-has-selector')

    // 3. --runtime without config.runtime.run fails and writes failure.json
    const missingRuntimeExit = await runUiPerfCheck(baseCfg, ['--runtime', '--skip-self-tests'])
    assert.equal(missingRuntimeExit, 1)
    const missingFailure = JSON.parse(readFileSync(join(dir, '.out/failure.json'), 'utf8'))
    assert.equal(typeof missingFailure.error, 'string')
    assert.match(missingFailure.error, /config\.runtime\.run is not configured/)

    // 4. Runtime callback throwing an error writes failure.json and returns exit code 1
    const throwingCfg = defineUiPerfCheckConfig({
      root: dir,
      outputDir: '.out',
      declaredSurfaces: ['shell_cssom'],
      css: { roots: ['ui'] },
      source: { roots: ['ui'] },
      runtime: {
        run: async () => {
          throw new Error('simulated browser probe crash')
        },
      },
    })
    const crashExit = await runUiPerfCheck(throwingCfg, ['--runtime', '--skip-self-tests'])
    assert.equal(crashExit, 1)
    const crashFailure = JSON.parse(readFileSync(join(dir, '.out/failure.json'), 'utf8'))
    assert.equal(typeof crashFailure.error, 'string')
    assert.match(crashFailure.error, /simulated browser probe crash/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runUiPerfCheck enforces --max-warnings, fails closed on invalid values, and logs compact hazard breakdown to stdout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ui-perf-check-warn-gate-'))
  const runCaptured = async (cfg, args) => {
    const lines = []
    const { log, error } = console
    console.log = (...a) => lines.push(a.join(' '))
    console.error = () => {}
    try {
      return { exitCode: await runUiPerfCheck(cfg, args), stdout: lines.join('\n') }
    } finally {
      console.log = log
      console.error = error
    }
  }
  const mkCfg = (hazards) => defineUiPerfCheckConfig({
    root: dir,
    outputDir: '.out',
    declaredSurfaces: ['shell_cssom'],
    css: { roots: ['ui'] },
    source: { roots: ['ui'] },
    runtime: {
      run: async () => ({
        webUrl: 'http://localhost:3160',
        runtimeErrors: [],
        scenarioTraces: [{ scenario: 'warm_room_switch', metrics: { totalDomNodes: 500, recalcMaxElements: 40, layoutMaxDirtyObjects: 30, forcedReflowSites: hazards.length, forcedLayoutTotalMs: 44.2, timerFireCount: 2, maxLoafMs: 80, clsScore: 0 }, forcedReflowDiagnostics: [], hazards }],
        surfaceCoverage: { declared: 1, covered: ['shell_cssom'], uncovered: [], coveragePercent: 100 },
      }),
    },
  })
  try {
    mkdirSync(join(dir, 'ui'), { recursive: true })
    writeFileSync(join(dir, 'ui/app.css'), '.panel { transition: opacity 150ms ease; }\n')
    writeFileSync(join(dir, 'ui/app.tsx'), 'export const App = () => <div />\n')

    const warningHazard = {
      ruleId: 'runtime-forced-layout-total-budget',
      severity: 'warning',
      scenario: 'warm_room_switch',
      forcedLayoutTotalMs: 44.2,
      warnThresholdMs: 42,
      errorThresholdMs: 46,
      topFrame: 'measureRow @ /chunks/app.js:12:5',
    }

    const clean = await runCaptured(mkCfg([]), ['--runtime', '--max-warnings', '0', '--skip-self-tests'])
    assert.equal(clean.exitCode, 0)
    assert.match(clean.stdout, /"warningGateExceeded": false/)
    assert.doesNotMatch(clean.stdout, /Hazards \(/)

    const prevGha = process.env.GITHUB_ACTIONS
    delete process.env.GITHUB_ACTIONS
    try {
      const warnDefault = await runCaptured(mkCfg([warningHazard]), ['--runtime', '--skip-self-tests'])
      assert.equal(warnDefault.exitCode, 0)
      assert.match(warnDefault.stdout, /\[WARNING\] runtime-forced-layout-total-budget \(warm_room_switch\): 44\.2ms \(warn>42ms, err>46ms\) \| frame=measureRow @ \/chunks\/app\.js:12:5/)
      assert.doesNotMatch(warnDefault.stdout, /::(warning|error) /)
      assert.equal(JSON.parse(readFileSync(join(dir, '.out/report.json'), 'utf8')).outcome, 'passed')

      process.env.GITHUB_ACTIONS = 'true'
      const errorHazard = {
        ruleId: 'runtime-unexpected-cls',
        severity: 'error',
        scenario: 'warm_room_switch',
        clsScore: 0.01,
        reason: 'CLS 0.01 (expected 0; 100% shiftedNodes=2)\r\ndetail',
      }
      const ghaOut = await runCaptured(mkCfg([warningHazard, errorHazard]), ['--runtime', '--skip-self-tests'])
      assert.equal(ghaOut.exitCode, 1)
      assert.match(ghaOut.stdout, /::warning title=ui-perf-check::\[WARNING\] runtime-forced-layout-total-budget \(warm_room_switch\): 44\.2ms/)
      assert.match(ghaOut.stdout, /::error title=ui-perf-check::\[ERROR\] runtime-unexpected-cls \(warm_room_switch\): CLS 0\.01 \(expected 0; 100%25 shiftedNodes=2\)%0D%0Adetail/)
    } finally {
      if (prevGha === undefined) delete process.env.GITHUB_ACTIONS
      else process.env.GITHUB_ACTIONS = prevGha
    }

    const warnFailZero = await runCaptured(mkCfg([warningHazard]), ['--runtime', '--max-warnings', '0', '--skip-self-tests'])
    assert.equal(warnFailZero.exitCode, 1)
    assert.match(warnFailZero.stdout, /"outcome": "failed"/)
    assert.match(warnFailZero.stdout, /"maxWarnings": 0/)
    assert.match(warnFailZero.stdout, /"warningGateExceeded": true/)
    assert.equal(JSON.parse(readFileSync(join(dir, '.out/report.json'), 'utf8')).outcome, 'failed')
    assert.match(readFileSync(join(dir, '.out/report.md'), 'utf8'), /- \*\*Outcome\*\*: `failed`/)

    const warnPassOne = await runCaptured(mkCfg([warningHazard]), ['--runtime', '--max-warnings=1', '--skip-self-tests'])
    assert.equal(warnPassOne.exitCode, 0)
    assert.match(warnPassOne.stdout, /"outcome": "passed"/)
    assert.match(warnPassOne.stdout, /"warningGateExceeded": false/)

    for (const badArgs of [['--max-warnings'], ['--max-warnings='], ['--max-warnings', '-1'], ['--max-warnings', '1.5'], ['--max-warnings', 'abc'], ['--max-warnings', '--static-only'], ['--max-warnings', '0', '--max-warnings', 'bad']]) {
      const bad = await runCaptured(mkCfg([]), ['--static-only', '--skip-self-tests', ...badArgs])
      assert.equal(bad.exitCode, 1, `expected exit 1 for ${badArgs.join(' ')}`)
      assert.match(JSON.parse(readFileSync(join(dir, '.out/failure.json'), 'utf8')).error, /Invalid --max-warnings value/)
    }

    assert.deepEqual(formatHazardBreakdown({
      runtimeHazards: [
        { ruleId: 'runtime-loaf-forced-layout-stall', severity: 'warning', scenario: 'sheet_open_50kb', frameDurationMs: 170, forcedStyleAndLayoutMs: 54.9, warnThresholdMs: 50, errorThresholdMs: 55, topScript: { sourceFunctionName: 'flushLayout', sourceURL: '/chunks/sheet.js' } },
        { ruleId: 'runtime-cls-layout-shift', severity: 'error', scenario: 'heavy_turn', clsScore: 0.01, reason: 'CLS 0.01 > 0 (expected 0; shiftedNodes=3)' },
      ],
      staticHazards: [{ ruleId: 'css-root-has-selector', severity: 'error', file: 'ui/styles/globals.css', line: 12, reason: 'root has' }],
    }), [
      '[ERROR] runtime-cls-layout-shift (heavy_turn): CLS 0.01 > 0 (expected 0; shiftedNodes=3)',
      '[ERROR] css-root-has-selector (ui/styles/globals.css:12): root has',
      '[WARNING] runtime-loaf-forced-layout-stall (sheet_open_50kb): 54.9ms (warn>50ms, err>55ms) | frame=flushLayout @ /chunks/sheet.js',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
