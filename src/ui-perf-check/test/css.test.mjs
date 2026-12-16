import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeCssContent,
  analyzeCssTree,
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
