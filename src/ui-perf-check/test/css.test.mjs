import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeCssContent,
  analyzeCssTree,
  extractTransitionProperties,
  isProductionCssFile,
  parseCss,
} from '../src/index.mjs'

test('catches root html/body/extraRootHasSelectors :has() with exact line numbers', () => {
  const css = `
/* comment with body:has(.ignored) should not trigger */
.clean { color: red; }

body:has([data-app-shell]) {
  overflow: hidden;
}

:global(html):has(.page[data-mode="dark"]) {
  background: black;
}

[data-app-shell="open"]:has(.modal) {
  pointer-events: none;
}
`
  const res = analyzeCssContent('ui/styles/sample.css', css, {
    extraRootHasSelectors: ['[data-app-shell]'],
  })
  assert.equal(res.hazards.length, 3)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.line]),
    [
      ['css-root-has-selector', 5],
      ['css-root-has-selector', 9],
      ['css-root-has-selector', 13],
    ],
  )
})

test('catches global .group:has(), multi-:has() exclusions, and parameterized hot-list :has()', () => {
  const css = `
.group:has([data-active="true"]) { color: blue; }
[data-slot="dialog-content"]:not(:has([data-testid="a"]), :has([data-testid="b"])) { padding: 8px; }
[data-list-content] [data-row-index]:has([data-code-actions] .absolute) { z-index: 2; }
`
  const res = analyzeCssContent('ui/styles/globals.css', css, {
    hotListSelectorPatterns: ['[data-list-content]', '[data-row-index]'],
  })
  assert.deepEqual(
    res.hazards.map(h => h.ruleId),
    ['css-broad-group-has-selector', 'css-multi-has-exclusion', 'css-hot-list-has-selector'],
  )
  assert.deepEqual(res.hazards.map(h => h.line), [2, 3, 4])
  assert.match(res.hazards[2].reason, /hot virtualized list rows/)
})

test('does not flag custom hot-list selectors unless configured in hotListSelectorPatterns', () => {
  const css = `[data-list-content] [data-row-index]:has(.badge) { opacity: 1; }\n`
  const unconfigured = analyzeCssContent('ui/styles/list.css', css)
  assert.equal(unconfigured.hazards.length, 0)

  const configured = analyzeCssContent('ui/styles/list.css', css, {
    hotListSelectorPatterns: [/\[data-row-index\]/i],
  })
  assert.equal(configured.hazards.length, 1)
  assert.equal(configured.hazards[0].ruleId, 'css-hot-list-has-selector')
})

test('catches broad transition: all and implicit-all shorthand while allowing explicit transitions and reduced-motion resets', () => {
  const css = `
.good {
  transition: transform 150ms ease, opacity 150ms ease, background-color 120ms ease;
}
.bad-all {
  transition: all 200ms ease-out;
}
.bad-implicit {
  transition: 160ms ease-out;
}
@media (prefers-reduced-motion: reduce) {
  .bad-all { transition: none; }
}
`
  const res = analyzeCssContent('ui/components/sample.module.css', css)
  assert.equal(res.hazards.length, 2)
  assert.equal(res.hazards[0].ruleId, 'css-transition-all')
  assert.equal(res.hazards[0].line, 6)
  assert.equal(res.hazards[1].ruleId, 'css-transition-all')
  assert.equal(res.hazards[1].line, 9)
})

test('inventories @container rules and container-type declarations accurately', () => {
  const css = `
.card { container-type: inline-size; }
@container card-box (min-width: 400px) {
  .inner { display: grid; }
}
`
  const parsed = parseCss(css)
  assert.equal(parsed.containerDeclarations.length, 1)
  assert.equal(parsed.containerQueries.length, 1)

  const res = analyzeCssContent('ui/components/card.module.css', css)
  assert.equal(res.hazards.length, 0)
  assert.equal(res.containerDeclarations.length, 1)
  assert.equal(res.containerDeclarations[0].line, 2)
  assert.equal(res.containerQueries.length, 1)
  assert.equal(res.containerQueries[0].name, 'card-box')
  assert.equal(res.containerQueries[0].line, 3)
})

