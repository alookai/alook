import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeSurfaceCoverage,
  discoverInteractiveSurfaces,
  LEGACY_BACKLOG_HARD_CEILING,
  PRIMITIVE_WRAPPER_HARD_CEILING,
} from './surface-inventory.mjs'

const BASE_OVERRIDE = {
  'src/web/src/components/community/shell/settings-overlay.tsx': `
import { Dialog, DialogContent } from "@/components/ui/dialog"
export function SettingsOverlay({ open }: { open: boolean }) {
  return <Dialog open={open}><DialogContent>Settings</DialogContent></Dialog>
}
`,
  'src/web/src/components/community/shell/community-sheet.tsx': `
import { Sheet, SheetContent } from "@/components/ui/sheet"
export function CommunitySheet() { return <Sheet><SheetContent /></Sheet> }
`,
  'src/web/src/app/c/page.tsx': `export default function CommunityPage() { return null }`,
  'src/web/src/app/c/[...path]/page.tsx': `export default function CatchAll() { return null }`,
  'src/web/src/lib/community/navigation/community-route.ts': `
type CommunityModuleRoute =
  | "community-root-redirect"
  | "server-detail"
  | "unknown"
`,
}

const BASE_MANIFEST = {
  schemaVersion: 1,
  maxLegacyBacklogCount: 0,
  maxPrimitiveWrapperCount: 1,
  runtimeMapped: {
    'overlay:src/web/src/components/community/shell/settings-overlay.tsx': ['settings_modal'],
    'route-page:src/web/src/app/c/page.tsx': ['channel_message_list'],
    'route-module:community-root-redirect': ['channel_message_list'],
    'route-module:server-detail': ['channel_switch'],
  },
  primitiveWrappers: {
    'overlay:src/web/src/components/community/shell/community-sheet.tsx': 'Shared wrapper',
  },
  legacyBacklog: {},
}

test('passes when all AST-discovered overlays and /c routes are mapped to executed runtime probes', () => {
  const res = analyzeSurfaceCoverage('/repo', {
    manifest: BASE_MANIFEST,
    declaredRuntimeSurfaces: ['settings_modal', 'channel_message_list', 'channel_switch'],
    coveredRuntimeSurfaces: ['settings_modal', 'channel_message_list', 'channel_switch'],
    override: BASE_OVERRIDE,
  })
  assert.equal(res.hazards.length, 0)
  assert.equal(res.summary.totalDiscovered, 5)
  assert.equal(res.summary.runtimeMapped, 4)
  assert.equal(res.summary.primitiveWrappers, 1)
})

test('blocks newly added community Dialog/Drawer/Popover/Sheet/AlertDialog/SwipePopup without runtime probe mapping', () => {
  const override = {
    ...BASE_OVERRIDE,
    'src/web/src/components/community/shell/quick-switcher-dialog.tsx': `
import { Dialog, DialogContent } from "@/components/ui/dialog"
export function QuickSwitcherDialog() { return <Dialog><DialogContent /></Dialog> }
`,
    'src/web/src/components/community/channels/filter-popover.tsx': `
import { Popover, PopoverContent } from "@/components/ui/popover"
export function FilterPopover() { return <Popover><PopoverContent /></Popover> }
`,
    'src/web/src/components/community/messages/mobile-actions-drawer.tsx': `
import { SwipePopup } from "@/components/ui/swipe-container"
export function MobileActionsDrawer() { return <SwipePopup /> }
`,
    'src/web/src/components/community/bots/new-bot-sheet.tsx': `
import { CommunitySheet } from "@/components/community/shell/community-sheet"
export function NewBotSheet() { return <CommunitySheet /> }
`,
    'src/web/src/components/community/bots/non-overlay-type-only.tsx': `
import type { DialogProps } from "@/components/ui/dialog"
export const label = "<Dialog>string only</Dialog>"
export function Plain(props: DialogProps) { return <div data-x={String(Boolean(props))} /> }
`,
  }

  const res = analyzeSurfaceCoverage('/repo', {
    manifest: BASE_MANIFEST,
    declaredRuntimeSurfaces: ['settings_modal', 'channel_message_list', 'channel_switch'],
    override,
  })

  assert.equal(res.uncovered.length, 4)
  assert.deepEqual(
    res.uncovered.map(s => s.id),
    [
      'overlay:src/web/src/components/community/bots/new-bot-sheet.tsx',
      'overlay:src/web/src/components/community/channels/filter-popover.tsx',
      'overlay:src/web/src/components/community/messages/mobile-actions-drawer.tsx',
      'overlay:src/web/src/components/community/shell/quick-switcher-dialog.tsx',
    ],
  )
  assert.equal(res.hazards.filter(h => h.ruleId === 'ts-uncovered-interactive-surface').length, 4)
})

