import test from 'node:test'
import assert from 'node:assert/strict'
import {
  analyzeSourceContent,
  analyzeSourceTree,
  isProductionUiSourceFile,
} from '../src/index.mjs'

test('catches global document.body subtree MutationObserver, root style observer, and sync getComputedStyle', () => {
  const tsx = `
import { useEffect } from "react"
export function BadObserverSync() {
  useEffect(() => {
    const observer = new MutationObserver(() => {
      const bg = getComputedStyle(document.body).backgroundColor
      console.log(bg)
    })
    observer.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class"] })
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] })
    return () => observer.disconnect()
  }, [])
  return null
}
`
  const res = analyzeSourceContent('ui/components/bad-observer.tsx', tsx)
  const ids = res.hazards.map(h => h.ruleId)
  assert.ok(ids.includes('ts-global-subtree-mutation-observer'))
  assert.ok(ids.includes('ts-root-style-mutation-observer'))
  assert.ok(ids.includes('ts-sync-style-read-in-root-observer'))
})

test('allows narrow attributeFilter on document.documentElement without style/subtree and ignores iframe raw strings', () => {
  const tsx = `
export function GoodThemeListener() {
  const obs = new MutationObserver(() => {
    requestAnimationFrame(() => getComputedStyle(document.body))
  })
  obs.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "data-theme"] })
  const iframeTemplate = \`<script>new MutationObserver(fn).observe(document.documentElement, { subtree: true, childList: true });</script>\`
  return <div className="transition-colors duration-150">{iframeTemplate}</div>
}
`
  const res = analyzeSourceContent('ui/components/good-theme.tsx', tsx)
  assert.equal(res.hazards.length, 0)
  assert.equal(res.mutationObservers.length, 1)
})

test('catches transition-all in JSX className, cva, and shared class constants while allowing explicit transitions', () => {
  const tsx = `
import { cva } from "class-variance-authority"
const pill = cva("inline-flex transition-all duration-150")
const BASE_ICON_CLASS = "grid size-10 transition-all duration-150"
export function Indicator({ open }: { open: boolean }) {
  return (
    <div>
      <span className={cn("w-1 transition-all duration-150", open ? "h-2.5" : "h-0")} />
      <span className="transition-[transform,opacity] duration-150" />
      <span className="transition-transform transition-opacity duration-150" />
    </div>
  )
}
`
  const res = analyzeSourceContent('ui/components/indicator.tsx', tsx)
  assert.equal(res.hazards.length, 3)
  assert.deepEqual(res.hazards.map(h => h.ruleId), [
    'ts-transition-all-class',
    'ts-transition-all-class',
    'ts-transition-all-class',
  ])
  assert.deepEqual(res.hazards.map(h => h.line), [3, 4, 8])
})

test('catches synchronous layout reads and configured extraRootContainerRefs CSS var writes inside onResize callbacks', () => {
  const tsx = `
import { useCallback, useRef } from "react"
export function BadShell() {
  const frameRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLDivElement>(null)
  const applyWidth = useCallback((w: number) => {
    frameRef.current?.style.setProperty("--desktop-sidebar-width", \`\${w}px\`)
  }, [])
  const onSidebarResize = useCallback(() => {
    const w = sidebarRef.current?.getBoundingClientRect().width ?? 0
    applyWidth(w)
  }, [applyWidth])
  return <ResizablePanel onResize={onSidebarResize} />
}
export function GoodShell() {
  const frameRef = useRef<HTMLDivElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const isResizingRef = useRef(false)
  const onSidebarResize = useCallback((size: { inPixels: number }) => {
    if (isResizingRef.current) {
      panelRef.current?.style.setProperty("--local-width", \`\${size.inPixels}px\`)
      return
    }
    frameRef.current?.style.setProperty("--settled-width", \`\${size.inPixels}px\`)
  }, [])
  return <ResizablePanel onResize={onSidebarResize} />
}
`
  const withoutExtra = analyzeSourceContent('ui/components/shell.tsx', tsx)
  assert.deepEqual(withoutExtra.hazards.map(h => h.ruleId), [
    'ts-sync-layout-read-in-resize-callback',
  ])

  const withExtra = analyzeSourceContent('ui/components/shell.tsx', tsx, {
    extraRootContainerRefs: ['frameRef.current'],
  })
  assert.deepEqual(withExtra.hazards.map(h => h.ruleId), [
    'ts-sync-layout-read-in-resize-callback',
    'ts-root-css-var-in-resize-callback',
  ])
})

