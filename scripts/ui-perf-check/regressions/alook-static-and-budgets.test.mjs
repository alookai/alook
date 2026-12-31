import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeBootApis,
  analyzeBootBundle,
  analyzeCssContent,
  analyzeNavigationLeak,
  analyzeScenarioTrace,
  analyzeSourceContent,
  buildReport,
  markdownReport,
} from '../lib.mjs'
import {
  ALL_DECLARED_SURFACES,
  alookConfig,
  COLD_CHANNEL_SWITCH_BUDGET,
  COLD_SWITCH_WATERFALL_BUDGET,
  COMMUNITY_BOOT_API_BUDGET,
  COMMUNITY_BOOT_API_RULE_IDS,
  COMMUNITY_BOOT_BUNDLE_RULE_ID,
  COMMUNITY_BOOT_JS_BUDGET,
  INBOX_COLD_OPEN_FLOOR_BUDGET,
  INBOX_TOGGLE_FLOOR_BUDGET,
  LEAK_PROBE_STEADY_BUDGET,
  MOBILE_INBOX_DRAWER_FLOOR_BUDGET,
  RICH_PREVIEW_REVISIT_FLOOR_BUDGET,
} from '../config.mjs'
import {
  analyzeColdChannelSwitchFloor,
  analyzeComposerAutocompleteFloor,
  analyzeInboxToggleFloor,
  analyzeWarmSwitchFloor,
  evaluateCjkImeProbeResult,
} from '../probes/shell-and-channel-probes.mjs'
import {
  analyzeInboxJumpFloor,
  analyzeThemeSwitchFloor,
  analyzeThreadOpenFloor,
} from '../probes/journey-floor-analyzers.mjs'
import {
  analyzeSurfaceCoverage,
  LEGACY_BACKLOG_HARD_CEILING,
  PRIMITIVE_WRAPPER_HARD_CEILING,
  UNEXERCISED_OVERLAY_BACKLOG_HARD_CEILING,
} from '../surface-inventory.mjs'
import { analyzeDocsSheetProbe } from '../probes/docs-sheet-probe.mjs'

test('Alook CSS rules catch community shell :has() and hot virtualized message-row :has()', () => {
  const css = `
[data-community-shell]:has(.modal) { overflow: hidden; }
[data-community-startup-frame="ready"]:has(.spinner) { opacity: 0; }
[data-message-list-content] [data-index]:has([data-streamdown="code-block-actions"] .absolute) { z-index: 2; }
`
  const res = analyzeCssContent('src/web/src/app/globals.css', css, alookConfig.css)
  assert.deepEqual(
    res.hazards.map(h => h.ruleId),
    ['css-root-has-selector', 'css-root-has-selector', 'css-hot-list-has-selector'],
  )
  assert.match(res.hazards[2].reason, /hot virtualized message rows/)
})

test('Alook CSS rules reject non-composited @keyframes on landing and public stylesheets', () => {
  const badLandingCss = `
@keyframes tw-press {
  0% { transform: translateY(0); box-shadow: 0 2px 0 black; }
  50% { transform: translateY(2px); box-shadow: 0 0 0 black; }
}
@keyframes sheetRise {
  0% { offset-distance: 0%; opacity: 0; }
  100% { offset-distance: 100%; opacity: 1; }
}
@keyframes hero-backend-in {
  from { opacity: 0; filter: blur(3px); width: 120px; }
  to { opacity: 1; filter: blur(0); width: 180px; }
}
`
  const res = analyzeCssContent('src/web/src/components/home/landing-sky.module.css', badLandingCss, alookConfig.css)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.selector, h.offendingProperties]),
    [
      ['css-non-composited-keyframe-property', '@keyframes tw-press', ['box-shadow']],
      ['css-non-composited-keyframe-property', '@keyframes sheetRise', ['offset-distance']],
      ['css-non-composited-keyframe-property', '@keyframes hero-backend-in', ['filter', 'width']],
    ],
  )
})

test('Alook source rules catch shellBodyRef.current CSS var writes in onResize callbacks', () => {
  const tsx = `
import { useCallback, useRef } from "react"
export function BadShell() {
  const shellBodyRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLDivElement>(null)
  const onSidebarResize = useCallback(() => {
    const w = sidebarRef.current?.getBoundingClientRect().width ?? 0
    shellBodyRef.current?.style.setProperty("--community-desktop-sidebar-width", \`\${w}px\`)
  }, [])
  return <ResizablePanel onResize={onSidebarResize} />
}
`
  const res = analyzeSourceContent('src/web/src/components/community/shell.tsx', tsx, alookConfig.source)
  assert.deepEqual(res.hazards.map(h => h.ruleId), [
    'ts-sync-layout-read-in-resize-callback',
    'ts-root-css-var-in-resize-callback',
  ])
})

