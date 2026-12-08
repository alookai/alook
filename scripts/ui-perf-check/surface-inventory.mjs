import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { isProductionUiSourceFile } from './source-analyzer.mjs'

export const COMMUNITY_OVERLAY_ROOTS = [
  'src/web/src/components/community',
  'src/web/src/app/c',
  'src/web/src/app/(public-community)/c',
]

export const APP_ROUTER_ROOT = 'src/web/src/app'
export const COMMUNITY_ROUTE_FILE = 'src/web/src/lib/community/navigation/community-route.ts'
export const DEFAULT_MANIFEST_PATH = fileURLToPath(
  new URL('./surface-coverage-manifest.json', import.meta.url),
)
export const LEGACY_BACKLOG_HARD_CEILING = 56
export const PRIMITIVE_WRAPPER_HARD_CEILING = 6

const DIRECT_OVERLAY_MODULES = new Map([
  ['@/components/ui/dialog', 'Dialog'],
  ['@base-ui/react/dialog', 'Dialog'],
  ['@/components/ui/alert-dialog', 'AlertDialog'],
  ['@base-ui/react/alert-dialog', 'AlertDialog'],
  ['@/components/ui/drawer', 'Drawer'],
  ['@base-ui/react/drawer', 'Drawer'],
  ['@/components/ui/swipe-container', 'Drawer'],
  ['@/components/ui/popover', 'Popover'],
  ['@base-ui/react/popover', 'Popover'],
  ['@/components/ui/sheet', 'Sheet'],
])

const WRAPPER_MODULE_RULES = [
  { pattern: /(?:^|\/)onboarding-surface$/, kind: 'Dialog' },
  { pattern: /(?:^|\/)create-dialog-shell$/, kind: 'Dialog' },
  { pattern: /(?:^|\/)community-sheet$/, kind: 'Sheet' },
  { pattern: /(?:^|\/)user-bar-popover$/, kind: 'Popover' },
  { pattern: /(?:^|\/)user-bar-extension-drawer$/, kind: 'Drawer' },
]

const OVERLAY_SYMBOL_PATTERN =
  /^(?:Dialog|AlertDialog|Drawer|Popover|Sheet|SwipePopup|CommunitySheet|CreateDialogShell|UserBarPopover|UserBarExtensionDrawer|OnboardingSurface)/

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