test('catches synchronous layout reads and root CSS variable writes inside pointermove listeners while allowing viewport resize reads', () => {
  const tsx = `
import { useEffect, useRef } from "react"
export function DragListeners() {
  const boxRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onMove = () => {
      const w = boxRef.current?.getBoundingClientRect().width ?? 0
      document.documentElement.style.setProperty("--sidebar-w", \`\${w}px\`)
    }
    const onViewportResize = () => {
      boxRef.current?.getBoundingClientRect()
    }
    window.addEventListener("pointermove", onMove)
    window.addEventListener("resize", onViewportResize)
    return () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("resize", onViewportResize)
    }
  }, [])
  return null
}
`
  const res = analyzeSourceContent('ui/components/drag-listeners.tsx', tsx)
  assert.deepEqual(res.hazards.map(h => h.ruleId), [
    'ts-sync-layout-read-in-resize-callback',
    'ts-root-css-var-in-resize-callback',
  ])
})

test('analyzeSourceTree scans override maps and filters test/story files', () => {
  assert.equal(isProductionUiSourceFile('ui/components/panel.tsx'), true)
  assert.equal(isProductionUiSourceFile('ui/components/panel.dom.test.tsx'), false)
  assert.equal(isProductionUiSourceFile('ui/stories/panel.stories.tsx'), false)

  const tree = analyzeSourceTree(
    '/repo',
    {
      'ui/a.tsx': 'export const A = () => <div className="transition-opacity" />',
      'ui/b.tsx': 'export const B = () => <div className="transition-all" />',
    },
  )
  assert.equal(tree.filesScanned, 2)
  assert.equal(tree.hazards.length, 1)
  assert.equal(tree.hazards[0].ruleId, 'ts-transition-all-class')
})

test('catches non-composited Tailwind transition-[...], [transition:...], and inline JSX style transitions while allowing GPU/cheap utilities', () => {
  const tsx = `
import { cn } from "@/lib/utils"
export function Transitions({ active }: { active: boolean }) {
  return (
    <div>
      <span className="transition-[transform,opacity] transition-colors transition-opacity duration-150" />
      <span className="motion-reduce:transition-[height] transition-[color,border-radius,transform]" />
      <span className="transition-[height] duration-150" />
      <span className={[active ? "transition-[color,box-shadow,transform]" : "transition-colors"].join(" ")} />
      <span className={cn("grid transition-[grid-template-rows,opacity]")} />
      <span className="[transition:transform_200ms_ease,height_150ms]" />
      <span style={{ transition: "opacity 150ms ease, filter 200ms ease" }} />
      <span style={{ transitionProperty: "grid-template-rows, opacity" }} />
      <span style={{ transition: "transform 150ms ease, opacity 150ms ease" }} />
    </div>
  )
}
const motionConfig = { transition: { duration: 0.4, ease: "easeOut" } }
`
  const res = analyzeSourceContent('ui/components/transitions.tsx', tsx)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.classToken, h.offendingProperties]),
    [
      ['ts-non-composited-transition-class', 'transition-[height]', ['height']],
      ['ts-non-composited-transition-class', 'transition-[color,box-shadow,transform]', ['box-shadow']],
      ['ts-non-composited-transition-class', 'transition-[grid-template-rows,opacity]', ['grid-template-rows']],
      ['ts-non-composited-transition-class', '[transition:transform_200ms_ease,height_150ms]', ['height']],
      ['ts-non-composited-transition-class', 'style:transition=opacity 150ms ease, filter 200ms ease', ['filter']],
      ['ts-non-composited-transition-class', 'style:transitionProperty=grid-template-rows, opacity', ['grid-template-rows']],
    ],
  )
})

