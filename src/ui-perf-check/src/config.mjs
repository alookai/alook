import { existsSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'

export const DEFAULT_SKIPPED_DIR_PATTERN = /(?:^|\/)(?:node_modules|dist|\.git)(?:\/|$)/
export const DEFAULT_OVERLAY_SYMBOL_PATTERN = /^(?:Dialog|AlertDialog|Drawer|Popover|Sheet)/

export function walkMatchingFiles(root, relativeDirectory, filter = () => true) {
  const start = resolve(root, relativeDirectory)
  if (!existsSync(start)) return []
  const collected = []
  function visit(directory) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const fullPath = resolve(directory, entry.name)
      const relPath = relative(root, fullPath).replaceAll('\\', '/')
      if (entry.isDirectory()) {
        if (DEFAULT_SKIPPED_DIR_PATTERN.test(relPath)) continue
        visit(fullPath)
      } else if (filter(relPath, entry.name)) {
        collected.push(relPath)
      }
    }
  }
  visit(start)
  return collected.sort()
}

function normalizeMap(input) {
  if (!input) return new Map()
  if (input instanceof Map) return new Map(input)
  if (Array.isArray(input)) return new Map(input)
  if (typeof input === 'object') return new Map(Object.entries(input))
  return new Map()
}

function normalizeSet(input) {
  if (!input) return new Set()
  if (input instanceof Set) return new Set(input)
  if (Array.isArray(input)) return new Set(input)
  return new Set()
}

