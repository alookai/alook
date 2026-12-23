import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import ts from 'typescript'
import { DEFAULT_OVERLAY_SYMBOL_PATTERN } from '../config.mjs'
import { isProductionUiSourceFile } from './source.mjs'

function isProductionSurfaceFile(relPath) {
  return (
    isProductionUiSourceFile(relPath) &&
    !/\.preview\.[cm]?[jt]sx?$/i.test(relPath)
  )
}

function walkFiles(root, roots) {
  const results = []
  function walk(dir) {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, entry.name)
      const rel = relative(root, full).replaceAll('\\', '/')
      if (!isProductionSurfaceFile(rel)) continue
      if (entry.isDirectory()) walk(full)
      else if (/\.[cm]?[jt]sx?$/.test(entry.name)) results.push(rel)
    }
  }
  for (const r of roots) walk(resolve(root, r))
  return [...new Set(results)].sort()
}

function normalizeDirectOverlayModules(input) {
  if (!input) return new Map()
  if (input instanceof Map) return input
  if (Array.isArray(input)) return new Map(input)
  if (typeof input === 'object') return new Map(Object.entries(input))
  return new Map()
}

function classifyOverlayModule(specifier, directOverlayModules, wrapperModuleRules) {
  if (directOverlayModules.has(specifier)) {
    return directOverlayModules.get(specifier)
  }
  for (const rule of wrapperModuleRules) {
    if (rule.pattern.test(specifier)) return rule.kind
  }
  return null
}

function scriptKindFor(filePath) {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX
  if (filePath.endsWith('.js') || filePath.endsWith('.mjs')) return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
}

export function inspectOverlayFile(relPath, content, options = {}) {
  const directOverlayModules = normalizeDirectOverlayModules(options.directOverlayModules)
  const wrapperModuleRules = options.wrapperModuleRules ?? []
  const overlaySymbolPattern = options.overlaySymbolPattern ?? DEFAULT_OVERLAY_SYMBOL_PATTERN
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const importedBindings = new Map()

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const clause = stmt.importClause
    if (!clause || clause.isTypeOnly) continue

    const kind = classifyOverlayModule(stmt.moduleSpecifier.text, directOverlayModules, wrapperModuleRules)
    if (!kind) continue

    if (clause.name) {
      importedBindings.set(clause.name.text, kind)
    }
    const named = clause.namedBindings
    if (named && ts.isNamespaceImport(named)) {
      importedBindings.set(named.name.text, kind)
    } else if (named && ts.isNamedImports(named)) {
      for (const el of named.elements) {
        if (el.isTypeOnly) continue
        const exported = (el.propertyName ?? el.name).text
        if (overlaySymbolPattern.test(exported)) {
          importedBindings.set(el.name.text, kind)
        }
      }
    }
  }

  if (importedBindings.size === 0) return null

  const primitives = new Set()
  let firstLine = null

  function visit(node) {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tagText = node.tagName.getText(sf)
      const rootName = tagText.split('.')[0]
      if (importedBindings.has(rootName)) {
        primitives.add(importedBindings.get(rootName))
        const line = lineOf(sf, node)
        if (firstLine === null || line < firstLine) firstLine = line
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  if (primitives.size === 0) return null

  return {
    id: `overlay:${relPath}`,
    kind: 'overlay',
    file: relPath,
    line: firstLine ?? 1,
    primitives: [...primitives].sort(),
  }
}

function stripTrailingSlashes(value) {
  let end = value.length
  while (end > 0 && value[end - 1] === '/') end -= 1
  return end === value.length ? value : value.slice(0, end)
}

export function normalizeAppPageRoute(relPath, appRouterRoot) {
  if (!appRouterRoot) return null
  const normalizedRoot = stripTrailingSlashes(appRouterRoot)
  const prefix = `${normalizedRoot}/`
  if (!relPath.startsWith(prefix)) return null
  if (!/\/page\.[cm]?[jt]sx?$/.test(relPath) && !new RegExp(`^${normalizedRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/page\\.[cm]?[jt]sx?$`).test(relPath)) {
    return null
  }
  const inside = relPath.slice(prefix.length).replace(/\/?page\.[cm]?[jt]sx?$/, '')
  const segments = inside
    .split('/')
    .filter(Boolean)
    .filter(seg => !/^\([^)]+\)$/.test(seg))
  return `/${segments.join('/')}`
}