function classifyOverlayModule(specifier) {
  if (DIRECT_OVERLAY_MODULES.has(specifier)) {
    return DIRECT_OVERLAY_MODULES.get(specifier)
  }
  for (const rule of WRAPPER_MODULE_RULES) {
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

export function inspectOverlayFile(relPath, content) {
  const sf = ts.createSourceFile(relPath, content, ts.ScriptTarget.Latest, true, scriptKindFor(relPath))
  const importedBindings = new Map()

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue
    const clause = stmt.importClause
    if (!clause || clause.isTypeOnly) continue

    const kind = classifyOverlayModule(stmt.moduleSpecifier.text)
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
        if (OVERLAY_SYMBOL_PATTERN.test(exported)) {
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

export function normalizeAppPageRoute(relPath) {
  const prefix = `${APP_ROUTER_ROOT}/`
  if (!relPath.startsWith(prefix)) return null
  if (!/\/page\.[cm]?[jt]sx?$/.test(relPath) && relPath !== `${APP_ROUTER_ROOT}/page.tsx`) return null
  const inside = relPath.slice(prefix.length).replace(/\/?page\.[cm]?[jt]sx?$/, '')
  const segments = inside
    .split('/')
    .filter(Boolean)
    .filter(seg => !/^\([^)]+\)$/.test(seg))
  return `/${segments.join('/')}`
}

export function extractCommunityModuleRoutes(content, filePath = COMMUNITY_ROUTE_FILE) {
  const sf = ts.createSourceFile(filePath, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const routes = []

  function visit(node) {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === 'CommunityModuleRoute') {
      const collect = typeNode => {
        if (ts.isUnionTypeNode(typeNode)) {
          for (const member of typeNode.types) collect(member)
        } else if (ts.isLiteralTypeNode(typeNode) && ts.isStringLiteral(typeNode.literal)) {
          const name = typeNode.literal.text
          if (name !== 'unknown') {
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

export function discoverInteractiveSurfaces(root, override = null) {
  const overlayCandidates = override
    ? Object.keys(override)
        .filter(rel =>
          COMMUNITY_OVERLAY_ROOTS.some(r => rel === r || rel.startsWith(`${r}/`)) &&
          isProductionSurfaceFile(rel) &&
          /\.[cm]?[jt]sx?$/.test(rel),
        )
        .sort()
    : walkFiles(root, COMMUNITY_OVERLAY_ROOTS)

  const overlays = []
  for (const relPath of overlayCandidates) {
    const content = override ? override[relPath] : readFileSync(resolve(root, relPath), 'utf8')
    const found = inspectOverlayFile(relPath, content)
    if (found) overlays.push(found)
  }

  const appPageCandidates = override
    ? Object.keys(override)
        .filter(rel => rel.startsWith(`${APP_ROUTER_ROOT}/`) && /\/page\.[cm]?[jt]sx?$/.test(rel) && isProductionSurfaceFile(rel))
        .sort()
    : walkFiles(root, [APP_ROUTER_ROOT]).filter(rel => /\/page\.[cm]?[jt]sx?$/.test(rel))

  const routePages = []
  for (const relPath of appPageCandidates) {
    const routePath = normalizeAppPageRoute(relPath)
    if (!routePath) continue
    if (routePath !== '/c' && !routePath.startsWith('/c/')) continue
    if (routePath === '/c/[...path]') continue
    routePages.push({
      id: `route-page:${relPath}`,
      kind: 'route-page',
      file: relPath,
      line: 1,
      routePath,
    })
  }

  let routeModules = []
  if (override) {
    if (typeof override[COMMUNITY_ROUTE_FILE] === 'string') {
      routeModules = extractCommunityModuleRoutes(override[COMMUNITY_ROUTE_FILE], COMMUNITY_ROUTE_FILE)
    }
  } else {
    const fullRouteFile = resolve(root, COMMUNITY_ROUTE_FILE)
    if (existsSync(fullRouteFile)) {
      routeModules = extractCommunityModuleRoutes(readFileSync(fullRouteFile, 'utf8'), COMMUNITY_ROUTE_FILE)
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

export function loadSurfaceCoverageManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  return JSON.parse(readFileSync(manifestPath, 'utf8'))
}

export function analyzeSurfaceCoverage(
  root,
  {
    manifest = null,
    manifestPath = DEFAULT_MANIFEST_PATH,
    declaredRuntimeSurfaces = [],
    coveredRuntimeSurfaces = null,
    override = null,
  } = {},
) {
  const activeManifest = manifest ?? loadSurfaceCoverageManifest(manifestPath)
  const discovered = discoverInteractiveSurfaces(root, override)
  const discoveredById = new Map(discovered.surfaces.map(s => [s.id, s]))
  const declaredSet = new Set(declaredRuntimeSurfaces)
  const coveredSet = coveredRuntimeSurfaces ? new Set(coveredRuntimeSurfaces) : null

  const runtimeMapped = activeManifest.runtimeMapped ?? {}
  const primitiveWrappers = activeManifest.primitiveWrappers ?? {}
  const legacyBacklog = activeManifest.legacyBacklog ?? {}
  const maxLegacyBacklogCount = Number(activeManifest.maxLegacyBacklogCount ?? 0)
  const maxPrimitiveWrapperCount = Number(
    activeManifest.maxPrimitiveWrapperCount ?? PRIMITIVE_WRAPPER_HARD_CEILING,
  )
  const effectiveLegacyCeiling = Math.min(maxLegacyBacklogCount, LEGACY_BACKLOG_HARD_CEILING)
  const effectiveWrapperCeiling = Math.min(maxPrimitiveWrapperCount, PRIMITIVE_WRAPPER_HARD_CEILING)

  const hazards = []
  const uncovered = []
  const stale = []
  const unexercised = []

  const allManifestIds = new Map()
  const recordSection = (section, ids) => {
    for (const id of ids) {
      if (allManifestIds.has(id)) {
        hazards.push({
          ruleId: 'ts-duplicate-surface-manifest-entry',
          category: 'surface-coverage',
          severity: 'error',
          file: 'scripts/ui-perf-check/surface-coverage-manifest.json',
          line: 1,
          target: id,
          reason: `Surface "${id}" is listed in both "${allManifestIds.get(id)}" and "${section}" in surface-coverage-manifest.json.`,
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
  if (maxLegacyBacklogCount > LEGACY_BACKLOG_HARD_CEILING || legacyCount > effectiveLegacyCeiling) {
    hazards.push({
      ruleId: 'ts-legacy-surface-backlog-growth',
      category: 'surface-coverage',
      severity: 'error',
      file: 'scripts/ui-perf-check/surface-coverage-manifest.json',
      line: 1,
      target: `${legacyCount} > ${effectiveLegacyCeiling}`,
      reason: `legacyBacklog (${legacyCount}, declared cap ${maxLegacyBacklogCount}) exceeds the frozen ceiling of ${effectiveLegacyCeiling}. New interactive surfaces must add a real runtime CDP probe in scripts/ui-perf-check/runtime-probe.mjs and map under runtimeMapped.`,
    })
  }

  const wrapperCount = Object.keys(primitiveWrappers).length
  if (maxPrimitiveWrapperCount > PRIMITIVE_WRAPPER_HARD_CEILING || wrapperCount > effectiveWrapperCeiling) {
    hazards.push({
      ruleId: 'ts-primitive-wrapper-growth',
      category: 'surface-coverage',
      severity: 'error',
      file: 'scripts/ui-perf-check/surface-coverage-manifest.json',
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
        file: 'scripts/ui-perf-check/surface-coverage-manifest.json',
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
        file: 'scripts/ui-perf-check/surface-coverage-manifest.json',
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
          file: 'scripts/ui-perf-check/surface-coverage-manifest.json',
          line: 1,
          target: `${id} -> ${probe}`,
          reason: `runtimeMapped surface "${id}" references undeclared runtime CDP probe "${probe}". Add it to ALL_DECLARED_SURFACES and execute it in scripts/ui-perf-check/runtime-probe.mjs.`,
        })
      } else if (coveredSet && !coveredSet.has(probe)) {
        unexercised.push({ id, probe })
        hazards.push({
          ruleId: 'runtime-mapped-surface-not-exercised',
          category: 'surface-coverage',
          severity: 'error',
          file: discoveredById.get(id)?.file ?? 'scripts/ui-perf-check/runtime-probe.mjs',
          line: discoveredById.get(id)?.line ?? 1,
          target: `${id} -> ${probe}`,
          reason: `AST-discovered surface "${id}" maps to runtime probe "${probe}", which did not execute during the live CDP run.`,
        })
      }
    }
  }

  for (const surface of discovered.surfaces) {
    if (!allManifestIds.has(surface.id)) {
      uncovered.push(surface)
      const detail = surface.kind === 'overlay'
        ? `(${surface.primitives.join(', ')})`
        : surface.kind === 'route-page'
          ? `(route ${surface.routePath})`
          : `(CommunityModuleRoute "${surface.routeName}")`
      hazards.push({
        ruleId: 'ts-uncovered-interactive-surface',
        category: 'surface-coverage',
        severity: 'error',
        file: surface.file,
        line: surface.line,
        target: surface.id,
        reason: `New interactive surface "${surface.id}" ${detail} is not covered by any runtime CDP perf probe. Add a runtime CDP scenario in scripts/ui-perf-check/runtime-probe.mjs and bind it under runtimeMapped in scripts/ui-perf-check/surface-coverage-manifest.json.`,
      })
    }
  }

  const runtimeMappedDiscovered = discovered.surfaces.filter(s => Object.hasOwn(runtimeMapped, s.id)).length
  const primitiveWrapperDiscovered = discovered.surfaces.filter(s => Object.hasOwn(primitiveWrappers, s.id)).length
  const legacyBacklogDiscovered = discovered.surfaces.filter(s => Object.hasOwn(legacyBacklog, s.id)).length

  return {
    discovered,
    hazards,
    uncovered,
    stale,
    unexercised,
    summary: {
      totalDiscovered: discovered.surfaces.length,
      overlaysDiscovered: discovered.overlays.length,
      routePagesDiscovered: discovered.routePages.length,
      routeModulesDiscovered: discovered.routeModules.length,
      runtimeMapped: runtimeMappedDiscovered,
      primitiveWrappers: primitiveWrapperDiscovered,
      legacyBacklog: legacyBacklogDiscovered,
      maxLegacyBacklogCount,
      uncoveredCount: uncovered.length,
      staleCount: stale.length,
      unexercisedCount: unexercised.length,
    },
  }
}
