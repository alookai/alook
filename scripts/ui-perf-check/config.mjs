import { fileURLToPath } from 'node:url'
import { defineUiPerfCheckConfig } from './lib.mjs'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))

export const ALL_DECLARED_SURFACES = [
  'community_shell_cssom',
  'channel_message_list',
  'cold_channel_switch',
  'channel_switch',
  'message_click',
  'message_hover',
  'composer_typing',
  'composer_cjk_ime',
  'message_scroll',
  'thread_split_panel',
  'inbox_popover',
  'settings_modal',
  'quick_switcher',
  'feedback_popover',
  'offline_machine_alert',
  'active_sessions_popover',
  'tasks_rail_popover',
  'theme_switch',
  'server_rail_folder_toggle',
  'server_switch',
  'dm_switch',
  'window_resize',
  'sidebar_drag_resize',
  'forum_channel',
  'docs_sheet',
  'member_sidebar',
  'member_profile_card',
  'home_module_routes',
  'device_protection_help_dialog',
  'security_block_details_dialog',
  'local_triggers_info_popover',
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
  maxErrorStatusCount: 0,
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
  serialWaterfallPairs: [
    {
      predecessorPattern: /\/channels\/[^/]+\/read-state(?:\/|$)/,
      successorPattern: /\/messages(?:\/|$)/,
      method: 'GET',
      toleranceMs: 1,
      label: 'channel /read-state -> /messages serial waterfall (readStateBlocksMessages)',
    },
  ],
}

export const COLD_CHANNEL_SWITCH_BUDGET = {
  maxClickToPaintMs: 900,
}

export const COLD_SWITCH_WATERFALL_BUDGET = {
  maxApiRequests: Infinity,
  maxDuplicateRequestCount: Infinity,
  maxErrorStatusCount: 0,
  forbiddenBootApiPatterns: [],
  serialWaterfallPairs: [
    {
      predecessorPattern: /\/read-state(?:\/|$)/,
      successorPattern: /\/messages(?:\/|$)/,
      method: 'GET',
      toleranceMs: 1,
      label: 'cold switch /read-state -> /messages serial waterfall (readStateBlocksMessages)',
    },
  ],
}

export const COMMUNITY_BOOT_API_RULE_IDS = {
  budget: 'runtime-community-boot-api-budget',
  duplicate: 'runtime-community-boot-api-duplicate',
  forbidden: 'runtime-community-boot-api-forbidden',
  errorStatus: 'runtime-community-boot-api-error-status',
  serialWaterfall: 'runtime-community-boot-api-serial-waterfall',
}

export const INBOX_TOGGLE_FLOOR_BUDGET = {
  maxLoadErrors: 0,
  maxSkeletonFlashes: 0,
  maxAttentionRequestsOnCachedReopen: 0,
  forbidMessagesWaterfall: true,
  maxFirstVisibleMotionMs: 80,
  maxMessagesPaintedMs: 150,
}

// First cold open observes 11 skeletons on live Web; warm desktop toggle & mobile drawer stay at 0.
export const INBOX_COLD_OPEN_FLOOR_BUDGET = {
  maxLoadErrors: 0,
  maxSkeletonFlashes: 12,
  maxAttentionRequestsOnCachedReopen: 0,
  forbidMessagesWaterfall: false,
  maxFirstVisibleMotionMs: 500,
  maxMessagesPaintedMs: 800,
}

export const MOBILE_INBOX_DRAWER_FLOOR_BUDGET = {
  maxLoadErrors: 0,
  maxSkeletonFlashes: 0,
  maxAttentionRequestsOnCachedReopen: 0,
  forbidMessagesWaterfall: false,
  maxFirstVisibleMotionMs: 500,
  maxMessagesPaintedMs: 900,
}

// Tightened 50% from 2 -> 1; retained panes keep mounted previews ready via useHtmlPreviewVisibility,
// while unretained desktop ChannelTargetPane remounts still emit 1 honest loading host during iframe handshake.
export const RICH_PREVIEW_REVISIT_FLOOR_BUDGET = {
  maxSkeletonFlashes: 1,
  maxIframeRemounts: 0,
  maxBlockingPreviewRequests: 0,
}

export const LEAK_PROBE_STEADY_BUDGET = {
  maxSteadyNodes: 6000,
  maxSteadyListeners: 2200,
}