test('Alook CSS and TSX configs reject unallowlisted non-composited transitions', () => {
  const badCss = `
.new-rail-folder {
  transition: height 220ms ease, padding 220ms ease, grid-template-rows 220ms ease;
}
.new-profile-card {
  transition: opacity 150ms ease, filter 200ms ease, box-shadow 150ms ease;
}
.clean-gpu {
  transition: transform 200ms ease, opacity 150ms ease, color 120ms ease;
}
`
  const cssRes = analyzeCssContent('src/web/src/components/community/new-surface.module.css', badCss, alookConfig.css)
  assert.deepEqual(
    cssRes.hazards.map(h => [h.ruleId, h.selector, h.offendingProperties]),
    [
      ['css-non-composited-transition-property', '.new-rail-folder', ['grid-template-rows', 'height', 'padding']],
      ['css-non-composited-transition-property', '.new-profile-card', ['box-shadow', 'filter']],
    ],
  )

  const badTsx = `
export function NewCard() {
  return (
    <div>
      <div className="transition-[height] duration-200" />
      <div className="transition-[color,box-shadow,transform] duration-150" />
      <div className="transition-[grid-template-rows] duration-200" />
      <div className="transition-[transform,opacity] transition-colors transition-opacity" />
    </div>
  )
}
`
  const tsRes = analyzeSourceContent('src/web/src/components/community/new-card.tsx', badTsx, alookConfig.source)
  assert.deepEqual(
    tsRes.hazards.map(h => [h.ruleId, h.classToken, h.offendingProperties]),
    [
      ['ts-non-composited-transition-class', 'transition-[height]', ['height']],
      ['ts-non-composited-transition-class', 'transition-[color,box-shadow,transform]', ['box-shadow']],
      ['ts-non-composited-transition-class', 'transition-[grid-template-rows]', ['grid-template-rows']],
    ],
  )
})

test('Alook WKWebView GPU rules catch will-change layout props, scroll-list blur, and permanent row will-change', () => {
  const badIndicatorCss = `.activeIndicator { will-change: transform, height; }`
  const indicatorRes = analyzeCssContent(
    'src/web/src/components/community/shell/quick-switcher-dialog.module.css',
    badIndicatorCss,
    alookConfig.css,
  )
  assert.deepEqual(
    indicatorRes.hazards.map(h => [h.ruleId, h.offendingProperties]),
    [['css-will-change-layout-prop', ['height']]],
  )

  const badArtifactCss = `.surface { backdrop-filter: blur(14px) saturate(135%); }`
  const artifactRes = analyzeCssContent(
    'src/web/src/components/community/messages/media/open-artifact-card.module.css',
    badArtifactCss,
    alookConfig.css,
  )
  assert.deepEqual(artifactRes.hazards.map(h => h.ruleId), ['css-scroll-list-backdrop-blur'])

  const badRowCss = `
.following-bots-working-bar { will-change: transform, opacity; }
.following-bots-working-bar:not(:hover) { will-change: transform; }
[data-folder-motion="true"] > [data-index] { will-change: transform; }
`
  const rowCssRes = analyzeCssContent('src/web/src/app/community-preview.css', badRowCss, alookConfig.css)
  assert.deepEqual(rowCssRes.hazards.map(h => h.ruleId), [
    'css-list-row-permanent-will-change',
    'css-list-row-permanent-will-change',
  ])

  const badRowTsx = `
export function ThreadRow({ showLeave, isDragging }: { showLeave: boolean; isDragging: boolean }) {
  const trailingClass = showLeave ? "isolate will-change-[opacity] opacity-100" : undefined
  return (
    <div className={isDragging && "will-change-transform"}>
      <span className={trailingClass} />
      <button className="isolate will-change-transform [will-change:height]" />
      <em className={!isDragging && showLeave && "will-change-transform"} />
    </div>
  )
}
`
  const rowTsRes = analyzeSourceContent(
    'src/web/src/components/community/channels/sidebar/forum-sidebar-thread-row.tsx',
    badRowTsx,
    alookConfig.source,
  )
  assert.deepEqual(
    rowTsRes.hazards.map(h => [h.ruleId, h.classToken]),
    [
      ['css-list-row-permanent-will-change', 'will-change-[opacity]'],
      ['css-list-row-permanent-will-change', 'will-change-transform'],
      ['css-will-change-layout-prop', '[will-change:height]'],
      ['css-list-row-permanent-will-change', '[will-change:height]'],
      ['css-list-row-permanent-will-change', 'will-change-transform'],
    ],
  )

  const cardTsxRes = analyzeSourceContent(
    'src/web/src/components/community/messages/media/open-artifact-card.tsx',
    'export const C = () => (\n' +
      '  <div className="backdrop-blur-md [backdrop-filter:blur(12px)]" style={{ willChange: "height" }} />\n' +
      ')',
    alookConfig.source,
  )
  assert.deepEqual(
    cardTsxRes.hazards.map(h => [h.ruleId, h.classToken]),
    [
      ['css-scroll-list-backdrop-blur', 'backdrop-blur-md'],
      ['css-scroll-list-backdrop-blur', '[backdrop-filter:blur(12px)]'],
      ['css-will-change-layout-prop', 'style:willChange=height'],
    ],
  )

  const sheetTsxRes = analyzeSourceContent(
    'src/web/src/components/community/messages/media/open-artifact-sheet.tsx',
    'export const S = () => <div className="backdrop-blur-xs" />',
    alookConfig.source,
  )
  assert.deepEqual(sheetTsxRes.hazards, [])
})

