import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeSurfaceCoverage,
  discoverInteractiveSurfaces,
  extractModuleRoutes,
  inspectOverlayFile,
  normalizeAppPageRoute,
} from '../src/index.mjs'

const SURFACE_OPTIONS = {
  overlayRoots: ['ui/components/workspace', 'ui/pages/w'],
  appRouterRoot: 'ui/pages',
  routePrefix: '/w',
  ignoredRoutePaths: ['/w/[...path]'],
  routeModuleFile: 'ui/lib/navigation/workspace-route.ts',
  routeModuleTypeName: 'WorkspaceModuleRoute',
  ignoredRouteModules: ['unknown'],
  directOverlayModules: new Map([
    ['@/ui/dialog', 'Dialog'],
    ['@/ui/popover', 'Popover'],
    ['@/ui/sheet', 'Sheet'],
    ['@/ui/swipe-container', 'Drawer'],
  ]),
  wrapperModuleRules: [
    { pattern: /(?:^|\/)workspace-sheet$/, kind: 'Sheet' },
  ],
  overlaySymbolPattern: /^(?:Dialog|AlertDialog|Drawer|Popover|Sheet|SwipePopup|WorkspaceSheet)/,
  manifestDisplayPath: 'perf/surface-coverage-manifest.json',
  runtimeProbeDisplayPath: 'perf/runtime-probe.mjs',
  legacyBacklogHardCeiling: 2,
  primitiveWrapperHardCeiling: 1,
}

const BASE_OVERRIDE = {
  'ui/components/workspace/shell/settings-overlay.tsx': `
import { Dialog, DialogContent } from "@/ui/dialog"
export function SettingsOverlay({ open }: { open: boolean }) {
  return <Dialog open={open}><DialogContent>Settings</DialogContent></Dialog>
}
`,
  'ui/components/workspace/shell/workspace-sheet.tsx': `
import { Sheet, SheetContent } from "@/ui/sheet"
export function WorkspaceSheet() { return <Sheet><SheetContent /></Sheet> }
`,
  'ui/pages/w/page.tsx': `export default function WorkspacePage() { return null }`,
  'ui/pages/w/[...path]/page.tsx': `export default function CatchAll() { return null }`,
  'ui/lib/navigation/workspace-route.ts': `
type WorkspaceModuleRoute =
  | "workspace-root-redirect"
  | "room-detail"
  | "unknown"
`,
}

const BASE_MANIFEST = {
  schemaVersion: 1,
  maxLegacyBacklogCount: 0,
  maxPrimitiveWrapperCount: 1,
  runtimeMapped: {
    'overlay:ui/components/workspace/shell/settings-overlay.tsx': ['settings_modal'],
    'route-page:ui/pages/w/page.tsx': ['room_message_list'],
    'route-module:workspace-root-redirect': ['room_message_list'],
    'route-module:room-detail': ['room_switch'],
  },
  primitiveWrappers: {
    'overlay:ui/components/workspace/shell/workspace-sheet.tsx': 'Shared wrapper',
  },
  legacyBacklog: {},
}

test('passes when all AST-discovered overlays and prefixed routes are mapped to executed runtime probes', () => {
  const res = analyzeSurfaceCoverage('/repo', {
    ...SURFACE_OPTIONS,
    manifest: BASE_MANIFEST,
    declaredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    coveredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    override: BASE_OVERRIDE,
  })
  assert.equal(res.hazards.length, 0)
  assert.equal(res.summary.totalDiscovered, 5)
  assert.equal(res.summary.runtimeMapped, 4)
  assert.equal(res.summary.primitiveWrappers, 1)
})

test('blocks newly added Dialog/Popover/Drawer/Sheet wrappers without runtime probe mapping', () => {
  const override = {
    ...BASE_OVERRIDE,
    'ui/components/workspace/shell/quick-switcher-dialog.tsx': `
import { Dialog, DialogContent } from "@/ui/dialog"
export function QuickSwitcherDialog() { return <Dialog><DialogContent /></Dialog> }
`,
    'ui/components/workspace/rooms/filter-popover.tsx': `
import { Popover, PopoverContent } from "@/ui/popover"
export function FilterPopover() { return <Popover><PopoverContent /></Popover> }
`,
    'ui/components/workspace/messages/mobile-actions-drawer.tsx': `
import { SwipePopup } from "@/ui/swipe-container"
export function MobileActionsDrawer() { return <SwipePopup /> }
`,
    'ui/components/workspace/tools/new-tool-sheet.tsx': `
import { WorkspaceSheet } from "@/components/workspace/shell/workspace-sheet"
export function NewToolSheet() { return <WorkspaceSheet /> }
`,
    'ui/components/workspace/tools/non-overlay-type-only.tsx': `
import type { DialogProps } from "@/ui/dialog"
export const label = "<Dialog>string only</Dialog>"
export function Plain(props: DialogProps) { return <div data-x={String(Boolean(props))} /> }
`,
  }

  const res = analyzeSurfaceCoverage('/repo', {
    ...SURFACE_OPTIONS,
    manifest: BASE_MANIFEST,
    declaredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    override,
  })

  assert.equal(res.uncovered.length, 4)
  assert.deepEqual(
    res.uncovered.map(s => s.id),
    [
      'overlay:ui/components/workspace/messages/mobile-actions-drawer.tsx',
      'overlay:ui/components/workspace/rooms/filter-popover.tsx',
      'overlay:ui/components/workspace/shell/quick-switcher-dialog.tsx',
      'overlay:ui/components/workspace/tools/new-tool-sheet.tsx',
    ],
  )
  assert.equal(res.hazards.filter(h => h.ruleId === 'ts-uncovered-interactive-surface').length, 4)
})

