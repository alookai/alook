export {
  DEFAULT_OVERLAY_SYMBOL_PATTERN,
  DEFAULT_SKIPPED_DIR_PATTERN,
  defineUiPerfCheckConfig,
  walkMatchingFiles,
} from './config.mjs'

export {
  analyzeCssContent,
  analyzeCssTree,
  discoverCssFiles,
  extractTransitionProperties,
  isProductionCssFile,
  NON_COMPOSITED_TRANSITION_PROPERTIES,
  parseCss,
} from './analyzers/css.mjs'

export {
  analyzeSourceContent,
  analyzeSourceTree,
  discoverUiSourceFiles,
  isProductionUiSourceFile,
} from './analyzers/source.mjs'

export {
  analyzeSurfaceCoverage,
  discoverInteractiveSurfaces,
  extractModuleRoutes,
  inspectOverlayFile,
  loadSurfaceCoverageManifest,
  normalizeAppPageRoute,
} from './analyzers/surface-inventory.mjs'

export {
  analyzeScenarioTrace,
  DEFAULT_FORCED_REFLOW_LOOP_MIN_COUNT,
  DEFAULT_FORCED_REFLOW_LOOP_WINDOW_MS,
  DEFAULT_SWITCH_TIMER_FIRE_STORM_MAX,
  isTimingOnlyFailure,
  LOAF_FORCED_LAYOUT_ERROR_MS,
  LOAF_FORCED_LAYOUT_WARN_MS,
  LOAF_INP_ERROR_MS,
  LOAF_INP_WARN_MS,
  selectMedianTimingAnalysis,
  selectMedianTimingIndex,
  TIMING_JITTER_BUFFER_RATIO,
  TIMING_ONLY_HAZARD_RULES,
} from './analyzers/trace.mjs'

export {
  analyzeBootApis,
  analyzeBootBundle,
  analyzeListScaling,
  analyzeLiveCssom,
  analyzeNavigationLeak,
  analyzeResizeGeometry,
  analyzeSidebarDragGeometry,
} from './analyzers/runtime-invariants.mjs'

export {
  assertLocalUrl,
  collectBootJsChunks,
  collectLiveCssomSnapshot,
  DEFAULT_LIVE_ROOT_HAS_PATTERN,
  drainPerfBuffers,
  installPerfObservers,
  resetPerfBuffers,
  runSingleCdpTrace,
  sampleCdpMetrics,
  settleFrames,
  withCdpTrace,
} from './harness/cdp.mjs'

export {
  buildReport,
  formatHazardBreakdown,
  markdownReport,
} from './harness/report.mjs'

export {
  discoverSelfTests,
  runUiPerfCheck,
} from './harness/runner.mjs'