test('Alook surface-inventory enforces community overlays, /c routes, and frozen ceilings', () => {
  assert.equal(ALL_DECLARED_SURFACES.length, 31)
  assert.equal(LEGACY_BACKLOG_HARD_CEILING, 44)
  assert.equal(PRIMITIVE_WRAPPER_HARD_CEILING, 6)
  assert.equal(UNEXERCISED_OVERLAY_BACKLOG_HARD_CEILING, 16)
  assert.equal(RICH_PREVIEW_REVISIT_FLOOR_BUDGET.maxSkeletonFlashes, 1)
  assert.equal(INBOX_COLD_OPEN_FLOOR_BUDGET.maxSkeletonFlashes, 12)
  assert.equal(INBOX_TOGGLE_FLOOR_BUDGET.maxSkeletonFlashes, 0)
  assert.equal(MOBILE_INBOX_DRAWER_FLOOR_BUDGET.maxSkeletonFlashes, 0)
  assert.equal(MOBILE_INBOX_DRAWER_FLOOR_BUDGET.maxFirstVisibleMotionMs, 500)
  assert.equal(MOBILE_INBOX_DRAWER_FLOOR_BUDGET.maxMessagesPaintedMs, 900)

  const override = {
    'src/web/src/components/community/shell/settings-overlay.tsx': `
import { Dialog, DialogContent } from "@/components/ui/dialog"
export function SettingsOverlay({ open }: { open: boolean }) {
  return <Dialog open={open}><DialogContent>Settings</DialogContent></Dialog>
}
`,
    'src/web/src/components/community/shell/rail/tasks-rail-trigger.tsx': `
import { RailMeterPopover } from "./active-sessions-rail-counter"
export function TasksRailTriggerView() {
  return <RailMeterPopover total={1} />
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
  const manifest = {
    schemaVersion: 1,
    maxLegacyBacklogCount: 0,
    maxPrimitiveWrapperCount: 1,
    maxUnexercisedOverlayBacklogCount: 0,
    runtimeMapped: {
      'overlay:src/web/src/components/community/shell/settings-overlay.tsx': ['settings_modal'],
      'overlay:src/web/src/components/community/shell/rail/tasks-rail-trigger.tsx': ['tasks_rail_popover'],
      'route-page:src/web/src/app/c/page.tsx': ['channel_message_list'],
      'route-module:community-root-redirect': ['channel_message_list'],
      'route-module:server-detail': ['channel_switch'],
    },
    runtimeOverlaySelectors: {
      'overlay:src/web/src/components/community/shell/settings-overlay.tsx': [
        '[data-testid="community-settings-shell"]',
      ],
      'overlay:src/web/src/components/community/shell/rail/tasks-rail-trigger.tsx': [
        '[data-testid="community-server-rail-tasks"]',
        '[data-testid="community-server-rail-tasks-popover"]',
      ],
    },
    unexercisedOverlayBacklog: {},
    primitiveWrappers: {
      'overlay:src/web/src/components/community/shell/community-sheet.tsx': 'Shared wrapper',
    },
    legacyBacklog: {},
  }
  const res = analyzeSurfaceCoverage(alookConfig.root, {
    manifest,
    declaredRuntimeSurfaces: ALL_DECLARED_SURFACES,
    coveredRuntimeSurfaces: [
      'settings_modal',
      'tasks_rail_popover',
      'channel_message_list',
      'channel_switch',
    ],
    override,
  })
  assert.equal(res.hazards.length, 0)
  assert.equal(res.summary.totalDiscovered, 6)
  assert.equal(res.summary.runtimeVerifiedOverlays, 2)

  const uncoveredRailMeter = analyzeSurfaceCoverage(alookConfig.root, {
    manifest: {
      ...manifest,
      runtimeMapped: {
        'overlay:src/web/src/components/community/shell/settings-overlay.tsx': ['settings_modal'],
        'route-page:src/web/src/app/c/page.tsx': ['channel_message_list'],
        'route-module:community-root-redirect': ['channel_message_list'],
        'route-module:server-detail': ['channel_switch'],
      },
      runtimeOverlaySelectors: {
        'overlay:src/web/src/components/community/shell/settings-overlay.tsx': [
          '[data-testid="community-settings-shell"]',
        ],
      },
    },
    declaredRuntimeSurfaces: ALL_DECLARED_SURFACES,
    coveredRuntimeSurfaces: ['settings_modal', 'channel_message_list', 'channel_switch'],
    override,
  })
  assert.deepEqual(
    uncoveredRailMeter.hazards.map(h => [h.ruleId, h.target]),
    [[
      'ts-uncovered-interactive-surface',
      'overlay:src/web/src/components/community/shell/rail/tasks-rail-trigger.tsx',
    ]],
  )

  const phantomRes = analyzeSurfaceCoverage(alookConfig.root, {
    manifest: {
      ...manifest,
      runtimeOverlaySelectors: {},
    },
    declaredRuntimeSurfaces: ALL_DECLARED_SURFACES,
    coveredRuntimeSurfaces: [
      'settings_modal',
      'tasks_rail_popover',
      'channel_message_list',
      'channel_switch',
    ],
    override,
  })
  assert.deepEqual(
    phantomRes.hazards.map(h => h.ruleId),
    ['ts-phantom-runtime-mapped-overlay', 'ts-phantom-runtime-mapped-overlay'],
  )
})

test('Alook boot JS and API budgets reject bloated chunks and eager /friends/* or /api/work/* fetches', () => {
  const cleanBundle = analyzeBootBundle({
    route: '/c',
    chunks: [
      { name: 'a.js', decodedBytes: 120 * 1024, transferBytes: 40 * 1024 },
      { name: 'b.js', decodedBytes: 180 * 1024, transferBytes: 60 * 1024 },
    ],
    budget: COMMUNITY_BOOT_JS_BUDGET,
    ruleId: COMMUNITY_BOOT_BUNDLE_RULE_ID,
  })
  assert.equal(cleanBundle.hazards.length, 0)

  const leakedApis = analyzeBootApis({
    route: '/c/channels/*',
    apiLabel: '/api/community/*',
    budget: COMMUNITY_BOOT_API_BUDGET,
    ruleIds: COMMUNITY_BOOT_API_RULE_IDS,
    requests: [
      { method: 'GET', pathname: '/api/community/servers', search: '' },
      { method: 'GET', pathname: '/api/community/friends/accepted', search: '' },
      { method: 'GET', pathname: '/api/work/threads', search: '?includeArchived=1' },
    ],
  })
  assert.equal(leakedApis.forbidden.length, 2)
  assert.deepEqual(leakedApis.hazards.map(h => h.ruleId), [
    'runtime-community-boot-api-forbidden',
    'runtime-community-boot-api-forbidden',
  ])

  const accountWave1Boot = analyzeBootApis({
    route: '/c/channels/*',
    apiLabel: '/api/community/*',
    budget: COMMUNITY_BOOT_API_BUDGET,
    ruleIds: COMMUNITY_BOOT_API_RULE_IDS,
    requests: [
      { method: 'GET', pathname: '/api/community/users/me/read-state', search: '', status: 200, startTime: 10, responseEnd: 20 },
      { method: 'GET', pathname: '/api/community/users/me/profile', search: '', status: 200, startTime: 10, responseEnd: 75 },
      { method: 'GET', pathname: '/api/community/channels/ch1/messages', search: '', status: 200, startTime: 80, responseEnd: 120 },
    ],
  })
  assert.equal(accountWave1Boot.hazards.length, 0)

  const coldSwitchWaterfall = analyzeBootApis({
    route: '/c/channels/* (cold switch)',
    apiLabel: '/api/community/*',
    budget: COLD_SWITCH_WATERFALL_BUDGET,
    ruleIds: COMMUNITY_BOOT_API_RULE_IDS,
    requests: [
      { method: 'GET', pathname: '/api/community/users/me/read-state', search: '', status: 200, startTime: 10, responseEnd: 50 },
      { method: 'GET', pathname: '/api/community/channels/ch2/messages', search: '', status: 200, startTime: 55, responseEnd: 110 },
    ],
  })
  assert.deepEqual(coldSwitchWaterfall.hazards.map(h => h.ruleId), [
    'runtime-community-boot-api-serial-waterfall',
  ])

  const serialAndError = analyzeBootApis({
    route: '/c/channels/*',
    apiLabel: '/api/community/*',
    budget: COMMUNITY_BOOT_API_BUDGET,
    ruleIds: COMMUNITY_BOOT_API_RULE_IDS,
    requests: [
      { method: 'GET', pathname: '/api/community/channels/ch1/read-state', search: '', status: 200, startTime: 10, responseEnd: 60 },
      { method: 'GET', pathname: '/api/community/channels/ch1/messages', search: '', status: 503, startTime: 65, responseEnd: 120 },
    ],
  })
  assert.deepEqual(serialAndError.hazards.map(h => h.ruleId), [
    'runtime-community-boot-api-error-status',
    'runtime-community-boot-api-serial-waterfall',
  ])

  const warmClean = analyzeWarmSwitchFloor({ scenario: 'warm_channel_switch', skeletonCount: 0, blockingMessageRequests: [] })
  assert.equal(warmClean.hazards.length, 0)
  const warmBad = analyzeWarmSwitchFloor({
    scenario: 'warm_channel_switch',
    skeletonCount: 2,
    blockingMessageRequests: ['/api/community/channels/ch1/messages?entry=1'],
  })
  assert.deepEqual(warmBad.hazards.map(h => h.ruleId), [
    'runtime-warm-switch-skeleton-flash',
    'runtime-warm-switch-blocking-messages',
  ])

  const mentionClean = analyzeComposerAutocompleteFloor({ suggestionCount: 2, networkRequests: [] })
  assert.equal(mentionClean.hazards.length, 0)
  const mentionBad = analyzeComposerAutocompleteFloor({
    suggestionCount: 0,
    networkRequests: ['GET /api/community/servers/s1/members/search?q='],
  })
  assert.deepEqual(mentionBad.hazards.map(h => h.ruleId), [
    'runtime-composer-mention-missing-suggestions',
    'runtime-composer-mention-network-fetch',
  ])

  assert.equal(INBOX_TOGGLE_FLOOR_BUDGET.forbidMessagesWaterfall, true)
  const inboxClean = analyzeInboxToggleFloor({
    loadErrorCount: 0,
    skeletonCount: 0,
    attentionRequests: [],
    messageRequests: [],
  })
  assert.equal(inboxClean.hazards.length, 0)
  const inboxBad = analyzeInboxToggleFloor({
    loadErrorCount: 1,
    skeletonCount: 1,
    attentionRequests: ['/api/community/users/me/attention'],
    messageRequests: ['/api/community/channels/ch1/messages'],
  })
  assert.deepEqual(inboxBad.hazards.map(h => h.ruleId), [
    'runtime-inbox-load-error-flash',
    'runtime-inbox-skeleton-flash',
    'runtime-inbox-cached-reopen-attention-fetch',
    'runtime-inbox-messages-waterfall',
  ])

  const jumpClean = analyzeInboxJumpFloor({
    skeletonCount: 0,
    blockingMessageRequests: [],
    backdropStillMountedOnCommit: false,
  })
  assert.equal(jumpClean.hazards.length, 0)
  const jumpBad = analyzeInboxJumpFloor({
    skeletonCount: 1,
    blockingMessageRequests: ['/api/community/channels/ch2/messages?entry=1'],
    backdropStillMountedOnCommit: true,
  })
  assert.deepEqual(jumpBad.hazards.map(h => h.ruleId), [
    'runtime-inbox-jump-skeleton-flash',
    'runtime-inbox-jump-blocking-messages',
    'runtime-inbox-jump-backdrop-overlap',
  ])

  const threadClean = analyzeThreadOpenFloor({
    unknownSkeletonCount: 0,
    createdThreadId: 'thr_created',
    requireCreatedThread: true,
    newThreadMessageRequests: [],
    redundantOpenerRequests: [],
  })
  assert.equal(threadClean.hazards.length, 0)
  const threadBad = analyzeThreadOpenFloor({
    unknownSkeletonCount: 1,
    createdThreadId: null,
    requireCreatedThread: true,
    newThreadMessageRequests: ['/api/community/channels/thr1/messages?entry=1'],
    redundantOpenerRequests: ['/api/community/messages/m1'],
  })
  assert.deepEqual(threadBad.hazards.map(h => h.ruleId), [
    'runtime-thread-unknown-skeleton-flash',
    'runtime-thread-create-not-exercised',
    'runtime-thread-create-followup-messages',
    'runtime-thread-redundant-opener-fetch',
  ])

  const coldClean = analyzeColdChannelSwitchFloor({ clickToPaintMs: 240.5 })
  assert.equal(coldClean.hazards.length, 0)
  assert.equal(coldClean.budget.maxClickToPaintMs, COLD_CHANNEL_SWITCH_BUDGET.maxClickToPaintMs)
  const coldSlow = analyzeColdChannelSwitchFloor({
    clickToPaintMs: COLD_CHANNEL_SWITCH_BUDGET.maxClickToPaintMs + 45.2,
  })
  assert.deepEqual(coldSlow.hazards.map(h => h.ruleId), ['runtime-cold-channel-switch-budget'])

  const themeClean = analyzeThemeSwitchFloor({ transitionsCompleted: 2, modeMismatches: [] })
  assert.equal(themeClean.hazards.length, 0)
  const themeBad = analyzeThemeSwitchFloor({
    transitionsCompleted: 1,
    expectedTransitions: 2,
    modeMismatches: ['missing html.dark'],
  })
  assert.deepEqual(themeBad.hazards.map(h => h.ruleId), [
    'runtime-theme-switch-incomplete',
    'runtime-theme-switch-mode-mismatch',
  ])
})

test('analyzeDocsSheetProbe passes fast isolated 50KB Docs open and catches >260ms, /cover, iframe, Tiptap, and micromark leaks', () => {
  const clean = analyzeDocsSheetProbe({
    docBytes: 51 * 1024,
    openToPaintMs: 123.4,
    sheetMountMs: 38.2,
    readerDomMs: 92.1,
    coverRequests: [],
    iframeCount: 0,
    tiptapReadChunks: [],
    micromarkReadChunks: [],
  })
  assert.equal(clean.hazards.length, 0)
  assert.equal(clean.openToPaintMs, 123.4)
  assert.equal(clean.budget.maxOpenToPaintMs, 260)

  const slowDocs = analyzeDocsSheetProbe({
    docBytes: 51 * 1024,
    openToPaintMs: 384.8,
    sheetMountMs: 95.0,
    readerDomMs: 330.0,
    coverRequests: [],
    iframeCount: 0,
    tiptapReadChunks: [],
    micromarkReadChunks: [],
  })
  assert.deepEqual(slowDocs.hazards.map(h => h.ruleId), ['runtime-docs-open-budget'])

  const regressed = analyzeDocsSheetProbe({
    docBytes: 51 * 1024,
    openToPaintMs: 4334.3,
    sheetMountMs: 324.1,
    readerDomMs: 4278.7,
    coverRequests: ['http://localhost:3000/api/community/pages/pg_1/cover'],
    iframeCount: 1,
    tiptapReadChunks: ['http://localhost:3000/_next/static/chunks/tiptap.js'],
    micromarkReadChunks: ['http://localhost:3000/_next/static/chunks/micromark.js'],
  })
  assert.deepEqual(regressed.hazards.map(h => h.ruleId), [
    'runtime-docs-open-budget',
    'runtime-docs-cover-fetch',
    'runtime-docs-read-iframe',
    'runtime-docs-read-tiptap-leak',
    'runtime-docs-read-micromark-leak',
  ])
  assert.ok(regressed.hazards.every(h => h.severity === 'error'))
})

test('Alook tightened trace, leak ceiling, and static transition configs reject audited P0/P1 regressions', () => {
  assert.equal(alookConfig.trace.forcedLayoutTotalMaxMs, 42)
  assert.equal(alookConfig.trace.switchLoafInpWarnMs, 136)
  assert.equal(alookConfig.trace.switchLoafInpErrorMs, 150)
  assert.equal(LEAK_PROBE_STEADY_BUDGET.maxSteadyNodes, 6000)
  assert.equal(LEAK_PROBE_STEADY_BUDGET.maxSteadyListeners, 2200)
  assert.ok(alookConfig.trace.forcedReflowLoopScenarios.has('message_list_scroll'))
  assert.ok(alookConfig.trace.forcedReflowLoopScenarios.has('quick_switcher_spotlight'))
  assert.ok(alookConfig.trace.forcedReflowLoopScenarios.has('cold_channel_switch'))
  assert.ok(alookConfig.trace.forcedReflowLoopScenarios.has('theme_switch'))
  assert.ok(alookConfig.trace.forcedReflowLoopScenarios.has('active_sessions_popover_toggle'))
  assert.ok(alookConfig.trace.forcedReflowLoopScenarios.has('tasks_rail_popover_toggle'))
  assert.ok(alookConfig.trace.localO1Scenarios.has('popover_inbox_toggle'))
  assert.ok(alookConfig.trace.localO1Scenarios.has('active_sessions_popover_toggle'))
  assert.ok(alookConfig.trace.localO1Scenarios.has('tasks_rail_popover_toggle'))
  assert.equal(alookConfig.trace.localO1Scenarios.has('theme_switch'), false)
  assert.equal(alookConfig.trace.forcedLayoutTotalBudgets.get('cold_channel_switch'), 45)
  assert.equal(alookConfig.trace.forcedLayoutTotalBudgets.get('theme_switch'), 25)
  assert.deepEqual(alookConfig.trace.loafForcedLayoutBudgets.get('theme_switch'), { warnMs: 15, errorMs: 25 })
  assert.deepEqual(alookConfig.trace.loafInpBudgets.get('theme_switch'), { warnMs: 225, errorMs: 250 })
  assert.equal(alookConfig.trace.loafInpBudgets.has('cold_channel_switch'), false)
  assert.ok(alookConfig.trace.styleRecalcBlastBudgets.has('thread_panel_toggle'))
  assert.ok(alookConfig.trace.styleRecalcBlastBudgets.has('mobile_viewport_navigation'))
  assert.deepEqual(
    alookConfig.trace.styleRecalcBlastBudgets.get('tasks_rail_popover_toggle'),
    { maxRatio: 0.25, minElements: 200 },
  )

  const tasksRailBaselinePass = analyzeScenarioTrace({
    scenario: 'tasks_rail_popover_toggle',
    totalDomNodes: 1612,
    options: alookConfig.trace,
    traceEvents: [
      { ph: 'X', name: 'UpdateLayoutTree', dur: 1200, args: { elementCount: 380 } },
    ],
  })
  assert.equal(tasksRailBaselinePass.hazards.length, 0)

  const tasksRailBlastFail = analyzeScenarioTrace({
    scenario: 'tasks_rail_popover_toggle',
    totalDomNodes: 1612,
    options: alookConfig.trace,
    traceEvents: [
      { ph: 'X', name: 'UpdateLayoutTree', dur: 1200, args: { elementCount: 416 } },
    ],
  })
  assert.deepEqual(
    tasksRailBlastFail.hazards.map(h => h.ruleId),
    ['runtime-style-recalc-blast-radius'],
  )

  const navigationLeakCeiling = analyzeNavigationLeak({
    cycleName: 'channel_switch',
    budget: alookConfig.runtime.leakBudget,
    samples: Array.from({ length: 4 }, (_, i) => ({ cycle: i + 1, nodes: 12225, listeners: 2586 })),
  })
  assert.deepEqual(navigationLeakCeiling.hazards.map(h => h.ruleId), [
    'runtime-navigation-dom-ceiling',
    'runtime-navigation-listener-ceiling',
  ])

  const warmSwitchFail = analyzeScenarioTrace({
    scenario: 'warm_channel_switch',
    totalDomNodes: 1285,
    options: alookConfig.trace,
    loafEntries: [{ duration: 217.7, blockingDuration: 167.7, scripts: [] }],
  })
  assert.deepEqual(warmSwitchFail.hazards.map(h => [h.ruleId, h.severity]), [
    ['runtime-loaf-inp-breach', 'error'],
  ])

  const unallowlisted = [
    'src/web/src/components/ui/popover.tsx::transition-[opacity,backdrop-filter]',
    'src/web/src/components/ui/sheet.tsx::transition-[opacity,backdrop-filter]',
  ]
  for (const key of unallowlisted) {
    assert.equal(
      alookConfig.source.legacyNonCompositedTransitionClasses.includes(key),
      false,
      `expected ${key} to be removed from legacy allowlist`,
    )
  }
})

test('Alook report configuration preserves Community (/c), Alook Docs 50KB, UserBar, and CommunityModuleRoute headings', () => {
  const report = buildReport({
    head: 'cafebabe',
    css: { filesScanned: 56, totalRules: 100, hasSelectors: [], containerQueries: [], containerDeclarations: [], hazards: [] },
    source: { filesScanned: 1563, mutationObservers: [], resizeObservers: [], layoutReadSites: [], hazards: [] },
    declaredSurfaces: ALL_DECLARED_SURFACES,
    limitations: alookConfig.report.limitations,
    extraRuntimeHazards: alookConfig.report.extraRuntimeHazards,
    surfaceInventory: {
      summary: {
        totalDiscovered: 90,
        overlaysDiscovered: 74,
        routePagesDiscovered: 3,
        routeModulesDiscovered: 13,
        runtimeMapped: 29,
        primitiveWrappers: 6,
        legacyBacklog: 55,
        maxLegacyBacklogCount: 55,
        uncoveredCount: 0,
        staleCount: 0,
        unexercisedCount: 0,
      },
      hazards: [],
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
        budget: COMMUNITY_BOOT_JS_BUDGET,
        hazards: [],
      },
      communityBootApis: {
        route: '/c/channels/*',
        totalRequests: 8,
        uniqueRequests: 8,
        requestCounts: [{ key: 'GET /api/community/servers', count: 1 }],
        duplicates: [],
        forbidden: [],
        budget: { maxApiRequests: 21, maxDuplicateRequestCount: 1, forbiddenCount: 2 },
        hazards: [],
      },
      scalingProbes: [],
      leakProbes: [],
      resizeGeometry: { sidebarBounceMaxPx: 0, shellTopDriftPx: 0, userBarDesyncMaxPx: 0, hazards: [] },
      sidebarDragGeometry: { edgeDragDeltaPx: 36, returnDragDeltaPx: 32, userBarDesyncMaxPx: 0, postSwitchUserBarDesyncPx: 0, hazards: [] },
      docsSheetProbe: {
        surface: 'docs_sheet',
        docBytes: 51 * 1024,
        openToPaintMs: 120,
        sheetMountMs: 30,
        readerDomMs: 90,
        coverRequestCount: 0,
        iframeCount: 0,
        tiptapReadChunkCount: 0,
        micromarkReadChunkCount: 0,
        budget: { maxOpenToPaintMs: 500, maxCoverRequests: 0, maxIframeCount: 0, maxTiptapReadChunks: 0, maxMicromarkReadChunks: 0 },
        hazards: [],
      },
      scenarioTraces: [
        {
          scenario: 'cold_channel_switch',
          metrics: {
            totalDomNodes: 1400,
            recalcMaxElements: 320,
            layoutMaxDirtyObjects: 410,
            forcedReflowSites: 3,
            forcedLayoutTotalMs: 12.4,
            timerFireCount: 8,
            maxLoafMs: 92.1,
            clsScore: 0,
          },
          hazards: [],
          coldChannelSwitchFloor: {
            scenario: 'cold_channel_switch',
            clickToPaintMs: 184.5,
            stages: { clickToFetchStartMs: 22.5, messagesApiMs: 41.2, fetchEndToPaintMs: 120.8 },
            budget: { maxClickToPaintMs: COLD_CHANNEL_SWITCH_BUDGET.maxClickToPaintMs },
            hazards: [],
          },
        },
        {
          scenario: 'theme_switch',
          metrics: {
            totalDomNodes: 1400,
            recalcMaxElements: 1400,
            layoutMaxDirtyObjects: 120,
            forcedReflowSites: 2,
            forcedLayoutTotalMs: 24.2,
            timerFireCount: 4,
            maxLoafMs: 68.5,
            clsScore: 0,
          },
          hazards: [],
          themeSwitchFloor: {
            scenario: 'theme_switch',
            transitionsCompleted: 2,
            expectedTransitions: 2,
            modeMismatches: [],
            hazards: [],
          },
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
  const md = markdownReport(report, alookConfig.report)
  assert.match(md, /Community \(`\/c`\) Authenticated Boot JS Bundle/)
  assert.match(md, /Community \(`\/c\/channels\/\*`\) Authenticated Boot API Requests/)
  assert.match(md, /Sidebar Drag & Post-Drag UserBar Alignment/)
  assert.match(md, /Alook Docs 50KB Sheet Open & Read Isolation/)
  assert.match(md, /Cold Channel Switch Timing/)
  assert.match(md, /click-to-paint=\*\*184\.5ms\*\*/)
  assert.match(md, /\(click->fetch=22\.5ms, api=41\.2ms, fetch->paint=120\.8ms\)/)
  assert.match(md, /Theme Switch Parity/)
  assert.match(md, /transitions=\*\*2\/2\*\*/)
  assert.match(md, /`CommunityModuleRoute` entries/)
})

test('Alook CSS rules reject masked backdrop-filter blur and Inbox wall-clock floor flags open stalls', () => {
  const badHaloCss = `
.cardHalo {
  backdrop-filter: blur(18px) saturate(92%);
  mask-image: radial-gradient(49% 48% at 49% 50%, black 46%, transparent 100%);
}
`
  const cssRes = analyzeCssContent(
    'src/web/src/components/community/shell/inbox/community-inbox-popover.module.css',
    badHaloCss,
    alookConfig.css,
  )
  assert.deepEqual(
    cssRes.hazards.map(h => h.ruleId),
    ['css-masked-backdrop-blur'],
  )

  const okFloor = analyzeInboxToggleFloor({
    scenario: 'popover_inbox_toggle',
    firstVisibleMotionMs: 24.5,
    messagesPaintedMs: 62.1,
    budget: INBOX_TOGGLE_FLOOR_BUDGET,
  })
  assert.equal(okFloor.hazards.length, 0)

  const slowFloor = analyzeInboxToggleFloor({
    scenario: 'popover_inbox_toggle',
    firstVisibleMotionMs: 120,
    messagesPaintedMs: 260,
    requireWallClock: true,
    budget: INBOX_TOGGLE_FLOOR_BUDGET,
  })
  assert.deepEqual(
    slowFloor.hazards.map(h => h.ruleId),
    ['runtime-inbox-first-visible-motion-budget', 'runtime-inbox-messages-painted-budget'],
  )

  const missingWallClockFloor = analyzeInboxToggleFloor({
    scenario: 'popover_inbox_toggle',
    firstVisibleMotionMs: null,
    messagesPaintedMs: null,
    requireWallClock: true,
    budget: INBOX_TOGGLE_FLOOR_BUDGET,
  })
  assert.deepEqual(
    missingWallClockFloor.hazards.map(h => h.ruleId),
    ['runtime-inbox-first-visible-motion-missing', 'runtime-inbox-messages-painted-missing'],
  )

  const mobileOkFloor = analyzeInboxToggleFloor({
    scenario: 'mobile_inbox_drawer_open',
    firstVisibleMotionMs: 280,
    messagesPaintedMs: 620,
    requireWallClock: true,
    budget: MOBILE_INBOX_DRAWER_FLOOR_BUDGET,
  })
  assert.equal(mobileOkFloor.hazards.length, 0)

  const mobileSlowFloor = analyzeInboxToggleFloor({
    scenario: 'mobile_inbox_drawer_open',
    firstVisibleMotionMs: MOBILE_INBOX_DRAWER_FLOOR_BUDGET.maxFirstVisibleMotionMs + 25,
    messagesPaintedMs: MOBILE_INBOX_DRAWER_FLOOR_BUDGET.maxMessagesPaintedMs + 40,
    requireWallClock: true,
    budget: MOBILE_INBOX_DRAWER_FLOOR_BUDGET,
  })
  assert.deepEqual(
    mobileSlowFloor.hazards.map(h => h.ruleId),
    ['runtime-inbox-first-visible-motion-budget', 'runtime-inbox-messages-painted-budget'],
  )
})

test('evaluateCjkImeProbeResult fails closed when editor is missing, text corrupts, or autospace is enabled', () => {
  assert.deepEqual(
    evaluateCjkImeProbeResult(null, '\u4f60\u597d').map(h => h.ruleId),
    ['runtime-cjk-ime-editor-missing'],
  )
  assert.deepEqual(
    evaluateCjkImeProbeResult({ present: false, text: '', textAutospace: '', supportsAutospace: true }, 'x')
      .map(h => h.ruleId),
    ['runtime-cjk-ime-editor-missing'],
  )
  assert.deepEqual(
    evaluateCjkImeProbeResult(
      { present: true, text: 'bad', textAutospace: 'normal', supportsAutospace: true },
      'good',
    ).map(h => h.ruleId),
    ['runtime-cjk-ime-text-integrity', 'runtime-cjk-ime-autospace-enabled'],
  )
  assert.deepEqual(
    evaluateCjkImeProbeResult(
      { present: true, text: '\u4f60\u597d', textAutospace: 'no-autospace', supportsAutospace: true },
      '\u4f60\u597d',
    ),
    [],
  )
})
