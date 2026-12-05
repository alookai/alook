import test from 'node:test'
import assert from 'node:assert/strict'
import { analyzeSourceContent } from './source-analyzer.mjs'

test('catches ThemeColorSync-class global document.body subtree MutationObserver and root style observer', () => {
  const tsx = `
import { useEffect } from "react"
export function BadThemeSync() {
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
  const res = analyzeSourceContent('src/web/src/components/bad-theme-sync.tsx', tsx)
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
  const res = analyzeSourceContent('src/web/src/components/good-theme.tsx', tsx)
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
  const res = analyzeSourceContent('src/web/src/components/indicator.tsx', tsx)
  assert.equal(res.hazards.length, 3)
  assert.deepEqual(res.hazards.map(h => h.ruleId), [
    'ts-transition-all-class',
    'ts-transition-all-class',
    'ts-transition-all-class',
  ])
  assert.deepEqual(res.hazards.map(h => h.line), [3, 4, 8])
})

test('catches synchronous layout reads and root CSS variable writes inside onResize callbacks', () => {
  const tsx = `
import { useCallback, useRef } from "react"
export function BadShell() {
  const shellBodyRef = useRef<HTMLDivElement>(null)
  const sidebarRef = useRef<HTMLDivElement>(null)
  const applyWidth = useCallback((w: number) => {
    shellBodyRef.current?.style.setProperty("--community-desktop-sidebar-width", \`\${w}px\`)
  }, [])
  const onSidebarResize = useCallback(() => {
    const w = sidebarRef.current?.getBoundingClientRect().width ?? 0
    applyWidth(w)
  }, [applyWidth])
  return <ResizablePanel onResize={onSidebarResize} />
}
export function GoodShell() {
  const shellBodyRef = useRef<HTMLDivElement>(null)
  const userBarRef = useRef<HTMLDivElement>(null)
  const isResizingRef = useRef(false)
  const onSidebarResize = useCallback((size: { inPixels: number }) => {
    if (isResizingRef.current) {
      userBarRef.current?.style.setProperty("--local-width", \`\${size.inPixels}px\`)
      return
    }
    shellBodyRef.current?.style.setProperty("--settled-width", \`\${size.inPixels}px\`)
  }, [])
  return <ResizablePanel onResize={onSidebarResize} />
}
`
  const res = analyzeSourceContent('src/web/src/components/shell.tsx', tsx)
  assert.deepEqual(res.hazards.map(h => h.ruleId), [
    'ts-sync-layout-read-in-resize-callback',
    'ts-root-css-var-in-resize-callback',
  ])
})

test('catches synchronous layout reads and root CSS variable writes inside pointermove listeners while allowing viewport resize geometry reads', () => {
  const tsx = `
import { useEffect, useRef } from "react"
export function DragListeners() {
  const shellBodyRef = useRef<HTMLDivElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onMove = () => {
      const w = boxRef.current?.getBoundingClientRect().width ?? 0
      shellBodyRef.current?.style.setProperty("--sidebar-w", \`\${w}px\`)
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
  const res = analyzeSourceContent('src/web/src/components/drag-listeners.tsx', tsx)
  assert.deepEqual(res.hazards.map(h => h.ruleId), [
    'ts-sync-layout-read-in-resize-callback',
    'ts-root-css-var-in-resize-callback',
  ])
})