test('blocks newly added prefixed App Router pages (including route groups) and union module routes', () => {
  const override = {
    ...BASE_OVERRIDE,
    'ui/pages/(labs)/w/workflows/page.tsx': `export default function WorkflowsPage() { return null }`,
    'ui/lib/navigation/workspace-route.ts': `
type WorkspaceModuleRoute =
  | "workspace-root-redirect"
  | "room-detail"
  | "me-workflows"
  | "unknown"
`,
  }

  const res = analyzeSurfaceCoverage('/repo', {
    ...SURFACE_OPTIONS,
    manifest: BASE_MANIFEST,
    declaredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    override,
  })

  assert.deepEqual(
    res.uncovered.map(s => s.id),
    [
      'route-module:me-workflows',
      'route-page:ui/pages/(labs)/w/workflows/page.tsx',
    ],
  )
})

test('blocks attempts to bypass the gate by growing legacyBacklog or primitiveWrappers', () => {
  const override = {
    ...BASE_OVERRIDE,
    'ui/components/workspace/shell/new-dialog.tsx': `
import { Dialog } from "@/ui/dialog"
export function NewDialog() { return <Dialog /> }
`,
  }

  const expandedLegacyManifest = {
    ...BASE_MANIFEST,
    maxLegacyBacklogCount: SURFACE_OPTIONS.legacyBacklogHardCeiling + 1,
    legacyBacklog: {
      'overlay:ui/components/workspace/shell/new-dialog.tsx': 'Attempted bypass',
    },
  }
  const legacyRes = analyzeSurfaceCoverage('/repo', {
    ...SURFACE_OPTIONS,
    manifest: expandedLegacyManifest,
    declaredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    override,
  })
  assert.ok(legacyRes.hazards.some(h => h.ruleId === 'ts-legacy-surface-backlog-growth'))
  assert.equal(legacyRes.hazards[0].file, 'perf/surface-coverage-manifest.json')

  const expandedWrapperManifest = {
    ...BASE_MANIFEST,
    maxPrimitiveWrapperCount: SURFACE_OPTIONS.primitiveWrapperHardCeiling + 1,
    primitiveWrappers: {
      ...BASE_MANIFEST.primitiveWrappers,
      'overlay:ui/components/workspace/shell/new-dialog.tsx': 'Attempted wrapper bypass',
    },
  }
  const wrapperRes = analyzeSurfaceCoverage('/repo', {
    ...SURFACE_OPTIONS,
    manifest: expandedWrapperManifest,
    declaredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    override,
  })
  assert.ok(wrapperRes.hazards.some(h => h.ruleId === 'ts-primitive-wrapper-growth'))
})

test('blocks stale manifest entries, undeclared runtime probes, duplicate entries, and unexecuted runtime probes', () => {
  const manifestWithProblems = {
    ...BASE_MANIFEST,
    runtimeMapped: {
      ...BASE_MANIFEST.runtimeMapped,
      'overlay:ui/components/workspace/shell/deleted-dialog.tsx': ['nonexistent_probe'],
    },
    legacyBacklog: {
      'overlay:ui/components/workspace/shell/settings-overlay.tsx': 'Duplicate entry',
    },
  }

  const res = analyzeSurfaceCoverage('/repo', {
    ...SURFACE_OPTIONS,
    manifest: manifestWithProblems,
    declaredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    coveredRuntimeSurfaces: ['settings_modal', 'room_message_list'],
    override: BASE_OVERRIDE,
  })

  const ids = new Set(res.hazards.map(h => h.ruleId))
  assert.ok(ids.has('ts-duplicate-surface-manifest-entry'))
  assert.ok(ids.has('ts-stale-surface-manifest-entry'))
  assert.ok(ids.has('ts-invalid-surface-probe-mapping'))
  assert.ok(ids.has('runtime-mapped-surface-not-exercised'))
})