test('analyzeCssTree scans override maps with options and filters non-production CSS paths', () => {
  assert.equal(isProductionCssFile('ui/components/card.css'), true)
  assert.equal(isProductionCssFile('ui/components/card.stories.css'), false)
  assert.equal(isProductionCssFile('ui/__tests__/card.css'), false)

  const tree = analyzeCssTree(
    '/repo',
    {
      'ui/a.css': '.ok { opacity: 1; }',
      'ui/b.css': ':has(.universal-lead) { color: red; }',
    },
  )
  assert.equal(tree.filesScanned, 2)
  assert.equal(tree.hazards.length, 1)
  assert.equal(tree.hazards[0].ruleId, 'css-root-has-selector')
})

test('catches non-composited properties in @keyframes while allowing transform/opacity and configured legacy allowlist', () => {
  const css = `
@keyframes good-fade {
  from { opacity: 0; transform: translate3d(0, 8px, 0); }
  to { opacity: 1; transform: translate3d(0, 0, 0); }
}
@keyframes bad-shadow {
  0% { transform: translateY(0); box-shadow: 0 2px 4px black; }
  50% { transform: translateY(2px); box-shadow: 0 0 0 black; }
}
@keyframes bad-motion {
  0% { offset-distance: 0%; filter: blur(3px); width: 100px; background-position: 0 0; }
  100% { offset-distance: 100%; filter: blur(0); width: 200px; background-position: 100% 0; }
}
`
  const res = analyzeCssContent('ui/components/hero.module.css', css)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.selector, h.offendingProperties]),
    [
      ['css-non-composited-keyframe-property', '@keyframes bad-shadow', ['box-shadow']],
      ['css-non-composited-keyframe-property', '@keyframes bad-motion', ['background-position', 'filter', 'offset-distance', 'width']],
    ],
  )

  const allowlisted = analyzeCssContent('ui/components/hero.module.css', css, {
    legacyNonCompositedKeyframes: ['ui/components/hero.module.css::bad-shadow'],
  })
  assert.deepEqual(
    allowlisted.hazards.map(h => h.selector),
    ['@keyframes bad-motion'],
  )
})

test('catches non-composited CSS transition and transition-property declarations while allowing GPU/cheap properties and reduced-motion resets', () => {
  const css = `
.good {
  transition: transform 200ms ease, opacity 150ms ease, color 120ms ease, background-color 120ms ease, border-color 120ms ease, border-radius 150ms ease;
}
.good-none {
  transition-property: none !important;
}
.bad-height {
  transition: height 220ms cubic-bezier(0.32, 0.72, 0, 1);
}
.bad-filter {
  transition: opacity 150ms ease, filter 200ms ease;
}
.bad-grid {
  transition-property: grid-template-rows, opacity;
}
.bad-shadow {
  transition: box-shadow 150ms ease-out;
}
.bad-padding-inset {
  transition: padding 220ms ease, inset 220ms ease;
}
@media (prefers-reduced-motion: reduce) {
  .bad-height { transition: height 0ms; }
}
`
  const res = analyzeCssContent('ui/components/rail.module.css', css)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.selector, h.offendingProperties]),
    [
      ['css-non-composited-transition-property', '.bad-height', ['height']],
      ['css-non-composited-transition-property', '.bad-filter', ['filter']],
      ['css-non-composited-transition-property', '.bad-grid', ['grid-template-rows']],
      ['css-non-composited-transition-property', '.bad-shadow', ['box-shadow']],
      ['css-non-composited-transition-property', '.bad-padding-inset', ['inset', 'padding']],
    ],
  )
})

