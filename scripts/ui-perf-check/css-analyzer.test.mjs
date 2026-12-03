import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeCssContent } from './css-analyzer.mjs'

test('catches root html/body/shell :has() with exact line numbers', () => {
  const css = `
/* comment with body:has(.ignored) should not trigger */
.clean { color: red; }

body:has([data-community-shell]) {
  overflow: hidden;
}

:global(html):has(.page[data-tn-mode="dark"]) {
  background: black;
}
`
  const res = analyzeCssContent('src/web/src/app/sample.css', css)
  assert.equal(res.hazards.length, 2)
  assert.equal(res.hazards[0].ruleId, 'css-root-has-selector')
  assert.equal(res.hazards[0].line, 5)
  assert.equal(res.hazards[1].ruleId, 'css-root-has-selector')
  assert.equal(res.hazards[1].line, 9)
})

test('catches global .group:has(), multi-:has() dialog exclusions, and hot message-row :has()', () => {
  const css = `
.group:has([data-active="true"]) { color: blue; }
[data-slot="dialog-content"]:not(:has([data-testid="a"]), :has([data-testid="b"])) { padding: 8px; }
[data-message-list-content] [data-index]:has([data-streamdown="code-block-actions"] .absolute) { z-index: 2; }
`
  const res = analyzeCssContent('src/web/src/app/globals.css', css)
  assert.deepEqual(
    res.hazards.map(h => h.ruleId),
    ['css-broad-group-has-selector', 'css-multi-has-exclusion', 'css-hot-list-has-selector'],
  )
  assert.deepEqual(res.hazards.map(h => h.line), [2, 3, 4])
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
  const res = analyzeCssContent('src/web/src/components/sample.module.css', css)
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
  const res = analyzeCssContent('src/web/src/components/card.module.css', css)
  assert.equal(res.hazards.length, 0)
  assert.equal(res.containerDeclarations.length, 1)
  assert.equal(res.containerDeclarations[0].line, 2)
  assert.equal(res.containerQueries.length, 1)
  assert.equal(res.containerQueries[0].name, 'card-box')
  assert.equal(res.containerQueries[0].line, 3)
})
