"use client"

import { useCommunityPreviewNavigation } from "./community-preview-navigation"
import { useCallback, useEffect, useRef, type ComponentProps } from "react"
import { createStore, useSelector } from "@tanstack/react-store"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { prepareNavigationMetadata } from "@/lib/community/navigation/navigation-metadata"
import { useOptionalDesktopTabActions } from "@/contexts/community/desktop-tabs"

const absentLifecycle = createStore({ active: true, generation: 0 })
type Props = ComponentProps<"a"> & {
  href: string
  onActivate: () => void
  prefetchMode?: "intent" | "visible"
  active?: boolean
  navigationDisabled?: boolean
}

export function CommunityNavigationLink({
  href, onActivate, prefetchMode = "intent", active = false, navigationDisabled = false,
  onPointerEnter, onFocus, onPointerDown, onMouseDown, onAuxClick, onClick, ...props
}: Props) {
  const preview = useCommunityPreviewNavigation()
  const desktopTabs = useOptionalDesktopTabActions()
  const registry = useOptionalCommunityDbRegistry()
  const lifecycle = useSelector(registry?.runtime.lifecycle ?? absentLifecycle, state => state)
  const warmed = useRef<{ href: string; registry: typeof registry; generation: number } | null>(null)
  const enabled = lifecycle.active && !navigationDisabled
  const warm = useCallback(() => {
    if (preview || !enabled || active || warmed.current?.href === href
      && warmed.current.registry === registry && warmed.current.generation === lifecycle.generation) return
    warmed.current = { href, registry, generation: lifecycle.generation }
    if (registry) void prepareNavigationMetadata(registry.queryClient, href)
  }, [active, enabled, href, lifecycle.generation, preview, registry])
  useEffect(() => { if (prefetchMode === "visible") warm() }, [prefetchMode, warm])

  if (preview) return <a {...props} href="#product" aria-current={active ? "page" : props["aria-current"]}
    onClick={event => { event.preventDefault(); if (enabled) onActivate() }} />

  return <a {...props} href={href} aria-current={active ? "page" : props["aria-current"]}
    onPointerEnter={event => { onPointerEnter?.(event); if (!event.defaultPrevented) warm() }}
    onFocus={event => { onFocus?.(event); if (!event.defaultPrevented) warm() }}
    onPointerDown={event => { onPointerDown?.(event); if (!event.defaultPrevented && event.pointerType === "touch") warm() }}
    onMouseDown={event => {
      onMouseDown?.(event)
      if (!event.defaultPrevented && enabled && desktopTabs && event.button === 1) {
        event.preventDefault()
      }
    }}
    onAuxClick={event => {
      onAuxClick?.(event)
      if (!enabled || event.defaultPrevented || !desktopTabs || event.button !== 1) return
      if ((props.target && props.target !== "_self") || event.currentTarget.hasAttribute("download")) return
      event.preventDefault()
      desktopTabs.openInTab(href, { activate: event.shiftKey })
    }}
    onClick={event => {
      onClick?.(event)
      if (!enabled) { event.preventDefault(); return }
      if (event.defaultPrevented || event.button !== 0 || event.altKey
        || props.target && props.target !== "_self" || event.currentTarget.hasAttribute("download")) return
      if (event.metaKey || event.ctrlKey) {
        if (!desktopTabs) return
        event.preventDefault()
        desktopTabs.openInTab(href, { activate: event.shiftKey })
        return
      }
      if (event.shiftKey) return
      event.preventDefault()
      onActivate()
    }} />
}