test('catches masked backdrop-filter blur across same-rule and @media rules, allows gradients', () => {
  const css = `
.same-rule-cliff {
  backdrop-filter: blur(18px) saturate(92%);
  mask-image: radial-gradient(50% 48% at 50% 50%, black 48%, transparent 100%);
}
.split-cliff {
  -webkit-backdrop-filter: blur(12px);
}
@media (min-width: 640px) {
  .split-cliff {
    -webkit-mask-image: radial-gradient(49% 48% at 49% 50%, black 46%, transparent 100%);
  }
}
.safe-gradient {
  background: radial-gradient(49% 48% at 50% 50%, rgb(4 4 6 / 0.9) 0%, transparent 100%);
}
.safe-unmasked-blur {
  backdrop-filter: blur(8px);
  mask-image: none;
}
`
  const res = analyzeCssContent('ui/components/popover.module.css', css)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.selector, h.line]),
    [
      ['css-masked-backdrop-blur', '.same-rule-cliff', 3],
      ['css-masked-backdrop-blur', '.split-cliff', 7],
    ],
  )
})

test('enforces shrinking multiset legacyNonCompositedTransitions allowlist and rejects stale or extra entries in analyzeCssTree', () => {
  const files = {
    'ui/a.css': `
.folder { transition: height 220ms ease; }
.card { transition: box-shadow 150ms ease; }
`,
  }
  const exact = analyzeCssTree('/repo', files, {
    legacyNonCompositedTransitions: [
      'ui/a.css::.folder::height',
      'ui/a.css::.card::box-shadow',
    ],
  })
  assert.equal(exact.hazards.length, 0)

  const stale = analyzeCssTree('/repo', files, {
    legacyNonCompositedTransitions: [
      'ui/a.css::.folder::height',
      'ui/a.css::.card::box-shadow',
      'ui/a.css::.removed::filter',
    ],
  })
  assert.deepEqual(
    stale.hazards.map(h => [h.ruleId, h.target]),
    [['css-stale-legacy-transition-allowlist', 'ui/a.css::.removed::filter']],
  )

  const expanded = analyzeCssTree(
    '/repo',
    {
      'ui/a.css': `
.folder { transition: height 220ms ease; }
.folder { transition: height 220ms ease; }
.card { transition: box-shadow 150ms ease, filter 120ms ease; }
`,
    },
    {
      legacyNonCompositedTransitions: [
        'ui/a.css::.folder::height',
        'ui/a.css::.card::box-shadow',
      ],
    },
  )
  assert.deepEqual(
    expanded.hazards.map(h => [h.ruleId, h.allowKey ?? h.target]),
    [
      ['css-non-composited-transition-property', 'ui/a.css::.folder::height'],
      ['css-non-composited-transition-property', 'ui/a.css::.card::box-shadow,filter'],
      ['css-stale-legacy-transition-allowlist', 'ui/a.css::.card::box-shadow'],
    ],
  )
})