test('enforces shrinking multiset legacyNonCompositedTransitionClasses allowlist and flags stale entries in analyzeSourceTree', () => {
  const files = {
    'ui/a.tsx': 'export const A = () => <div className="transition-[height]" />',
    'ui/b.tsx': 'export const B = () => <div className="transition-[color,box-shadow]" />',
  }

  const exact = analyzeSourceTree('/repo', files, {
    legacyNonCompositedTransitionClasses: [
      'ui/a.tsx::transition-[height]',
      'ui/b.tsx::transition-[color,box-shadow]',
    ],
  })
  assert.equal(exact.hazards.length, 0)

  const stale = analyzeSourceTree('/repo', files, {
    legacyNonCompositedTransitionClasses: [
      'ui/a.tsx::transition-[height]',
      'ui/b.tsx::transition-[color,box-shadow]',
      'ui/c.tsx::transition-[filter]',
    ],
  })
  assert.deepEqual(
    stale.hazards.map(h => [h.ruleId, h.target]),
    [['ts-stale-legacy-transition-allowlist', 'ui/c.tsx::transition-[filter]']],
  )

  const duplicated = analyzeSourceTree(
    '/repo',
    {
      'ui/a.tsx': 'export const A = () => <><div className="transition-[height]" /><div className="transition-[height]" /></>',
    },
    {
      legacyNonCompositedTransitionClasses: ['ui/a.tsx::transition-[height]'],
    },
  )
  assert.deepEqual(
    duplicated.hazards.map(h => [h.ruleId, h.allowKey]),
    [['ts-non-composited-transition-class', 'ui/a.tsx::transition-[height]']],
  )
})

test('catches Tailwind ! modifiers, * / ** / @container variants, arbitrary bezier transition, and TS cast/template/logical inline styles', () => {
  const tsx = `
import type { CSSProperties } from "react"
export function EdgeTransitions({ on, d }: { on: boolean; d: number }) {
  return (
    <div>
      <span className="motion-reduce:!transition-[height] motion-reduce:transition-[height]!" />
      <span className="!transition-[height] hover:!transition-[max-height] transition-[height]!" />
      <span className="![transition:height_200ms] [transition:height_200ms]! [transition:200ms_cubic-bezier(0.2,_0.8,_0.2,_1)_height]" />
      <span className="*:transition-[height] **:transition-[width] @md:transition-[padding]" />
      <div style={{ "--x": 1, transition: "height 200ms ease" } as CSSProperties} />
      <div style={{ transition: "width 150ms ease" } satisfies CSSProperties} />
      <div style={{ transition: \`height \${d}ms ease\` }} />
      <div style={{ transition: \`\${on ? "height" : "opacity"} 200ms ease\` }} />
      <div style={{ transition: on && "filter 180ms ease" }} />
      <div style={{ transition: \`opacity \${d}ms ease, transform \${d}ms ease\` }} />
    </div>
  )
}
`
  const res = analyzeSourceContent('ui/components/edge-transitions.tsx', tsx)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.classToken, h.offendingProperties]),
    [
      ['ts-non-composited-transition-class', '!transition-[height]', ['height']],
      ['ts-non-composited-transition-class', 'hover:!transition-[max-height]', ['max-height']],
      ['ts-non-composited-transition-class', 'transition-[height]!', ['height']],
      ['ts-non-composited-transition-class', '![transition:height_200ms]', ['height']],
      ['ts-non-composited-transition-class', '[transition:height_200ms]!', ['height']],
      ['ts-non-composited-transition-class', '[transition:200ms_cubic-bezier(0.2,_0.8,_0.2,_1)_height]', ['height']],
      ['ts-non-composited-transition-class', '*:transition-[height]', ['height']],
      ['ts-non-composited-transition-class', '**:transition-[width]', ['width']],
      ['ts-non-composited-transition-class', '@md:transition-[padding]', ['padding']],
      ['ts-non-composited-transition-class', 'style:transition=height 200ms ease', ['height']],
      ['ts-non-composited-transition-class', 'style:transition=width 150ms ease', ['width']],
      ['ts-non-composited-transition-class', 'style:transition=height 0ms ease', ['height']],
      ['ts-non-composited-transition-class', 'style:transition=height 200ms ease', ['height']],
      ['ts-non-composited-transition-class', 'style:transition=filter 180ms ease', ['filter']],
    ],
  )
})