test('ignores test, story, preview, and non-matching app pages during AST discovery and exposes low-level helpers', () => {
  assert.equal(normalizeAppPageRoute('ui/pages/(group)/w/chat/page.tsx', 'ui/pages'), '/w/chat')
  assert.equal(normalizeAppPageRoute('ui/pages/page.tsx', 'ui/pages'), '/')
  assert.equal(normalizeAppPageRoute('other/page.tsx', 'ui/pages'), null)

  const extracted = extractModuleRoutes(`type AppRoute = "home" | "settings" | "unknown"`, {
    filePath: 'ui/routes.ts',
    routeModuleTypeName: 'AppRoute',
  })
  assert.deepEqual(extracted.map(r => r.routeName), ['home', 'settings'])

  const overlay = inspectOverlayFile(
    'ui/modal.tsx',
    `import { Dialog } from "@/ui/dialog"; export const M = () => <Dialog />`,
    { directOverlayModules: SURFACE_OPTIONS.directOverlayModules },
  )
  assert.equal(overlay?.kind, 'overlay')
  assert.deepEqual(overlay?.primitives, ['Dialog'])

  const discovered = discoverInteractiveSurfaces('/repo', {
    ...SURFACE_OPTIONS,
    override: {
      ...BASE_OVERRIDE,
      'ui/components/workspace/shell/foo.dom.test.tsx': `import { Dialog } from "@/ui/dialog"; export const x = <Dialog />`,
      'ui/components/workspace/shell/foo.preview.tsx': `import { Dialog } from "@/ui/dialog"; export const x = <Dialog />`,
      'ui/pages/pricing/page.tsx': `export default function Pricing() { return null }`,
    },
  })
  assert.equal(discovered.surfaces.length, 5)
})

test('blocks phantom runtimeMapped overlays missing verified probe selectors and blocks unexercisedOverlayBacklog growth', () => {
  const probeSourceOverride = {
    'perf/runtime-probe.mjs': `
      await page.locator('[data-testid="settings-modal"]').waitFor({ state: 'visible' })
    `,
  }

  const verifiedManifest = {
    ...BASE_MANIFEST,
    maxUnexercisedOverlayBacklogCount: 0,
    runtimeOverlaySelectors: {
      'overlay:ui/components/workspace/shell/settings-overlay.tsx': ['[data-testid="settings-modal"]'],
    },
    unexercisedOverlayBacklog: {},
  }
  const cleanRes = analyzeSurfaceCoverage('/repo', {
    ...SURFACE_OPTIONS,
    manifest: verifiedManifest,
    probeSourceOverride,
    unexercisedOverlayBacklogHardCeiling: 0,
    declaredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    coveredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    override: BASE_OVERRIDE,
  })
  assert.equal(cleanRes.hazards.length, 0)
  assert.equal(cleanRes.summary.runtimeVerifiedOverlays, 1)
  assert.equal(cleanRes.summary.unexercisedOverlayBacklog, 0)

  const missingSelectorRes = analyzeSurfaceCoverage('/repo', {
    ...SURFACE_OPTIONS,
    manifest: {
      ...BASE_MANIFEST,
      maxUnexercisedOverlayBacklogCount: 0,
      runtimeOverlaySelectors: {},
      unexercisedOverlayBacklog: {},
    },
    probeSourceOverride,
    unexercisedOverlayBacklogHardCeiling: 0,
    declaredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    override: BASE_OVERRIDE,
  })
  assert.deepEqual(
    missingSelectorRes.hazards.map(h => h.ruleId),
    ['ts-phantom-runtime-mapped-overlay'],
  )

  const fakeSelectorRes = analyzeSurfaceCoverage('/repo', {
    ...SURFACE_OPTIONS,
    manifest: {
      ...BASE_MANIFEST,
      maxUnexercisedOverlayBacklogCount: 0,
      runtimeOverlaySelectors: {
        'overlay:ui/components/workspace/shell/settings-overlay.tsx': ['[data-testid="never-exercised"]'],
      },
      unexercisedOverlayBacklog: {},
    },
    probeSourceOverride,
    unexercisedOverlayBacklogHardCeiling: 0,
    declaredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    override: BASE_OVERRIDE,
  })
  assert.deepEqual(
    fakeSelectorRes.hazards.map(h => h.ruleId),
    ['ts-phantom-runtime-mapped-overlay'],
  )

  const backlogGrowthRes = analyzeSurfaceCoverage('/repo', {
    ...SURFACE_OPTIONS,
    manifest: {
      ...BASE_MANIFEST,
      maxUnexercisedOverlayBacklogCount: 1,
      runtimeOverlaySelectors: {},
      unexercisedOverlayBacklog: {
        'overlay:ui/components/workspace/shell/settings-overlay.tsx': 'Attempted bypass',
      },
    },
    probeSourceOverride,
    unexercisedOverlayBacklogHardCeiling: 0,
    declaredRuntimeSurfaces: ['settings_modal', 'room_message_list', 'room_switch'],
    override: BASE_OVERRIDE,
  })
  assert.ok(backlogGrowthRes.hazards.some(h => h.ruleId === 'ts-unexercised-overlay-backlog-growth'))
})