test('extractTransitionProperties handles top-level functions, signed delays, ! important, vendor/flex properties, and linear-time stress inputs', () => {
  assert.deepEqual(extractTransitionProperties('transition', '200ms cubic-bezier(0.32, 0.72, 0, 1) height'), ['height'])
  assert.deepEqual(extractTransitionProperties('transition', '200ms cubic-bezier(0.32, 0.72, 0, 1)'), ['all'])
  assert.deepEqual(extractTransitionProperties('transition', '200ms steps(4, end) width'), ['width'])
  assert.deepEqual(extractTransitionProperties('transition', 'var(--dur, 200ms) height'), ['height'])
  assert.deepEqual(extractTransitionProperties('transition', '200ms -50ms height'), ['height'])
  assert.deepEqual(extractTransitionProperties('transition', 'calc(100ms * 2) height'), ['height'])
  assert.deepEqual(extractTransitionProperties('transition-property', 'height ! important'), ['height'])
  assert.deepEqual(extractTransitionProperties('transition', '200ms cubic-bezier(0.2, 0.8, 0.2, 1) height'), ['height'])

  const css = `
.bezier-height { transition: 200ms cubic-bezier(0.32, 0.72, 0, 1) height; }
.bezier-implicit-all { transition: 200ms cubic-bezier(0.32, 0.72, 0, 1); }
.steps-width { transition: 200ms steps(4, end) width; }
.var-height { transition: var(--dur, 200ms) height; }
.neg-delay { transition: 200ms -50ms height; }
.calc-dur { transition: calc(100ms * 2) height; }
.spaced-important { transition-property: height ! important; }
.vendor-and-flex { transition: -webkit-backdrop-filter 150ms ease, -webkit-filter 150ms ease, flex 200ms ease, flex-grow 200ms ease, flex-shrink 200ms ease; }
`
  const res = analyzeCssContent('ui/components/edge-cases.module.css', css)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.selector, h.offendingProperties]),
    [
      ['css-non-composited-transition-property', '.bezier-height', ['height']],
      ['css-transition-all', '.bezier-implicit-all', ['all']],
      ['css-non-composited-transition-property', '.steps-width', ['width']],
      ['css-non-composited-transition-property', '.var-height', ['height']],
      ['css-non-composited-transition-property', '.neg-delay', ['height']],
      ['css-non-composited-transition-property', '.calc-dur', ['height']],
      ['css-non-composited-transition-property', '.spaced-important', ['height']],
      [
        'css-non-composited-transition-property',
        '.vendor-and-flex',
        ['-webkit-backdrop-filter', '-webkit-filter', 'flex', 'flex-grow', 'flex-shrink'],
      ],
    ],
  )

  const spaces = ' '.repeat(20_000)
  const start = performance.now()
  assert.deepEqual(extractTransitionProperties('transition', `height 200ms${spaces}!${spaces}important${spaces}`), ['height'])
  assert.deepEqual(extractTransitionProperties('transition', `opacity 150ms${spaces}`), ['opacity'])
  assert.deepEqual(extractTransitionProperties('transition-property', `none${spaces}!${spaces}IMPORTANT`), [])
  assert.deepEqual(extractTransitionProperties('transition', `200ms cubic-bezier(${spaces}0.2, 0.8, 0.2, 1) height`), ['height'])
  const elapsedMs = performance.now() - start
  assert.ok(elapsedMs < 200, `expected linear-time parsing (<200ms), got ${elapsedMs.toFixed(1)}ms`)
})

test('detects css-masked-backdrop-blur across dark/attr splits without element false positives', () => {
  const splitDarkAndAttrCss = `
.cardHalo {
  backdrop-filter: blur(18px);
}
:global(.dark) .cardHalo[data-open] {
  mask-image: radial-gradient(49% 48% at 50% 50%, black 46%, transparent 100%);
}
.unrelated {
  mask-image: linear-gradient(to bottom, black, transparent);
}
.panelA > div {
  backdrop-filter: blur(12px);
}
.panelB > div {
  mask-image: linear-gradient(to bottom, black, transparent);
}
`
  const res = analyzeCssContent('ui/popover.module.css', splitDarkAndAttrCss)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.selector]),
    [['css-masked-backdrop-blur', '.cardHalo']],
  )
})