test('parses pathological repeated spaces and variant colons in linear time without ReDoS backtracking', () => {
  const repeatedColons = 'a:'.repeat(10_000)
  const repeatedSpaces = ' '.repeat(20_000)
  const tsx = `export const X = () => <div className="${repeatedColons}transition-opacity${repeatedSpaces}hover:transition-[height]" />`
  const start = performance.now()
  const res = analyzeSourceContent('ui/components/stress.tsx', tsx)
  const elapsedMs = performance.now() - start
  assert.ok(elapsedMs < 500, `expected linear-time parsing (<500ms), got ${elapsedMs.toFixed(1)}ms`)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.classToken, h.offendingProperties]),
    [['ts-non-composited-transition-class', 'hover:transition-[height]', ['height']]],
  )
})

test('does not misclassify dynamic property template literal as implicit all while still catching explicit non-composited properties', () => {
  const tsx = `
export function DynamicProp({ prop, dur }: { prop: string; dur: string }) {
  return (
    <div>
      <div style={{ transition: \`\${prop} 200ms ease\` }} />
      <div style={{ transition: \`height \${dur}\` }} />
    </div>
  )
}
`
  const res = analyzeSourceContent('ui/components/dynamic-prop.tsx', tsx)
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.offendingProperties]),
    [['ts-non-composited-transition-class', ['height']]],
  )
})

test('catches resting list-row will-change, ! modifiers, bypasses, inline willChange, and TSX scroll-list blur', () => {
  const tsx = `
export function Row({
  isDragging,
  isOpen,
  prefersReducedMotion,
}: {
  isDragging: boolean
  isOpen: boolean
  prefersReducedMotion: boolean
}) {
  return (
    <div>
      <div className={isDragging && "will-change-transform"} />
      <div className={isDragging ? "will-change-transform" : "opacity-100"} />
      <div className={!isDragging ? "opacity-100" : "will-change-transform"} />
      <div className="hover:will-change-transform data-[dragging=true]:will-change-transform will-change-[auto]" />
      <div style={{ willChange: "auto" }} />
      <div className={!isDragging && "will-change-transform"} />
      <div className={isDragging ? "opacity-50" : "will-change-opacity"} />
      <div className={prefersReducedMotion && "will-change-transform"} />
      <div className="data-[slot=row]:will-change-transform data-[dragging=false]:will-change-transform" />
      <div className={isOpen && "!will-change-transform"} />
      <div className="will-change-transform! will-change-[transform,height]" />
      <div style={{ willChange: "transform, padding-block" }} />
    </div>
  )
}
`
  const res = analyzeSourceContent('ui/sidebar/row.tsx', tsx, {
    listRowFilePatterns: ['ui/sidebar/'],
  })
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.classToken, h.offendingProperties ?? null]),
    [
      ['css-list-row-permanent-will-change', 'will-change-transform', null],
      ['css-list-row-permanent-will-change', 'will-change-opacity', null],
      ['css-list-row-permanent-will-change', 'will-change-transform', null],
      ['css-list-row-permanent-will-change', 'data-[slot=row]:will-change-transform', null],
      ['css-list-row-permanent-will-change', 'data-[dragging=false]:will-change-transform', null],
      ['css-list-row-permanent-will-change', '!will-change-transform', null],
      ['css-list-row-permanent-will-change', 'will-change-transform!', null],
      ['css-will-change-layout-prop', 'will-change-[transform,height]', ['height']],
      ['css-list-row-permanent-will-change', 'will-change-[transform,height]', null],
      ['css-will-change-layout-prop', 'style:willChange=transform, padding-block', ['padding-block']],
      ['css-list-row-permanent-will-change', 'style:willChange=transform, padding-block', null],
    ],
  )

  const cardTsx = `
export function Card() {
  return (
    <div>
      <div className="rounded-xl backdrop-blur-md" />
      <div className="rounded-xl backdrop-blur-4xl backdrop-blur-glass" />
      <div className="rounded-xl backdrop-blur-[12px]" />
      <div className="rounded-xl [backdrop-filter:blur(12px)] [-webkit-backdrop-filter:blur(12px)]" />
      <div className="rounded-xl backdrop-blur-none backdrop-blur-[0px] [backdrop-filter:blur(0px)]" />
      <div className="fixed inset-0 backdrop-blur-lg [backdrop-filter:blur(12px)]" />
      <div style={{ backdropFilter: "blur(14px)", WebkitBackdropFilter: "blur(0px)" }} />
    </div>
  )
}
`
  const cardRes = analyzeSourceContent('ui/messages/media/artifact-card.tsx', cardTsx, {
    scrollListCardFilePatterns: ['ui/messages/media/'],
  })
  assert.deepEqual(
    cardRes.hazards.map(h => [h.ruleId, h.classToken]),
    [
      ['css-scroll-list-backdrop-blur', 'backdrop-blur-md'],
      ['css-scroll-list-backdrop-blur', 'backdrop-blur-4xl'],
      ['css-scroll-list-backdrop-blur', 'backdrop-blur-glass'],
      ['css-scroll-list-backdrop-blur', 'backdrop-blur-[12px]'],
      ['css-scroll-list-backdrop-blur', '[backdrop-filter:blur(12px)]'],
      ['css-scroll-list-backdrop-blur', '[-webkit-backdrop-filter:blur(12px)]'],
      ['css-scroll-list-backdrop-blur', 'style:backdropFilter=blur(14px)'],
    ],
  )
})

