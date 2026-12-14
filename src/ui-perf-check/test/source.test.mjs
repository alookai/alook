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
      <span className="transition-[width,opacity] duration-150" />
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