test('detects css-will-change-layout-prop, css-scroll-list-backdrop-blur, and css-list-row-permanent-will-change', () => {
  const layoutCss = `
.indicator { will-change: transform, height; }
.box { will-change: width, top, left; }
.logical { will-change: padding-block, margin-inline, inset-block-start; }
.ok { will-change: transform, opacity; }
.reset { will-change: auto; }
@media (prefers-reduced-motion: reduce) {
  .ignored { will-change: height; }
}
`
  const layoutRes = analyzeCssContent('ui/dialog.module.css', layoutCss)
  assert.deepEqual(
    layoutRes.hazards.map(h => [h.ruleId, h.selector, h.offendingProperties]),
    [
      ['css-will-change-layout-prop', '.indicator', ['height']],
      ['css-will-change-layout-prop', '.box', ['left', 'top', 'width']],
      ['css-will-change-layout-prop', '.logical', ['inset-block-start', 'margin-inline', 'padding-block']],
    ],
  )

  const blurCss = `
.surface { backdrop-filter: blur(14px) saturate(135%); }
.webkitSurface { -webkit-backdrop-filter: blur(8px); }
.zeroBlur { backdrop-filter: blur(0px); }
.mixedBlur { backdrop-filter: blur(0px) blur(12px); }
.fullscreenBackdrop { backdrop-filter: blur(10px); }
.fullscreenBackdrop, .sneakyCard { backdrop-filter: blur(10px); }
`
  const blurRes = analyzeCssContent('ui/messages/media/artifact-card.module.css', blurCss, {
    scrollListCardFilePatterns: ['ui/messages/media/'],
  })
  assert.deepEqual(
    blurRes.hazards.map(h => [h.ruleId, h.selector]),
    [
      ['css-scroll-list-backdrop-blur', '.surface'],
      ['css-scroll-list-backdrop-blur', '.webkitSurface'],
      ['css-scroll-list-backdrop-blur', '.mixedBlur'],
      ['css-scroll-list-backdrop-blur', '.fullscreenBackdrop, .sneakyCard'],
    ],
  )

  const rowCss = `
.following-bots-working-bar { will-change: transform, opacity; }
[data-index] { will-change: transform; }
[data-folder-motion="true"] > [data-index] { will-change: transform; }
[data-folder-motion="false"] > [data-index] { will-change: transform; }
.list-row[data-active="false"] { will-change: transform; }
.list-row[data-open="false"] { will-change: transform; }
.list-row[data-visible="false"] { will-change: transform; }
.list-row[data-reduced-motion="true"] { will-change: transform; }
.list-row:not(:hover) { will-change: transform; }
.list-row:not([data-dragging="true"]) { will-change: transform; }
.list-row:not(:is(.x, [data-dragging="true"])) { will-change: transform; }
.list-row:not([data-label="a)b"]) { will-change: transform; }
.list-row:not(.disabled):hover { will-change: transform; }
.list-row:not(.disabled)[data-dragging="true"] { will-change: transform; }
.list-row:active { will-change: transform; }
`
  const rowRes = analyzeCssContent('ui/sidebar.css', rowCss, {
    listRowSelectorPatterns: ['following-bots-working-bar', '[data-index]', 'list-row'],
  })
  assert.deepEqual(
    rowRes.hazards.map(h => [h.ruleId, h.selector]),
    [
      ['css-list-row-permanent-will-change', '.following-bots-working-bar'],
      ['css-list-row-permanent-will-change', '[data-index]'],
      ['css-list-row-permanent-will-change', '[data-folder-motion="false"] > [data-index]'],
      ['css-list-row-permanent-will-change', '.list-row[data-active="false"]'],
      ['css-list-row-permanent-will-change', '.list-row[data-open="false"]'],
      ['css-list-row-permanent-will-change', '.list-row[data-visible="false"]'],
      ['css-list-row-permanent-will-change', '.list-row[data-reduced-motion="true"]'],
      ['css-list-row-permanent-will-change', '.list-row:not(:hover)'],
      ['css-list-row-permanent-will-change', '.list-row:not([data-dragging="true"])'],
      ['css-list-row-permanent-will-change', '.list-row:not(:is(.x, [data-dragging="true"]))'],
      ['css-list-row-permanent-will-change', '.list-row:not([data-label="a)b"])'],
    ],
  )

  const nestedCss = `
.list-row {
  & > span { will-change: transform; }
  &:not(:hover) > em { will-change: opacity; }
  .child { will-change: transform; }
  &:hover > strong { will-change: transform; }
}
.list-row[data-dragging="true"] {
  & > span { will-change: transform; }
}
@media (hover: hover) {
  .other, .list-row {
    & > b { will-change: transform; }
  }
}
`
  const nestedRes = analyzeCssContent('ui/sidebar-nested.css', nestedCss, {
    listRowSelectorPatterns: ['list-row'],
  })
  assert.deepEqual(
    nestedRes.hazards.map(h => [h.ruleId, h.selector]),
    [
      ['css-list-row-permanent-will-change', '.list-row > span'],
      ['css-list-row-permanent-will-change', '.list-row:not(:hover) > em'],
      ['css-list-row-permanent-will-change', '.list-row .child'],
      ['css-list-row-permanent-will-change', '.other > b, .list-row > b'],
    ],
  )
})