test('blocks newly added /c App Router pages (including route groups) and CommunityModuleRoute union entries', () => {
  const override = {
    ...BASE_OVERRIDE,
    'src/web/src/app/(labs)/c/workflows/page.tsx': `export default function WorkflowsPage() { return null }`,
    'src/web/src/lib/community/navigation/community-route.ts': `
type CommunityModuleRoute =
  | "community-root-redirect"
  | "server-detail"
  | "me-workflows"
  | "unknown"
`,
  }

  const res = analyzeSurfaceCoverage('/repo', {
    manifest: BASE_MANIFEST,
    declaredRuntimeSurfaces: ['settings_modal', 'channel_message_list', 'channel_switch'],
    override,
  })

  assert.deepEqual(
    res.uncovered.map(s => s.id),
    [
      'route-module:me-workflows',
      'route-page:src/web/src/app/(labs)/c/workflows/page.tsx',
    ],
  )
})

test('blocks attempts to bypass the gate by growing legacyBacklog or primitiveWrappers', () => {
  const override = {
    ...BASE_OVERRIDE,
    'src/web/src/components/community/shell/new-dialog.tsx': `
import { Dialog } from "@/components/ui/dialog"
export function NewDialog() { return <Dialog /> }
`,
  }

  const expandedLegacyManifest = {
    ...BASE_MANIFEST,
    maxLegacyBacklogCount: LEGACY_BACKLOG_HARD_CEILING + 1,
    legacyBacklog: {
      'overlay:src/web/src/components/community/shell/new-dialog.tsx': 'Attempted bypass',
    },
  }
  const legacyRes = analyzeSurfaceCoverage('/repo', {
    manifest: expandedLegacyManifest,
    declaredRuntimeSurfaces: ['settings_modal', 'channel_message_list', 'channel_switch'],
    override,
  })
  assert.ok(legacyRes.hazards.some(h => h.ruleId === 'ts-legacy-surface-backlog-growth'))

  const expandedWrapperManifest = {
    ...BASE_MANIFEST,
    maxPrimitiveWrapperCount: PRIMITIVE_WRAPPER_HARD_CEILING + 1,
    primitiveWrappers: {
      ...BASE_MANIFEST.primitiveWrappers,
      'overlay:src/web/src/components/community/shell/new-dialog.tsx': 'Attempted wrapper bypass',
    },
  }
  const wrapperRes = analyzeSurfaceCoverage('/repo', {
    manifest: expandedWrapperManifest,
    declaredRuntimeSurfaces: ['settings_modal', 'channel_message_list', 'channel_switch'],
    override,
  })
  assert.ok(wrapperRes.hazards.some(h => h.ruleId === 'ts-primitive-wrapper-growth'))
})

test('blocks stale manifest entries, undeclared runtime probes, and unexecuted runtime probes', () => {
  const manifestWithProblems = {
    ...BASE_MANIFEST,
    runtimeMapped: {
      ...BASE_MANIFEST.runtimeMapped,
      'overlay:src/web/src/components/community/shell/deleted-dialog.tsx': ['nonexistent_probe'],
    },
  }

  const res = analyzeSurfaceCoverage('/repo', {
    manifest: manifestWithProblems,
    declaredRuntimeSurfaces: ['settings_modal', 'channel_message_list', 'channel_switch'],
    coveredRuntimeSurfaces: ['settings_modal', 'channel_message_list'],
    override: BASE_OVERRIDE,
  })

  const ids = new Set(res.hazards.map(h => h.ruleId))
  assert.ok(ids.has('ts-stale-surface-manifest-entry'))
  assert.ok(ids.has('ts-invalid-surface-probe-mapping'))
  assert.ok(ids.has('runtime-mapped-surface-not-exercised'))
})

test('ignores test, story, preview, and non-/c app pages during AST discovery', () => {
  const discovered = discoverInteractiveSurfaces('/repo', {
    ...BASE_OVERRIDE,
    'src/web/src/components/community/shell/foo.dom.test.tsx': `import { Dialog } from "@/components/ui/dialog"; export const x = <Dialog />`,
    'src/web/src/components/community/shell/foo.preview.tsx': `import { Dialog } from "@/components/ui/dialog"; export const x = <Dialog />`,
    'src/web/src/app/pricing/page.tsx': `export default function Pricing() { return null }`,
  })
  assert.equal(discovered.surfaces.length, 5)
})