export function extractModuleRoutes(content, options = {}) {
  const filePath = options.filePath ?? ''
  const routeModuleTypeName = options.routeModuleTypeName ?? null
  if (!routeModuleTypeName) return []
  const ignored = new Set(options.ignoredRouteModules ?? ['unknown'])
  const sf = ts.createSourceFile(filePath || 'routes.ts', content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const routes = []

  function visit(node) {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === routeModuleTypeName) {
      const collect = typeNode => {
        if (ts.isUnionTypeNode(typeNode)) {
          for (const member of typeNode.types) collect(member)
        } else if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
          const name = typeNode.literal.text
          if (!ignored.has(name)) {
            routes.push({
              id: `route-module:${name}`,
              kind: 'route-module',
              file: filePath,
              line: lineOf(sf, typeNode),
              routeName: name,
            })
          }
        }
      }
      collect(node.type)
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)

  return routes.sort((a, b) => a.id.localeCompare(b.id))
}

export function discoverInteractiveSurfaces(root, options = {}) {
  const {
    override = null,
    overlayRoots = [],
    appRouterRoot = null,
    routePrefix = null,
    ignoredRoutePaths = [],
    routeModuleFile = null,
    routeModuleTypeName = null,
    ignoredRouteModules = ['unknown'],
    directOverlayModules = new Map(),
    wrapperModuleRules = [],
    overlaySymbolPattern = DEFAULT_OVERLAY_SYMBOL_PATTERN,
  } = options

  const overlayCandidates = override
    ? Object.keys(override)
        .filter(rel =>
          overlayRoots.some(r => rel === r || rel.startsWith(`${r}/`)) &&
          isProductionSurfaceFile(rel) &&
          /\.[cm]?[jt]sx?$/.test(rel),
        )
        .sort()
    : walkFiles(root, overlayRoots)

  const overlays = []
  for (const relPath of overlayCandidates) {
    const content = override ? override[relPath] : readFileSync(resolve(root, relPath), 'utf8')
    const found = inspectOverlayFile(relPath, content, {
      directOverlayModules,
      wrapperModuleRules,
      overlaySymbolPattern,
    })
    if (found) overlays.push(found)
  }

  const normalizedAppRoot = appRouterRoot ? stripTrailingSlashes(appRouterRoot) : null
  const appPageCandidates = normalizedAppRoot
    ? (override
        ? Object.keys(override)
            .filter(rel => rel.startsWith(`${normalizedAppRoot}/`) && /\/page\.[cm]?[jt]sx?$/.test(rel) && isProductionSurfaceFile(rel))
            .sort()
        : walkFiles(root, [normalizedAppRoot]).filter(rel => /\/page\.[cm]?[jt]sx?$/.test(rel)))
    : []

  const ignoredRouteSet = new Set(ignoredRoutePaths)
  const routePages = []
  for (const relPath of appPageCandidates) {
    const routePath = normalizeAppPageRoute(relPath, normalizedAppRoot)
    if (!routePath) continue
    if (routePrefix && routePath !== routePrefix && !routePath.startsWith(`${routePrefix}/`)) continue
    if (ignoredRouteSet.has(routePath)) continue
    routePages.push({
      id: `route-page:${relPath}`,
      kind: 'route-page',
      file: relPath,
      line: 1,
      routePath,
    })
  }

  let routeModules = []
  if (routeModuleFile && routeModuleTypeName) {
    if (override) {
      if (typeof override[routeModuleFile] === 'string') {
        routeModules = extractModuleRoutes(override[routeModuleFile], {
          filePath: routeModuleFile,
          routeModuleTypeName,
          ignoredRouteModules,
        })
      }
    } else {
      const fullRouteFile = resolve(root, routeModuleFile)
      if (existsSync(fullRouteFile)) {
        routeModules = extractModuleRoutes(readFileSync(fullRouteFile, 'utf8'), {
          filePath: routeModuleFile,
          routeModuleTypeName,
          ignoredRouteModules,
        })
      }
    }
  }

  const surfaces = [...overlays, ...routePages, ...routeModules].sort((a, b) => a.id.localeCompare(b.id))

  return {
    filesScanned: overlayCandidates.length + appPageCandidates.length + (routeModules.length > 0 ? 1 : 0),
    overlays,
    routePages,
    routeModules,
    surfaces,
  }
}