export const COMMUNITY_LIVE_ROOT_HAS_PATTERN =
  /(?:^|[\s>+~,(])(?:html|body|:root|\*|\[data-community-shell[^\]]*\]|\[data-community-startup-frame[^\]]*\])(?:\[[^\]]*\]|\.[a-zA-Z0-9_-]+|:[a-zA-Z-]+(?:\([^)]*\))?)*:has\(/i

export const COMMUNITY_UNRELATED_CONTAINER_PATTERN =
  /^(?:vjs|video|media|plyr|landing|billing)/i

const OVERLAY_SYMBOL_PREFIXES = [
  'Dialog',
  'AlertDialog',
  'Drawer',
  'Popover',
  'Sheet',
  'SwipePopup',
  'CommunitySheet',
  'CreateDialogShell',
  'ConversationPickerDialogShell',
  'UserBarPopover',
  'UserBarExtensionDrawer',
  'RailMeterPopover',
]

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
    scrollListCardFilePatterns: [
      /src\/web\/src\/components\/community\/messages\/media\/(?!.*(?:sheet|lightbox|sidepanel)).*\.(?:css|tsx?)$/i,
      'src/web/src/components/community/messages/cards/',
      /src\/web\/src\/components\/community\/messages\/.*card.*\.(?:css|tsx?)$/i,
    ],
    listRowSelectorPatterns: [
      '[data-index]',
      '[data-channel-tree-row]',
      '[data-message-list-content]',
      'sidebar-thread-row',
      'following-bots-working-bar',
      'dm-row',
      'list-row',
    ],
    hotListLabel: 'hot virtualized message rows',
    legacyNonCompositedKeyframes: [],
    legacyNonCompositedTransitions: [
      'src/web/src/app/community-preview.css::.community-composer-send-fill::box-shadow,filter',
      'src/web/src/app/community-preview.css::.community-composer-send::width',
      'src/web/src/app/community-preview.css::.community-composer-send:enabled .community-composer-send-fill::box-shadow,filter',
      'src/web/src/app/community-preview.css::.community-composer-send:enabled::width',
      'src/web/src/app/contact/contact.module.css::.arrowKeycap::box-shadow',
      'src/web/src/app/globals.css::.alook-rail-active-tab[data-animate="true"]::height',
      'src/web/src/app/globals.css::.tw-return-key::box-shadow',
      'src/web/src/app/pricing/pricing.module.css::.freeCard::box-shadow',
      'src/web/src/app/pricing/pricing.module.css::.paperTag::box-shadow',
      'src/web/src/app/pricing/pricing.module.css::.ticketStubWrap::filter',
      'src/web/src/components/brand/blog-reading.css:::scope > h2 > a::before::box-shadow',
      'src/web/src/components/brand/paper-sticker.module.css::.sticker::filter',
      'src/web/src/components/brand/festive-lights.module.css::.easterEggIconBtn::box-shadow',
      'src/web/src/components/brand/festive-lights.module.css::.theme [data-channel-tree-row]::box-shadow',
      'src/web/src/components/brand/festive-lights.module.css::.theme [data-message-reaction]::box-shadow',
      'src/web/src/components/brand/festive-lights.module.css::'
        + '.theme [data-slot="button"][data-variant="default"]:not([data-composer-send-size])::box-shadow,filter',
      'src/web/src/components/brand/festive-lights.module.css::'
        + '.theme [data-slot="button"][data-variant="outline"], '
        + '.theme [data-slot="button"][data-variant="secondary"]::box-shadow',
      'src/web/src/components/brand/festive-lights.module.css::'
        + '.theme [data-slot="community-composer-base"] '
        + '[data-slot="button"][data-composer-send-size] > [data-slot="composer-send-fill"]::box-shadow,filter',
      'src/web/src/components/brand/festive-lights.module.css::'
        + '.theme [data-slot="community-composer-base"] > [data-slot="button"][data-variant="ghost"]::box-shadow',
      'src/web/src/components/brand/festive-lights.module.css::'
        + '.theme [data-slot="message-header-actions"] :is([data-slot="button"], button)::box-shadow',
      'src/web/src/components/brand/festive-lights.module.css::'
        + '.theme aside[data-alook="channel-sidebar"] header [data-slot="button"]::box-shadow',
      'src/web/src/components/brand/technostalgia-community.css::.alook-tn :is([data-channel-tree-row], [data-slot="settings-channel-row"], [data-testid^="community-forum-sidebar-thread-"], [data-slot="forward-channel-row"], [data-testid^="community-dm-row-"], [data-slot="forward-dm-row"])::box-shadow',
      'src/web/src/components/brand/technostalgia-community.css::.alook-tn :is([data-slot="dropdown-menu-item"], [data-slot="dropdown-menu-checkbox-item"], [data-slot="dropdown-menu-radio-item"], [data-slot="dropdown-menu-sub-trigger"], [data-slot="context-menu-item"], [data-slot="context-menu-checkbox-item"], [data-slot="context-menu-radio-item"], [data-slot="context-menu-sub-trigger"], [data-slot="select-item"])::box-shadow',
      'src/web/src/components/brand/technostalgia-community.css::.alook-tn :is(input, textarea)[class~="border-0"][class~="bg-transparent"]:is([class~="px-0"], [class~="p-0"]):where(:not([data-slot="decision-answer"]))::box-shadow',
      'src/web/src/components/brand/technostalgia-community.css::.alook-tn [data-shell]::box-shadow',
      'src/web/src/components/brand/technostalgia-community.css::.alook-tn [data-slot="field-label"]:has(:is([data-slot="radio-group-item"], [data-slot="checkbox"]))::box-shadow',
      'src/web/src/components/brand/technostalgia-community.css::.alook-tn [data-slot="switch-thumb"]::box-shadow,width',
      'src/web/src/components/brand/technostalgia-community.css::.alook-tn [data-sonner-toast][data-styled="true"] [data-button]::box-shadow,filter',
      'src/web/src/components/brand/technostalgia-community.css::.alook-tn button[class~="community-composer-send"][data-variant="default"][data-slot="button"]:not(:disabled, [data-disabled])::width',
      'src/web/src/components/brand/technostalgia-community.css::.alook-tn button[class~="community-composer-send"][data-variant][data-slot="button"], .alook-tn[data-tn-mode="dark"] button[class~="community-composer-send"][data-variant][data-slot="button"], [data-tn-mode="dark"] .alook-tn:not([data-tn-mode="light"]) button[class~="community-composer-send"][data-variant][data-slot="button"], .alook-tn[data-tn-mode="dark"] button[class~="community-composer-send"][data-variant][data-variant="default"][data-slot="button"]:is(:disabled, [aria-disabled="true"], [data-disabled]), [data-tn-mode="dark"] .alook-tn:not([data-tn-mode="light"]) button[class~="community-composer-send"][data-variant][data-variant="default"][data-slot="button"]:is(:disabled, [aria-disabled="true"], [data-disabled]), .alook-tn button[class~="community-composer-send"][data-variant][data-variant="default"][data-slot="button"]:is(:disabled, [aria-disabled="true"], [data-disabled])::width',
      'src/web/src/components/brand/technostalgia.css::.alook-tn :is([data-slot="input"], [data-slot="textarea"]):not([class~="border-0"])::box-shadow',
      'src/web/src/components/brand/technostalgia.css::.alook-tn :is(button, [role="button"], a[href], summary):not([data-variant], [data-slot="empty-state-icon"], [data-channel-header-icon])::box-shadow',
      'src/web/src/components/brand/technostalgia.css::.alook-tn :is(button, a)[data-variant]:not([data-variant="ghost"], [data-variant="link"], [data-variant="outline"], [data-slot="badge"])::box-shadow,filter',
      'src/web/src/components/brand/technostalgia.css::.alook-tn :is(button, a)[data-variant][data-variant="outline"]:not([data-slot="badge"])::box-shadow',
      'src/web/src/components/brand/technostalgia.css::.alook-tn [data-slot="badge"]:where(:not([data-variant="ghost"]), [data-machine-runtime])::box-shadow,filter',
      'src/web/src/components/brand/technostalgia.css::.alook-tn [data-slot="input-otp-slot"]::box-shadow',
      'src/web/src/components/community/messages/media/open-artifact-card.module.css::.surface::box-shadow',
      'src/web/src/components/community/pages/alook-slides.module.css::.dotBtn::width',
      'src/web/src/components/community/schedule/schedule.module.css::.dayStripPill::box-shadow',
      'src/web/src/components/community/schedule/schedule.module.css::.eventBlock::box-shadow',
      'src/web/src/components/community/schedule/schedule.module.css::.filterPill::box-shadow',
      'src/web/src/components/community/schedule/schedule.module.css::.overflowRail::box-shadow',
      'src/web/src/components/community/schedule/schedule.module.css::.todayKey::box-shadow,filter',
      'src/web/src/components/community/shell/inbox/community-inbox-popover.module.css::.deckContainer::padding-top',
      'src/web/src/components/community/shell/inbox/community-inbox-popover.module.css::.deckDotsRow::min-height,padding-bottom,padding-top',
      'src/web/src/components/community/shell/inbox/community-inbox-popover.module.css::.deckViewport::height',
      'src/web/src/components/community/shell/inbox/community-inbox-popover.module.css::.mobileInboxSlot::max-height',
      'src/web/src/components/community/shell/inbox/inbox-dock-trigger.module.css::.countSlot::grid-template-columns,margin-inline-start',
      'src/web/src/components/community/shell/inbox/inbox-dock-trigger.module.css::.label::grid-template-columns,margin-inline-start',
      'src/web/src/components/community/shell/inbox/inbox-dock-trigger.module.css::.surface::before::filter',
      'src/web/src/components/community/shell/inbox/inbox-dock-trigger.module.css::.surface::padding-inline',
      'src/web/src/components/community/shell/quick-switcher-dialog.module.css::.activeIndicator::height',
      'src/web/src/components/download/download-page.module.css::.platform summary::after::box-shadow',
      'src/web/src/components/download/download-page.module.css::.unavailable, .store::box-shadow',
      'src/web/src/components/home/landing-page.module.css::.collagePiece::filter',
      'src/web/src/components/home/landing-page.module.css::.faqMarker::box-shadow',
      'src/web/src/components/home/landing-page.module.css::.footerPlate::box-shadow',
      'src/web/src/components/home/landing-page.module.css::.identityProfileCardSurface :global([data-testid="profile-card"])::box-shadow',
      'src/web/src/components/marketing/directory-pages.module.css::.directoryCard::box-shadow',
    ],
  },
  source: {
    roots: ['src/web/src'],
    listRowFilePatterns: [
      'src/web/src/components/community/channels/sidebar/',
      'src/web/src/components/community/channels/dm/',
      'src/web/src/components/community/messages/list/',
    ],
    extraRootContainerRefs: [
      'shellBodyRef.current',
      'shellRef.current',
      'rootRef.current',
      'body',
      'shellBody',
      'shellRoot',
    ],
    legacyNonCompositedTransitionClasses: [
      'src/web/src/components/community/settings/create-server-dialog.tsx::transition-[box-shadow,filter]',
      'src/web/src/components/community/shell/rail/rail-icon.tsx::transition-[color,background-color,border-radius,box-shadow,transform]',
      'src/web/src/components/ui/slider.tsx::transition-[color,box-shadow]',
      'src/web/src/components/ui/toast.tsx::[transition:transform_300ms_cubic-bezier(0.2,0.8,0.2,1),opacity_200ms,height_150ms]',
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
      { pattern: /(?:^|\/)create-dialog-shell$/, kind: 'Dialog' },
      { pattern: /(?:^|\/)conversation-picker-dialog-shell$/, kind: 'Dialog' },
      { pattern: /(?:^|\/)(?:community-sheet|desktop-pane-sheet)$/, kind: 'Sheet' },
      { pattern: /(?:^|\/)user-bar-popover$/, kind: 'Popover' },
      { pattern: /(?:^|\/)user-bar-extension-drawer$/, kind: 'Drawer' },
      { pattern: /(?:^|\/)active-sessions-rail-counter$/, kind: 'Popover' },
    ],
    overlaySymbolPattern: new RegExp(`^(?:${OVERLAY_SYMBOL_PREFIXES.join('|')})`),
    manifestPath: fileURLToPath(new URL('./surface-coverage-manifest.json', import.meta.url)),
    manifestDisplayPath: 'scripts/ui-perf-check/surface-coverage-manifest.json',
    runtimeProbeDisplayPath: 'scripts/ui-perf-check/runtime-probe.mjs',
    probeSourceRoots: [
      'scripts/ui-perf-check/runtime-probe.mjs',
      'scripts/ui-perf-check/probes',
    ],
    legacyBacklogHardCeiling: 44,
    primitiveWrapperHardCeiling: 6,
    unexercisedOverlayBacklogHardCeiling: 16,
  },
  trace: {
    localO1Scenarios: [
      'message_hover_sweep',
      'composer_typing',
      'composer_cjk_ime',
      'message_click',
      'sidebar_drag_resize',
      'server_rail_folder_toggle',
      'member_profile_card',
      'popover_inbox_toggle',
      'quick_switcher_spotlight',
      'feedback_popover_toggle',
      'offline_machine_alert_popover',
      'active_sessions_popover_toggle',
      'tasks_rail_popover_toggle',
      'settings_modal_toggle',
    ],
    styleRecalcBlastBudgets: {
      thread_panel_toggle: { maxRatio: 0.5, minElements: 200 },
      thread_first_open_and_create: { maxRatio: 0.5, minElements: 200 },
      mobile_viewport_navigation: { maxRatio: 0.5, minElements: 200 },
      member_sidebar_toggle: { maxRatio: 0.5, minElements: 200 },
      // Tightened back to default 0.25 after isolating TasksRailGlyph from inherited color toggle on open.
      tasks_rail_popover_toggle: { maxRatio: 0.25, minElements: 200 },
    },
    zeroFullLayoutScenarios: [
      'message_hover_sweep',
      'composer_typing',
      'composer_cjk_ime',
    ],
    switchScenarios: [
      'warm_channel_switch',
      'warm_server_switch',
      'warm_dm_switch',
      'inbox_channel_jump',
    ],
    forcedReflowLoopScenarios: [
      'cold_channel_switch',
      'warm_channel_switch',
      'warm_server_switch',
      'warm_dm_switch',
      'inbox_channel_jump',
      'server_rail_folder_toggle',
      'member_profile_card',
      'message_click',
      'composer_typing',
      'composer_cjk_ime',
      'message_list_scroll',
      'thread_panel_toggle',
      'thread_first_open_and_create',
      'popover_inbox_cold_open',
      'popover_inbox_toggle',
      'settings_modal_toggle',
      'quick_switcher_spotlight',
      'feedback_popover_toggle',
      'offline_machine_alert_popover',
      'active_sessions_popover_toggle',
      'tasks_rail_popover_toggle',
      'theme_switch',
      'member_sidebar_toggle',
      'forum_channel_switch_and_scroll',
      'docs_sheet_open_50kb',
      'home_module_routes',
      'device_protection_help_dialog',
      'security_block_details_dialog',
      'local_triggers_info_popover',
      'mobile_viewport_navigation',
      'mobile_inbox_drawer_open',
    ],
    forcedReflowLoopMinCount: 6,
    forcedLayoutTotalMaxMs: 42,
    // Calibrated above real GH runner baselines:
    // - mobile_viewport_navigation (4x CPU): forced=99.5-247ms (down from 149-305ms),
    //   loaf-forced=17.0-35.6ms (down from 70.1ms), loaf-inp=255.8-412.7ms (down from 393-476ms)
    //   after eliminating SwipeViewport/scroll-detach/width-cache forced reflows.
    // - cold_channel_switch (cold 50-msg mount): forced=24.6-29.8ms, loaf-inp=139.5-149.3ms, click-to-paint=516-648ms
    // - theme_switch (2 full-tree Light<->Dark ViewTransitions): forced=0.69-0.85ms (down from 183.79ms),
    //   loaf-forced=0.0ms (down from 49.6ms), loaf-inp=145.7-230.8ms (0ms forced/blocking, 24.8ms JS;
    //   slow-runner SwiftShader ViewTransition rasterization hit 218.7/220.9/230.8ms across 3 samples)
    //   after eliminating Base UI ScrollLocker's unfiltered html/body MutationObserver on /c Settings.
    // All other 1x desktop scenarios stay at strict 42/46ms, 50/55ms, and 200/220ms ceilings.
    forcedLayoutTotalBudgets: {
      mobile_viewport_navigation: 280,
      mobile_inbox_drawer_open: 140,
      cold_channel_switch: 45,
      theme_switch: 25,
    },
    loafForcedLayoutBudgets: {
      mobile_viewport_navigation: { warnMs: 50, errorMs: 60 },
      mobile_inbox_drawer_open: { warnMs: 65, errorMs: 75 },
      theme_switch: { warnMs: 15, errorMs: 25 },
    },
    loafInpBudgets: {
      mobile_viewport_navigation: { warnMs: 420, errorMs: 490 },
      mobile_inbox_drawer_open: { warnMs: 360, errorMs: 440 },
      theme_switch: { warnMs: 225, errorMs: 250 },
    },
    switchLoafInpWarnMs: 136,
    switchLoafInpErrorMs: 150,
    switchTimerFireStormMax: 100,
  },
  runtime: {
    companionLabel: 'UserBar',
    postSwitchLabel: 'channel switch',
    leakBudget: LEAK_PROBE_STEADY_BUDGET,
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
      const sections = []
      const d = report.runtime?.docsSheetProbe
      if (d) {
        sections.push(
          '### Alook Docs 50KB Sheet Open & Read Isolation',
          `- Document size: **${(d.docBytes / 1024).toFixed(1)} KiB**`,
          `- Click -> Reader paint: **${d.openToPaintMs}ms** (sheet=${d.sheetMountMs}ms, dom=${d.readerDomMs}ms; budget: ≤ ${d.budget.maxOpenToPaintMs}ms)`,
          `- Read isolation: \`/cover\`=**${d.coverRequestCount}**, \`iframe\`=**${d.iframeCount}**, Tiptap chunks=**${d.tiptapReadChunkCount}**, micromark chunks=**${d.micromarkReadChunkCount}**`,
          '',
        )
      }
      const richPreviewFloors = (report.runtime?.scenarioTraces ?? [])
        .map(trace => trace?.richPreviewRevisitFloor)
        .filter(floor => floor && (floor.observedPreviewCount > 0 || floor.requireObservedPreview))
      if (richPreviewFloors.length > 0) {
        sections.push('### Rich Preview Revisit Stability Floor')
        for (const f of richPreviewFloors) {
          sections.push(
            `- \`${f.scenario}\`: observed=**${f.observedPreviewCount}**, skeletonFlashes=**${f.skeletonCount}** (budget: ≤ ${f.maxSkeletonFlashes ?? 0}), iframeRemounts=**${f.iframeRemountCount}** (budget: 0), blockingPreviewRequests=**${(f.blockingPreviewRequests ?? []).length}** (budget: 0)`,
          )
        }
        sections.push('')
      }
      const coldSwitchFloor = (report.runtime?.scenarioTraces ?? [])
        .map(trace => trace?.coldChannelSwitchFloor)
        .find(Boolean)
      if (coldSwitchFloor) {
        const s = coldSwitchFloor.stages
        const stageSummary = s && (
          s.clickToFetchStartMs != null
          || s.messagesApiMs != null
          || s.fetchEndToPaintMs != null
        )
          ? ` (click->fetch=${s.clickToFetchStartMs ?? 'n/a'}ms, `
            + `api=${s.messagesApiMs ?? 'n/a'}ms, `
            + `fetch->paint=${s.fetchEndToPaintMs ?? 'n/a'}ms)`
          : ''
        sections.push(
          '### Cold Channel Switch Timing',
          `- \`${coldSwitchFloor.scenario}\`: click-to-paint=**${coldSwitchFloor.clickToPaintMs}ms**` +
            ` (budget: <= ${coldSwitchFloor.budget.maxClickToPaintMs}ms)${stageSummary}`,
          '',
        )
      }
      const themeSwitchFloor = (report.runtime?.scenarioTraces ?? [])
        .map(trace => trace?.themeSwitchFloor)
        .find(Boolean)
      if (themeSwitchFloor) {
        sections.push(
          '### Theme Switch Parity',
          `- \`${themeSwitchFloor.scenario}\`: transitions=**${themeSwitchFloor.transitionsCompleted}/` +
            `${themeSwitchFloor.expectedTransitions}**, mismatches=**${themeSwitchFloor.modeMismatches.length}**`,
          '',
        )
      }
      const inboxFloors = (report.runtime?.scenarioTraces ?? [])
        .map(trace => trace?.inboxFloor)
        .filter(floor => floor && (floor.firstVisibleMotionMs != null || floor.messagesPaintedMs != null))
      if (inboxFloors.length > 0) {
        sections.push('### Inbox Open Wall-Clock Timing')
        for (const f of inboxFloors) {
          sections.push(
            `- \`${f.scenario}\`: pointerdown->first-visible-motion=**${f.firstVisibleMotionMs ?? 'n/a'}ms**` +
              ` (budget: <= ${f.budget?.maxFirstVisibleMotionMs ?? 'n/a'}ms), ` +
              `pointerdown->messages-painted=**${f.messagesPaintedMs ?? 'n/a'}ms**` +
              ` (budget: <= ${f.budget?.maxMessagesPaintedMs ?? 'n/a'}ms)`,
          )
        }
        sections.push('')
      }
      return sections
    },
    usage:
      'Usage: node scripts/ui-perf-check/run.mjs [--target-root <dir>] [--static-only | --runtime --web-url <http://localhost:PORT>] [--out-dir <dir>] [--require-complete] [--max-warnings <N>] [--skip-self-tests]\n' +
      'Runs checker self-tests, static CSS/TSX engine-defect scans, and optional Chrome CDP Trace + scaling + leak probes.\n' +
      'Writes report.json and report.md into .ci/ui-perf-check/ (or --out-dir).',
  },
})
