import { fileURLToPath } from 'node:url'
import { defineUiPerfCheckConfig } from './lib.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))

export const ALL_DECLARED_SURFACES = [
  'community_shell_cssom',
  'channel_message_list',
  'channel_switch',
  'message_click',
  'message_hover',
  'composer_typing',
  'message_scroll',
  'thread_split_panel',
  'inbox_popover',
  'settings_modal',
  'quick_switcher',
  'offline_machine_alert',
  'server_switch',
  'dm_switch',
  'window_resize',
  'sidebar_drag_resize',
  'forum_channel',
  'docs_sheet',
  'member_sidebar',
  'home_module_routes',
  'work_threads',
  'mobile_viewport',
]

export const COMMUNITY_BOOT_JS_BUDGET = {
  maxJsChunkCount: 47,
  maxJsDecodedBytes: 5550 * 1024,
  maxSingleJsChunkDecodedBytes: 650 * 1024,
}

export const COMMUNITY_BOOT_BUNDLE_RULE_ID = 'runtime-community-initial-js-budget'

export const COMMUNITY_BOOT_API_BUDGET = {
  maxApiRequests: 21,
  maxDuplicateRequestCount: 1,
  forbiddenBootApiPatterns: [
    {
      pattern: /^\/api\/community\/friends\/(?:accepted|blocked|pending)$/,
      label: 'eager /api/community/friends/* fetch on server channel boot',
    },
    {
      pattern: /^\/api\/work\//,
      label: 'eager /api/work/* fetch on server channel boot',
    },
  ],
}

export const COMMUNITY_BOOT_API_RULE_IDS = {
  budget: 'runtime-community-boot-api-budget',
  duplicate: 'runtime-community-boot-api-duplicate',
  forbidden: 'runtime-community-boot-api-forbidden',
}