export function defineUiPerfCheckConfig(config) {
  if (!config || typeof config !== 'object') {
    throw new Error('defineUiPerfCheckConfig requires a configuration object')
  }
  if (!config.root || typeof config.root !== 'string') {
    throw new Error('ui-perf-check config requires a root directory path')
  }

  const root = resolve(config.root)
  const css = {
    roots: [...(config.css?.roots ?? [])],
    extraRootHasSelectors: [...(config.css?.extraRootHasSelectors ?? [])],
    hotListSelectorPatterns: [...(config.css?.hotListSelectorPatterns ?? [])],
    scrollListCardFilePatterns: [...(config.css?.scrollListCardFilePatterns ?? [])],
    listRowSelectorPatterns: [...(config.css?.listRowSelectorPatterns ?? [])],
    hotListLabel: config.css?.hotListLabel ?? 'hot virtualized list rows',
    legacyNonCompositedKeyframes: [...(config.css?.legacyNonCompositedKeyframes ?? [])],
    legacyNonCompositedTransitions: [...(config.css?.legacyNonCompositedTransitions ?? [])],
  }
  const source = {
    roots: [...(config.source?.roots ?? [])],
    extraRootContainerRefs: [...(config.source?.extraRootContainerRefs ?? [])],
    listRowFilePatterns: [...(config.source?.listRowFilePatterns ?? [])],
    scrollListCardFilePatterns: [
      ...(config.source?.scrollListCardFilePatterns ?? config.css?.scrollListCardFilePatterns ?? []),
    ],
    legacyNonCompositedTransitionClasses: [...(config.source?.legacyNonCompositedTransitionClasses ?? [])],
  }
  const surfaceInventory = {
    overlayRoots: [...(config.surfaceInventory?.overlayRoots ?? [])],
    appRouterRoot: config.surfaceInventory?.appRouterRoot ?? null,
    routePrefix: config.surfaceInventory?.routePrefix ?? null,
    ignoredRoutePaths: [...(config.surfaceInventory?.ignoredRoutePaths ?? [])],
    routeModuleFile: config.surfaceInventory?.routeModuleFile ?? null,
    routeModuleTypeName: config.surfaceInventory?.routeModuleTypeName ?? null,
    ignoredRouteModules: [...(config.surfaceInventory?.ignoredRouteModules ?? ['unknown'])],
    directOverlayModules: normalizeMap(config.surfaceInventory?.directOverlayModules),
    wrapperModuleRules: [...(config.surfaceInventory?.wrapperModuleRules ?? [])],
    overlaySymbolPattern: config.surfaceInventory?.overlaySymbolPattern ?? DEFAULT_OVERLAY_SYMBOL_PATTERN,
    manifestPath: config.surfaceInventory?.manifestPath ?? null,
    manifestDisplayPath: config.surfaceInventory?.manifestDisplayPath ?? 'surface-coverage-manifest.json',
    runtimeProbeDisplayPath: config.surfaceInventory?.runtimeProbeDisplayPath ?? 'runtime-probe.mjs',
    probeSourceRoots: [...(config.surfaceInventory?.probeSourceRoots ?? [])],
    legacyBacklogHardCeiling: Number(config.surfaceInventory?.legacyBacklogHardCeiling ?? 0),
    primitiveWrapperHardCeiling: Number(config.surfaceInventory?.primitiveWrapperHardCeiling ?? 0),
    unexercisedOverlayBacklogHardCeiling:
      config.surfaceInventory?.unexercisedOverlayBacklogHardCeiling != null
        ? Number(config.surfaceInventory.unexercisedOverlayBacklogHardCeiling)
        : null,
  }
  const trace = {
    localO1Scenarios: normalizeSet(config.trace?.localO1Scenarios),
    styleRecalcBlastBudgets: normalizeMap(config.trace?.styleRecalcBlastBudgets),
    zeroFullLayoutScenarios: normalizeSet(config.trace?.zeroFullLayoutScenarios),
    switchScenarios: normalizeSet(config.trace?.switchScenarios),
    forcedReflowLoopScenarios: normalizeSet(config.trace?.forcedReflowLoopScenarios),
    forcedReflowLoopMinCount: Number(config.trace?.forcedReflowLoopMinCount ?? 6),
    forcedReflowLoopWindowMs: Number(config.trace?.forcedReflowLoopWindowMs ?? 50),
    forcedLayoutTotalMaxMs:
      config.trace?.forcedLayoutTotalMaxMs != null ? Number(config.trace.forcedLayoutTotalMaxMs) : null,
    forcedLayoutTotalBudgets: normalizeMap(config.trace?.forcedLayoutTotalBudgets),
    loafForcedLayoutBudgets: normalizeMap(config.trace?.loafForcedLayoutBudgets),
    loafInpBudgets: normalizeMap(config.trace?.loafInpBudgets),
    switchLoafInpWarnMs:
      config.trace?.switchLoafInpWarnMs != null ? Number(config.trace.switchLoafInpWarnMs) : null,
    switchLoafInpErrorMs:
      config.trace?.switchLoafInpErrorMs != null ? Number(config.trace.switchLoafInpErrorMs) : null,
    switchTimerFireStormMax: Number(config.trace?.switchTimerFireStormMax ?? 100),
  }
  const companionLabel = config.report?.companionLabel ?? config.runtime?.companionLabel ?? 'companion panel'
  const runtime = {
    run: config.runtime?.run ?? null,
    companionLabel,
    postSwitchLabel: config.runtime?.postSwitchLabel ?? 'switch',
    bootBundle: config.runtime?.bootBundle ?? null,
    bootApis: config.runtime?.bootApis ?? null,
    leakBudget: config.runtime?.leakBudget ?? null,
    liveCssom: {
      rootHasPattern: config.runtime?.liveCssom?.rootHasPattern ?? null,
      unrelatedContainerPattern: config.runtime?.liveCssom?.unrelatedContainerPattern ?? null,
    },
  }
  const report = {
    limitations: config.report?.limitations ? [...config.report.limitations] : null,
    companionLabel,
    postDragSwitchLabel: config.report?.postDragSwitchLabel ?? 'route-switch',
    bootBundleHeading: config.report?.bootBundleHeading ?? null,
    bootApisHeading: config.report?.bootApisHeading ?? null,
    bootApisLabel: config.report?.bootApisLabel ?? null,
    getBootBundle: config.report?.getBootBundle ?? null,
    getBootApis: config.report?.getBootApis ?? null,
    surfaceInventoryLabels: config.report?.surfaceInventoryLabels ?? null,
    extraRuntimeHazards: config.report?.extraRuntimeHazards ?? null,
    extraRuntimeSections: config.report?.extraRuntimeSections ?? null,
    usage: config.report?.usage ?? null,
  }

  return {
    root,
    outputDir: config.outputDir ?? '.ci/ui-perf-check',
    selfTestDirs: [...(config.selfTestDirs ?? [])],
    declaredSurfaces: [...(config.declaredSurfaces ?? [])],
    css,
    source,
    surfaceInventory,
    trace,
    runtime,
    report,
  }
}