test('blocks arbitrary [will-change:*] and boolean/comparison guard bypasses while preserving valid guards', () => {
  const tsx = `
export function GuardedRow({
  isDragging,
  isSwiping,
  isReady,
  showRow,
  swipeState,
  dragState,
}: {
  isDragging: boolean
  isSwiping: boolean
  isReady: boolean
  showRow: boolean
  swipeState: { phase: string }
  dragState: object | null
}) {
  return (
    <div>
      <div className="motion-reduce:will-change-transform motion-reduce:[will-change:height]" />
      <div className="hover:[will-change:transform] [will-change:auto]" />
      <div className={isDragging && showRow && "will-change-transform"} />
      <div className={(isDragging || isSwiping) && "will-change-transform"} />
      <div className={swipeState.phase !== "idle" && "will-change-transform"} />
      <div className={swipeState.phase === "idle" ? "opacity-100" : "will-change-transform"} />
      <div className={isDragging === true && "will-change-transform"} />
      <div className={dragState !== null && "will-change-transform"} />
      <div className={!isDragging && !isSwiping ? "opacity-100" : "will-change-transform"} />
      <div className="rounded [will-change:height]" />
      <div className="rounded [will-change:transform]" />
      <div className={!isDragging && showRow && "will-change-transform"} />
      <div className={(isDragging || isReady) && "will-change-transform"} />
      <div className={swipeState.phase === "idle" && "will-change-transform"} />
      <div className={isDragging === false && "will-change-transform"} />
      <div className={dragState === null && "will-change-transform"} />
      <div className={!(isDragging || isReady) ? "opacity-100" : "will-change-transform"} />
      <div className={!isDragging && !isReady ? "opacity-100" : "will-change-transform"} />
    </div>
  )
}
`
  const res = analyzeSourceContent('ui/sidebar/guarded-row.tsx', tsx, {
    listRowFilePatterns: ['ui/sidebar/'],
  })
  assert.deepEqual(
    res.hazards.map(h => [h.ruleId, h.classToken, h.offendingProperties ?? null]),
    [
      ['css-will-change-layout-prop', '[will-change:height]', ['height']],
      ['css-list-row-permanent-will-change', '[will-change:height]', null],
      ['css-list-row-permanent-will-change', '[will-change:transform]', null],
      ['css-list-row-permanent-will-change', 'will-change-transform', null],
      ['css-list-row-permanent-will-change', 'will-change-transform', null],
      ['css-list-row-permanent-will-change', 'will-change-transform', null],
      ['css-list-row-permanent-will-change', 'will-change-transform', null],
      ['css-list-row-permanent-will-change', 'will-change-transform', null],
      ['css-list-row-permanent-will-change', 'will-change-transform', null],
      ['css-list-row-permanent-will-change', 'will-change-transform', null],
    ],
  )
})