export function loadSurfaceCoverageManifest(manifestPath) {
  if (!manifestPath) {
    throw new Error('loadSurfaceCoverageManifest requires a manifestPath')
  }
  return JSON.parse(readFileSync(manifestPath, 'utf8'))
}

function loadProbeSourceCorpus(root, probeSourceRoots = [], probeSourceOverride = null) {
  if (probeSourceOverride) {
    return Object.entries(probeSourceOverride).map(([file, content]) => ({ file, content }))
  }
  const files = []
  const collect = target => {
    if (!existsSync(target)) return
    const st = statSync(target)
    if (st.isFile()) {
      files.push(target)
      return
    }
    if (!st.isDirectory()) return
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      const full = resolve(target, entry.name)
      if (entry.isDirectory()) collect(full)
      else if (entry.isFile() && /\.[cm]?[jt]s$/.test(entry.name) && !/\.(?:test|spec)\.[cm]?[jt]s$/.test(entry.name)) {
        files.push(full)
      }
    }
  }
  for (const rel of probeSourceRoots) collect(resolve(root, rel))
  return [...new Set(files)].sort().map(abs => ({
    file: relative(root, abs).replaceAll('\\', '/'),
    content: readFileSync(abs, 'utf8'),
  }))
}

export function analyzeSurfaceCoverage(root, options = {}) {
  const {
    manifest = null,
    manifestPath = null,
    manifestDisplayPath = 'surface-coverage-manifest.json',
    runtimeProbeDisplayPath = 'runtime-probe.mjs',
    probeSourceRoots = [],
    probeSourceOverride = null,
    legacyBacklogHardCeiling = 0,
    primitiveWrapperHardCeiling = 0,
    unexercisedOverlayBacklogHardCeiling = null,
    declaredRuntimeSurfaces = [],
    coveredRuntimeSurfaces = null,
    routeModuleTypeName = null,
  } = options

  const activeManifest = manifest ?? loadSurfaceCoverageManifest(manifestPath)
  const discovered = discoverInteractiveSurfaces(root, options)
  const discoveredById = new Map(discovered.surfaces.map(s => [s.id, s]))
  const declaredSet = new Set(declaredRuntimeSurfaces)
  const coveredSet = coveredRuntimeSurfaces ? new Set(coveredRuntimeSurfaces) : null

  const runtimeMapped = activeManifest.runtimeMapped ?? {}
  const primitiveWrappers = activeManifest.primitiveWrappers ?? {}
  const legacyBacklog = activeManifest.legacyBacklog ?? {}
  const runtimeOverlaySelectors = activeManifest.runtimeOverlaySelectors ?? {}
  const unexercisedOverlayBacklog = activeManifest.unexercisedOverlayBacklog ?? {}
  const maxLegacyBacklogCount = Number(activeManifest.maxLegacyBacklogCount ?? 0)
  const maxPrimitiveWrapperCount = Number(
    activeManifest.maxPrimitiveWrapperCount ?? primitiveWrapperHardCeiling,
  )
  const effectiveLegacyCeiling = Math.min(maxLegacyBacklogCount, legacyBacklogHardCeiling)
  const effectiveWrapperCeiling = Math.min(maxPrimitiveWrapperCount, primitiveWrapperHardCeiling)
  const enforceOverlayProbeSelectors =
    unexercisedOverlayBacklogHardCeiling !== null
    || probeSourceRoots.length > 0
    || probeSourceOverride !== null
    || Object.hasOwn(activeManifest, 'runtimeOverlaySelectors')
    || Object.hasOwn(activeManifest, 'unexercisedOverlayBacklog')
  const overlayBacklogHardCeiling =
    unexercisedOverlayBacklogHardCeiling !== null
      ? Number(unexercisedOverlayBacklogHardCeiling)
      : Number(activeManifest.maxUnexercisedOverlayBacklogCount ?? 0)
  const maxUnexercisedOverlayBacklogCount = Number(
    activeManifest.maxUnexercisedOverlayBacklogCount ?? overlayBacklogHardCeiling,
  )
  const effectiveUnexercisedOverlayCeiling = Math.min(
    maxUnexercisedOverlayBacklogCount,
    overlayBacklogHardCeiling,
  )

  const hazards = []
  const uncovered = []
  const stale = []
  const unexercised = []
  const phantomOverlays = []

  const allManifestIds = new Map()
  const recordSection = (section, ids) => {
    for (const id of ids) {
      if (allManifestIds.has(id)) {
        hazards.push({
          ruleId: 'ts-duplicate-surface-manifest-entry',
          category: 'surface-coverage',
          severity: 'error',
          file: manifestDisplayPath,
          line: 1,
          target: id,
          reason: `Surface "${id}" is listed in both "${allManifestIds.get(id)}" and "${section}" in ${manifestDisplayPath}.`,
        })
      } else {
        allManifestIds.set(id, section)
      }
    }
  }

  recordSection('runtimeMapped', Object.keys(runtimeMapped))
  recordSection('primitiveWrappers', Object.keys(primitiveWrappers))
  recordSection('legacyBacklog', Object.keys(legacyBacklog))

  const legacyCount = Object.keys(legacyBacklog).length
  if (maxLegacyBacklogCount > legacyBacklogHardCeiling || legacyCount > effectiveLegacyCeiling) {
    hazards.push({
      ruleId: 'ts-legacy-surface-backlog-growth',
      category: 'surface-coverage',
      severity: 'error',
      file: manifestDisplayPath,
      line: 1,
      target: `${legacyCount} > ${effectiveLegacyCeiling}`,
      reason: `legacyBacklog (${legacyCount}, declared cap ${maxLegacyBacklogCount}) exceeds the frozen ceiling of ${effectiveLegacyCeiling}. New interactive surfaces must add a real runtime CDP probe in ${runtimeProbeDisplayPath} and map under runtimeMapped.`,
    })
  }

  const wrapperCount = Object.keys(primitiveWrappers).length
  if (maxPrimitiveWrapperCount > primitiveWrapperHardCeiling || wrapperCount > effectiveWrapperCeiling) {
    hazards.push({
      ruleId: 'ts-primitive-wrapper-growth',
      category: 'surface-coverage',
      severity: 'error',
      file: manifestDisplayPath,
      line: 1,
      target: `${wrapperCount} > ${effectiveWrapperCeiling}`,
      reason: `primitiveWrappers (${wrapperCount}, declared cap ${maxPrimitiveWrapperCount}) exceeds the frozen ceiling of ${effectiveWrapperCeiling}. Do not classify feature surfaces as primitive wrappers; bind them to a real runtime CDP probe under runtimeMapped.`,
    })
  }

  for (const [id, section] of allManifestIds) {
    if (!discoveredById.has(id)) {
      stale.push({ id, section })
      hazards.push({
        ruleId: 'ts-stale-surface-manifest-entry',
        category: 'surface-coverage',
        severity: 'error',
        file: manifestDisplayPath,
        line: 1,
        target: id,
        reason: `Manifest entry "${id}" (${section}) no longer matches any AST-discovered interactive surface; remove the stale entry (and tighten maxLegacyBacklogCount if removing from legacyBacklog).`,
      })
    }
  }

  for (const [id, probes] of Object.entries(runtimeMapped)) {
    if (!Array.isArray(probes) || probes.length === 0) {
      hazards.push({
        ruleId: 'ts-invalid-surface-probe-mapping',
        category: 'surface-coverage',
        severity: 'error',
        file: manifestDisplayPath,
        line: 1,
        target: id,
        reason: `runtimeMapped surface "${id}" must map to at least one declared runtime CDP probe.`,
      })
      continue
    }
    for (const probe of probes) {
      if (declaredSet.size > 0 && !declaredSet.has(probe)) {
        hazards.push({
          ruleId: 'ts-invalid-surface-probe-mapping',
          category: 'surface-coverage',
          severity: 'error',
          file: manifestDisplayPath,
          line: 1,
          target: `${id} -> ${probe}`,
          reason: `runtimeMapped surface "${id}" references undeclared runtime CDP probe "${probe}". Add it to declared runtime surfaces and execute it in ${runtimeProbeDisplayPath}.`,
        })
      } else if (coveredSet && !coveredSet.has(probe)) {
        unexercised.push({ id, probe })
        hazards.push({
          ruleId: 'runtime-mapped-surface-not-exercised',
          category: 'surface-coverage',
          severity: 'error',
          file: discoveredById.get(id)?.file ?? runtimeProbeDisplayPath,
          line: discoveredById.get(id)?.line ?? 1,
          target: `${id} -> ${probe}`,
          reason: `AST-discovered surface "${id}" maps to runtime probe "${probe}", which did not execute during the live CDP run.`,
        })
      }
    }
  }

  const routeModuleLabel = routeModuleTypeName || 'route-module'
  for (const surface of discovered.surfaces) {
    if (!allManifestIds.has(surface.id)) {
      uncovered.push(surface)
      const detail = surface.kind === 'overlay'
        ? `(${surface.primitives.join(', ')})`
        : surface.kind === 'route-page'
          ? `(route ${surface.routePath})`
          : `(${routeModuleLabel} "${surface.routeName}")`
      hazards.push({
        ruleId: 'ts-uncovered-interactive-surface',
        category: 'surface-coverage',
        severity: 'error',
        file: surface.file,
        line: surface.line,
        target: surface.id,
        reason: `New interactive surface "${surface.id}" ${detail} is not covered by any runtime CDP perf probe. Add a runtime CDP scenario in ${runtimeProbeDisplayPath} and bind it under runtimeMapped in ${manifestDisplayPath}.`,
      })
    }
  }

  if (enforceOverlayProbeSelectors) {
    const unexercisedOverlayCount = Object.keys(unexercisedOverlayBacklog).length
    if (
      maxUnexercisedOverlayBacklogCount > overlayBacklogHardCeiling
      || unexercisedOverlayCount > effectiveUnexercisedOverlayCeiling
    ) {
      hazards.push({
        ruleId: 'ts-unexercised-overlay-backlog-growth',
        category: 'surface-coverage',
        severity: 'error',
        file: manifestDisplayPath,
        line: 1,
        target: `${unexercisedOverlayCount} > ${effectiveUnexercisedOverlayCeiling}`,
        reason: `unexercisedOverlayBacklog (${unexercisedOverlayCount}, declared cap ${maxUnexercisedOverlayBacklogCount}) exceeds the frozen ceiling of ${effectiveUnexercisedOverlayCeiling}. New runtimeMapped overlays must exercise a real selector in ${runtimeProbeDisplayPath} and declare it in runtimeOverlaySelectors.`,
      })
    }

    for (const id of Object.keys(runtimeOverlaySelectors)) {
      if (Object.hasOwn(unexercisedOverlayBacklog, id)) {
        hazards.push({
          ruleId: 'ts-duplicate-surface-manifest-entry',
          category: 'surface-coverage',
          severity: 'error',
          file: manifestDisplayPath,
          line: 1,
          target: id,
          reason: `Overlay "${id}" is listed in both "runtimeOverlaySelectors" and "unexercisedOverlayBacklog" in ${manifestDisplayPath}.`,
        })
      }
      if (!id.startsWith('overlay:') || !Object.hasOwn(runtimeMapped, id)) {
        stale.push({ id, section: 'runtimeOverlaySelectors' })
        hazards.push({
          ruleId: 'ts-stale-surface-manifest-entry',
          category: 'surface-coverage',
          severity: 'error',
          file: manifestDisplayPath,
          line: 1,
          target: id,
          reason: `runtimeOverlaySelectors entry "${id}" does not match an overlay:* entry in runtimeMapped; remove the stale entry.`,
        })
      }
    }

    for (const id of Object.keys(unexercisedOverlayBacklog)) {
      if (!id.startsWith('overlay:') || !Object.hasOwn(runtimeMapped, id)) {
        stale.push({ id, section: 'unexercisedOverlayBacklog' })
        hazards.push({
          ruleId: 'ts-stale-surface-manifest-entry',
          category: 'surface-coverage',
          severity: 'error',
          file: manifestDisplayPath,
          line: 1,
          target: id,
          reason: `unexercisedOverlayBacklog entry "${id}" does not match an overlay:* entry in runtimeMapped; remove the stale entry and tighten maxUnexercisedOverlayBacklogCount.`,
        })
      }
    }

    const probeCorpus = loadProbeSourceCorpus(root, probeSourceRoots, probeSourceOverride)
    for (const id of Object.keys(runtimeMapped)) {
      if (!id.startsWith('overlay:') || Object.hasOwn(unexercisedOverlayBacklog, id)) continue
      const rawSelectors = runtimeOverlaySelectors[id]
      const selectors = typeof rawSelectors === 'string'
        ? [rawSelectors]
        : Array.isArray(rawSelectors)
          ? rawSelectors
          : []
      const validSelectors = selectors.filter(s => typeof s === 'string' && s.trim().length > 0)
      if (validSelectors.length === 0) {
        phantomOverlays.push({ id, reason: 'missing-selector' })
        hazards.push({
          ruleId: 'ts-phantom-runtime-mapped-overlay',
          category: 'surface-coverage',
          severity: 'error',
          file: discoveredById.get(id)?.file ?? manifestDisplayPath,
          line: discoveredById.get(id)?.line ?? 1,
          target: id,
          reason: `runtimeMapped overlay "${id}" has no probe selector in runtimeOverlaySelectors. Exercise the overlay in ${runtimeProbeDisplayPath} and declare its probe selector under runtimeOverlaySelectors.`,
        })
        continue
      }
      if (probeCorpus.length > 0) {
        const missingSelectors = validSelectors.filter(
          sel => !probeCorpus.some(entry => entry.content.includes(sel)),
        )
        if (missingSelectors.length > 0) {
          phantomOverlays.push({ id, missingSelectors })
          hazards.push({
            ruleId: 'ts-phantom-runtime-mapped-overlay',
            category: 'surface-coverage',
            severity: 'error',
            file: manifestDisplayPath,
            line: 1,
            target: `${id} -> ${missingSelectors.join(', ')}`,
            reason: `runtimeOverlaySelectors for "${id}" references selector(s) not found in runtime probe sources (${missingSelectors.join(', ')}). Exercise the overlay in ${runtimeProbeDisplayPath} instead of declaring an unverified mapping.`,
          })
        }
      }
    }
  }

  const runtimeMappedDiscovered = discovered.surfaces.filter(s => Object.hasOwn(runtimeMapped, s.id)).length
  const primitiveWrapperDiscovered = discovered.surfaces.filter(s => Object.hasOwn(primitiveWrappers, s.id)).length
  const legacyBacklogDiscovered = discovered.surfaces.filter(s => Object.hasOwn(legacyBacklog, s.id)).length
  const runtimeVerifiedOverlaysDiscovered = discovered.overlays.filter(
    s => Object.hasOwn(runtimeMapped, s.id) && Object.hasOwn(runtimeOverlaySelectors, s.id),
  ).length
  const unexercisedOverlayBacklogDiscovered = discovered.overlays.filter(
    s => Object.hasOwn(runtimeMapped, s.id) && Object.hasOwn(unexercisedOverlayBacklog, s.id),
  ).length

  return {
    discovered,
    hazards,
    uncovered,
    stale,
    unexercised,
    phantomOverlays,
    summary: {
      totalDiscovered: discovered.surfaces.length,
      overlaysDiscovered: discovered.overlays.length,
      routePagesDiscovered: discovered.routePages.length,
      routeModulesDiscovered: discovered.routeModules.length,
      runtimeMapped: runtimeMappedDiscovered,
      runtimeVerifiedOverlays: runtimeVerifiedOverlaysDiscovered,
      unexercisedOverlayBacklog: unexercisedOverlayBacklogDiscovered,
      primitiveWrappers: primitiveWrapperDiscovered,
      legacyBacklog: legacyBacklogDiscovered,
      maxLegacyBacklogCount,
      uncoveredCount: uncovered.length,
      staleCount: stale.length,
      unexercisedCount: unexercised.length,
      phantomOverlayCount: phantomOverlays.length,
    },
  }
}