export const COMMUNITY_LIVE_ROOT_HAS_PATTERN =
  /(?:^|[\s>+~,(])(?:html|body|:root|\*|\[data-community-shell[^\]]*\]|\[data-community-startup-frame[^\]]*\])(?:\[[^\]]*\]|\.[a-zA-Z0-9_-]+|:[a-zA-Z-]+(?:\([^)]*\))?)*:has\(/i

export const COMMUNITY_UNRELATED_CONTAINER_PATTERN =
  /^(?:vjs|video|media|plyr|landing|billing)/i

export const alookConfig = defineUiPerfCheckConfig({
  root: ROOT,
  outputDir: '.ci/ui-perf-check',
  selfTestDirs: [
    'src/ui-perf-check/test',
    'scripts/ui-perf-check/regressions',
  ],
  declaredSurfaces: ALL_DECLARED_SURFACES,
  css: {
    roots: ['src/web/src'],
    extraRootHasSelectors: [
      '[data-community-shell]',
      '[data-community-startup-frame]',
    ],
    hotListSelectorPatterns: [
      '[data-message-list-content]',
      '[data-index]',
      '[data-community-message-body]',
      '[data-streamdown=',
    ],
    hotListLabel: 'hot virtualized message rows',
    legacyNonCompositedKeyframes: [
      'src/web/src/app/community-globals.css::alook-work-shimmer-sweep',
      'src/web/src/components/brand/technostalgia-community.css::tn-dot-buoyancy',
      'src/web/src/components/community/shell/inbox/community-inbox-popover.module.css::deckCardPromote',
    ],
  },
  source: {
    roots: ['src/web/src'],
    extraRootContainerRefs: [
      'shellBodyRef.current',
      'shellRef.current',
      'rootRef.current',
      'body',
      'shellBody',
      'shellRoot',
    ],
  },
  surfaceInventory: {
    overlayRoots: [
      'src/web/src/components/community',
      'src/web/src/app/c',
      'src/web/src/app/(public-community)/c',
    ],
    appRouterRoot: 'src/web/src/app',
    routePrefix: '/c',
    ignoredRoutePaths: ['/c/[...path]'],
    routeModuleFile: 'src/web/src/lib/community/navigation/community-route.ts',
    routeModuleTypeName: 'CommunityModuleRoute',
    ignoredRouteModules: ['unknown'],
    directOverlayModules: new Map([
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
    ]),
    wrapperModuleRules: [
      { pattern: /(?:^|\/)onboarding-surface$/, kind: 'Dialog' },
      { pattern: /(?:^|\/)create-dialog-shell$/, kind: 'Dialog' },
      { pattern: /(?:^|\/)community-sheet$/, kind: 'Sheet' },
      { pattern: /(?:^|\/)user-bar-popover$/, kind: 'Popover' },
      { pattern: /(?:^|\/)user-bar-extension-drawer$/, kind: 'Drawer' },
    ],
    overlaySymbolPattern:
      /^(?:Dialog|AlertDialog|Drawer|Popover|Sheet|SwipePopup|CommunitySheet|CreateDialogShell|UserBarPopover|UserBarExtensionDrawer|OnboardingSurface)/,
    manifestPath: fileURLToPath(new URL('./surface-coverage-manifest.json', import.meta.url)),
    manifestDisplayPath: 'scripts/ui-perf-check/surface-coverage-manifest.json',
    runtimeProbeDisplayPath: 'scripts/ui-perf-check/runtime-probe.mjs',
    legacyBacklogHardCeiling: 55,
    primitiveWrapperHardCeiling: 6,
  },
  trace: {
    localO1Scenarios: [
      'message_hover_sweep',
      'composer_typing',
      'message_click',
      'sidebar_drag_resize',
    ],
    zeroFullLayoutScenarios: [
      'message_hover_sweep',
      'composer_typing',
    ],
    switchScenarios: [
      'warm_channel_switch',
      'warm_server_switch',
      'warm_dm_switch',
    ],
    forcedReflowLoopScenarios: [
      'warm_channel_switch',
      'warm_server_switch',
      'warm_dm_switch',
    ],
    forcedReflowLoopMinCount: 6,
    switchTimerFireStormMax: 100,
  },
  runtime: {
    companionLabel: 'UserBar',
    postSwitchLabel: 'channel switch',
    bootBundle: {
      route: '/c',
      budget: COMMUNITY_BOOT_JS_BUDGET,
      ruleId: COMMUNITY_BOOT_BUNDLE_RULE_ID,
    },
    bootApis: {
      route: '/c/channels/*',
      apiLabel: '/api/community/*',
      budget: COMMUNITY_BOOT_API_BUDGET,
      ruleIds: COMMUNITY_BOOT_API_RULE_IDS,
    },
    liveCssom: {
      rootHasPattern: COMMUNITY_LIVE_ROOT_HAS_PATTERN,
      unrelatedContainerPattern: COMMUNITY_UNRELATED_CONTAINER_PATTERN,
    },
    run: async ({ root, webUrl }) => {
      const { runRuntimeProbe } = await import('./runtime-probe.mjs')
      return runRuntimeProbe({ root, webUrl })
    },
  },
  report: {
    companionLabel: 'UserBar',
    postDragSwitchLabel: 'channel-switch',
    bootBundleHeading: 'Community (`/c`) Authenticated Boot JS Bundle',
    bootApisHeading: 'Community (`/c/channels/*`) Authenticated Boot API Requests',
    bootApisLabel: '`/api/community/*`',
    getBootBundle: runtime => runtime.communityBootBundle,
    getBootApis: runtime => runtime.communityBootApis,
    surfaceInventoryLabels: {
      overlays: 'community overlays',
      routePages: '`/c` App Router pages',
      routeModules: '`CommunityModuleRoute` entries',
    },
    limitations: [
      'Static CSS and TypeScript AST scans cover 100% of production files under src/web/src, but cannot see dynamic runtime styles injected by third-party bundles.',
      'Runtime Chrome CDP Trace proves Chromium Blink engine invariants (forced synchronous layout, style/layout blast radius, O(1) vs O(N) list scaling, K-cycle leak monotonicity, CLS/resize geometry, and LoAF script attribution). WebKit/Safari engine differences are not covered.',
      'Uncovered interactive surfaces are listed explicitly and are not certified hazard-free.',
    ],
    extraRuntimeHazards: runtime => [
      ...(runtime.communityBootBundle?.hazards ?? []),
      ...(runtime.communityBootApis?.hazards ?? []),
      ...(runtime.docsSheetProbe?.hazards ?? []),
    ],
    extraRuntimeSections: report => {
      const d = report.runtime?.docsSheetProbe
      if (!d) return []
      return [
        '### Alook Docs 50KB Sheet Open & Read Isolation',
        `- Document size: **${(d.docBytes / 1024).toFixed(1)} KiB**`,
        `- Click -> Reader paint: **${d.openToPaintMs}ms** (sheet=${d.sheetMountMs}ms, dom=${d.readerDomMs}ms; budget: ≤ ${d.budget.maxOpenToPaintMs}ms)`,
        `- Read isolation: \`/cover\`=**${d.coverRequestCount}**, \`iframe\`=**${d.iframeCount}**, Tiptap chunks=**${d.tiptapReadChunkCount}**, micromark chunks=**${d.micromarkReadChunkCount}**`,
        '',
      ]
    },
    usage:
      'Usage: node scripts/ui-perf-check/run.mjs [--target-root <dir>] [--static-only | --runtime --web-url <http://localhost:PORT>] [--out-dir <dir>] [--require-complete] [--skip-self-tests]\n' +
      'Runs checker self-tests, static CSS/TSX engine-defect scans, and optional Chrome CDP Trace + scaling + leak probes.\n' +
      'Writes report.json and report.md into .ci/ui-perf-check/ (or --out-dir).',
  },
})
