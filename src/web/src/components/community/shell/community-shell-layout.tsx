"use client"

import {
  useCallback,
  useInsertionEffect,
  useImperativeHandle,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react"
import { flushSync } from "react-dom"
import {
  useDefaultLayout,
  type GroupImperativeHandle,
  type PanelImperativeHandle,
  type PanelSize,
} from "react-resizable-panels"
import { AppSurface } from "@/components/ui/app-surface"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import { useStaggeredMobileBackground } from "@/hooks/use-deferred-mount"
import type { Breakpoint } from "@/hooks/use-mobile"
import type { CommunitySurface } from "@/lib/community/navigation/community-route"
import { cn } from "@/lib/utils"
import {
  COMMUNITY_RAIL_WIDTH,
  COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE,
  COMMUNITY_LAYOUT_PREPAINT_SIDEBAR_WIDTH,
  COMMUNITY_LAYOUT_PREPAINT_USER_BAR_WIDTH,
  COMMUNITY_SIDEBAR_DEFAULT_WIDTH,
  COMMUNITY_SIDEBAR_MAX_WIDTH,
  COMMUNITY_SIDEBAR_MIN_WIDTH,
  COMMUNITY_SEPARATOR_WIDTH,
  desktopSidebarRestoreTarget,
  desktopUserBarInitialOverlayCssWidth,
  desktopUserBarOverlayWidth,
  resolveCommunityUserBarClearancePx,
} from "./shell-frame-geometry"
import { useCommunityPreviewNavigation } from "./community-preview-navigation"
import { Shell } from "./shell"
import { MobilePageMotionContext, type MobileEntryMotion } from "@/contexts/community/mobile-page-motion"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { getThemeScopeDomProps, type ResolvedThemeScope } from "@/lib/theme/pack-contract"
import { useThemePackDecorations } from "@/lib/theme/pack-decorations"
import { useScopedThemeHost } from "@/lib/theme/theme-context"
import {
  ThemeScopeProvider,
  useHydratedThemeScope,
  useShellThemeScope,
  useSyncShellActiveSidebarSeam,
} from "@/lib/theme/theme-scope"
import styles from "./community-shell-layout.module.css"

const SHELL_SURFACE_CLASS = "rounded-tl-xl rounded-tr-none rounded-br-none rounded-bl-none ring-0 border-l border-t border-border/40 shadow-none"
const DESKTOP_PREPAINT_MEDIA_QUERY = "(min-width: 640px)"
const communityLayoutStorage: Pick<Storage, "getItem" | "setItem"> = {
  getItem: (key) => typeof localStorage === "undefined" ? null : localStorage.getItem(key),
  setItem: (key, value) => {
    if (typeof localStorage !== "undefined") localStorage.setItem(key, value)
  },
}

type CommunityShellLayoutProps = {
  focused?: boolean
  breakpoint: Breakpoint
  surface: CommunitySurface
  rail: ReactNode
  sidebar: ReactNode
  main: ReactNode
  userBar: ReactNode
  userBarClearancePx?: number
  overlays?: ReactNode
  busy?: boolean
  label?: string
  routeKind?: string
  testId?: string
  preserveHiddenMobileModules?: boolean
  motionKey?: string
  mobileMotionRef?: RefObject<MobileEntryMotion | null>
  shellThemeScope?: ResolvedThemeScope | null
  serverThemeScope?: ResolvedThemeScope | null
}

type PendingDesktopRestore = {
  target: number | string
  animationFrame: number | null
  attempts: number
}

const DESKTOP_RESTORE_PIXEL_EPSILON = 1 + (1 / 64)
const DESKTOP_RESTORE_PERCENTAGE_EPSILON = 0.01
const MAX_DESKTOP_RESTORE_ATTEMPTS = 5

function constrainDesktopGeometry(target: number | string) {
  const root = document.documentElement
  if (typeof target === "number") {
    root.style.setProperty(COMMUNITY_LAYOUT_PREPAINT_SIDEBAR_WIDTH, `${target}px`)
    root.style.setProperty(
      COMMUNITY_LAYOUT_PREPAINT_USER_BAR_WIDTH,
      `${desktopUserBarOverlayWidth(target)}px`,
    )
  }
  root.setAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE, "")
}

function releaseDesktopGeometryConstraint() {
  document.documentElement.removeAttribute(COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE)
}

/** The single geometry owner for authenticated and session-pending community shells. */
export function CommunityShellLayout({
  focused = false,
  breakpoint,
  surface,
  rail,
  sidebar,
  main,
  userBar,
  userBarClearancePx,
  overlays,
  busy,
  label,
  routeKind,
  testId,
  preserveHiddenMobileModules = false,
  motionKey = "detail",
  mobileMotionRef,
  shellThemeScope = null,
  serverThemeScope = null,
}: CommunityShellLayoutProps) {
  const preview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const defaultShellScope = useShellThemeScope()
  const hydratedShellScope = useHydratedThemeScope(shellThemeScope)
  const hydratedServerScope = useHydratedThemeScope(serverThemeScope)
  const shellScope = hydratedShellScope ?? defaultShellScope
  const contentScope = hydratedServerScope ?? shellScope
  const scopedThemeActive = hydratedClient || Boolean(hydratedShellScope) || Boolean(hydratedServerScope)
  useScopedThemeHost(scopedThemeActive)
  const shellScopeDomProps = useMemo(
    () => (scopedThemeActive ? getThemeScopeDomProps(shellScope) : undefined),
    [scopedThemeActive, shellScope],
  )
  const contentScopeDomProps = useMemo(
    () => (scopedThemeActive ? getThemeScopeDomProps(contentScope) : undefined),
    [contentScope, scopedThemeActive],
  )
  const decorations = useThemePackDecorations(contentScope.packId)
  const SidebarBackdrop = decorations?.sidebarBackdrop
  const SidebarFooter = decorations?.sidebarFooter
  const MainBackdrop = decorations?.mainBackdrop
  const shellRootRef = useRef<HTMLDivElement>(null)
  const appSurfaceRef = useRef<HTMLElement>(null)
  useSyncShellActiveSidebarSeam({
    shellRootRef,
    surfaceRef: appSurfaceRef,
    active: Boolean(hydratedServerScope) && shellScope.mode === contentScope.mode,
    revisionKey: contentScope.revisionKey,
  })
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: preview ? "landing-workspace" : "community-shell",
    onlySaveAfterUserInteractions: true,
    storage: communityLayoutStorage,
  })
  const persistedSidebarPercentage = hydratedClient
    ? defaultLayout?.sidebar
    : undefined
  const mainContentRef = useRef<HTMLDivElement>(null)
  const sidebarPanelRef = useRef<HTMLDivElement>(null)
  const animationRef = useRef<Animation | null>(null)
  const sidebarAnimationRef = useRef<Animation | null>(null)
  const exitRef = useRef<Promise<boolean> | null>(null)
  const exitAnimationRef = useRef<Animation | null>(null)
  const motion = useMemo<MobileEntryMotion>(() => ({
    pauseEntry: () => {
      if (!exitRef.current && animationRef.current?.playState === "running") {
        animationRef.current.pause()
        sidebarAnimationRef.current?.pause()
      }
    },
    resumeEntry: () => {
      if (!exitRef.current && animationRef.current?.playState === "paused") {
        animationRef.current.play()
        sidebarAnimationRef.current?.play()
      }
    },
    isExiting: () => exitRef.current !== null,
    resetExit: () => {
      if (animationRef.current === exitAnimationRef.current) {
        animationRef.current?.cancel()
        animationRef.current = null
        sidebarAnimationRef.current?.cancel()
        sidebarAnimationRef.current = null
      }
    },
    exitEntry: () => {
      if (exitRef.current) return exitRef.current
      const element = mainContentRef.current
      if (!element?.animate) return Promise.resolve(false)
      const transform = getComputedStyle(element).transform
      animationRef.current?.cancel()
      sidebarAnimationRef.current?.cancel()
      sidebarAnimationRef.current = null
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches
      const duration = reduced ? 100 : 240
      const easing = reduced ? "ease-out" : "cubic-bezier(0.32, 0.72, 0, 1)"
      const animation = element.animate(reduced
        ? [{ opacity: 1 }, { opacity: 0 }]
        : [{ transform }, { transform: "translate3d(100vw, 0, 0)" }], {
        duration,
        easing,
        fill: "forwards",
      })
      animationRef.current = animation
      exitAnimationRef.current = animation
      const sidebarElement = sidebarPanelRef.current
      if (!reduced && sidebarElement?.animate) {
        const sidebarAnim = sidebarElement.animate(
          [
            { transform: "translate3d(-24%, 0, 0)", opacity: 0.88 },
            { transform: "translate3d(0, 0, 0)", opacity: 1 },
          ],
          { duration, easing },
        )
        sidebarAnimationRef.current = sidebarAnim
        const clearSidebar = () => {
          sidebarAnim.removeEventListener?.("finish", clearSidebar)
          sidebarAnim.removeEventListener?.("cancel", clearSidebar)
          if (sidebarAnimationRef.current === sidebarAnim) sidebarAnimationRef.current = null
        }
        sidebarAnim.addEventListener?.("finish", clearSidebar, { once: true })
        sidebarAnim.addEventListener?.("cancel", clearSidebar, { once: true })
      }
      const result = animation.finished.then(() => true, () => false).finally(() => {
        if (exitRef.current === result) exitRef.current = null
      })
      exitRef.current = result
      return result
    },
  }), [])
  const previousSurfaceRef = useRef({ breakpoint, surface })
  const [entryState, setEntryState] = useState({ breakpoint, surface, motionKey, handled: false })
  const enteringDetail = breakpoint === "mobile" && surface === "detail"
    && entryState.breakpoint === "mobile" && entryState.surface === "list"
  const entryHandled = breakpoint === "mobile" && surface === "detail"
    && (enteringDetail || entryState.motionKey === motionKey && entryState.handled)
  const shouldSyncEntryState = breakpoint === "mobile"
    ? (entryState.breakpoint !== breakpoint || entryState.surface !== surface || entryState.motionKey !== motionKey)
    : (entryState.breakpoint === "mobile" || entryState.handled)
  if (shouldSyncEntryState) {
    setEntryState({ breakpoint, surface, motionKey, handled: entryHandled })
  }

  useImperativeHandle<MobileEntryMotion | null, MobileEntryMotion | null>(mobileMotionRef, () => entryHandled && mainContentRef.current?.animate ? motion : null, [entryHandled, motion])
  const pageMotion = useMemo(() => ({ ...motion, entryHandled }), [entryHandled, motion])

  useLayoutEffect(() => {
    const shouldEnter = breakpoint === "mobile" && surface === "detail"
      && previousSurfaceRef.current.breakpoint === "mobile"
      && previousSurfaceRef.current.surface === "list"
    previousSurfaceRef.current = { breakpoint, surface }
    if (!shouldEnter) return
    const element = mainContentRef.current
    if (!element?.animate) return
    const preference = window.matchMedia("(prefers-reduced-motion: reduce)")
    const duration = preference.matches ? 100 : 280
    const easing = preference.matches ? "ease-out" : "cubic-bezier(0.32, 0.72, 0, 1)"
    const animation = element.animate(preference.matches
      ? [{ opacity: 0 }, { opacity: 1 }]
      : [{ transform: "translate3d(100vw, 0, 0)" }, { transform: "translate3d(0, 0, 0)" }], {
      duration,
      easing,
    })
    animationRef.current = animation
    const sidebarElement = sidebarPanelRef.current
    if (!preference.matches && sidebarElement?.animate) {
      sidebarAnimationRef.current?.cancel()
      const sidebarAnim = sidebarElement.animate(
        [
          { transform: "translate3d(0, 0, 0)", opacity: 1 },
          { transform: "translate3d(-24%, 0, 0)", opacity: 0.88 },
        ],
        { duration, easing },
      )
      sidebarAnimationRef.current = sidebarAnim
      const clearSidebar = () => {
        sidebarAnim.removeEventListener?.("finish", clearSidebar)
        sidebarAnim.removeEventListener?.("cancel", clearSidebar)
        if (sidebarAnimationRef.current === sidebarAnim) sidebarAnimationRef.current = null
      }
      sidebarAnim.addEventListener?.("finish", clearSidebar, { once: true })
      sidebarAnim.addEventListener?.("cancel", clearSidebar, { once: true })
    }
    const reduceMotion = () => {
      if (preference.matches) {
        animationRef.current?.finish()
        sidebarAnimationRef.current?.finish()
      }
    }
    preference.addEventListener?.("change", reduceMotion)
    return () => {
      preference.removeEventListener?.("change", reduceMotion)
      animationRef.current?.cancel()
      animationRef.current = null
      sidebarAnimationRef.current?.cancel()
      sidebarAnimationRef.current = null
    }
  }, [breakpoint, surface, motionKey])

  const shellBodyRef = useRef<HTMLDivElement>(null)
  const panelGroupHandleRef = useRef<GroupImperativeHandle | null>(null)
  const sidebarPanelHandleRef = useRef<PanelImperativeHandle | null>(null)
  const resizeHandleRef = useRef<HTMLDivElement>(null)
  const userBarOverlayRef = useRef<HTMLDivElement>(null)
  const committedBreakpointRef = useRef<Breakpoint>(breakpoint)
  const renderedBreakpointRef = useRef<Breakpoint>(breakpoint)
  const desktopSidebarWidthRef = useRef<number | undefined>(undefined)
  const isResizingRef = useRef(false)
  const pendingDesktopRestoreRef = useRef<PendingDesktopRestore | null>(null)
  const hydratedLayoutAppliedRef = useRef(false)
  const [committedDesktopSidebarWidth, setCommittedDesktopSidebarWidth] = useState<number | null>(null)

  const setDesktopUserBarWidth = useCallback((sidebarWidth: number) => {
    userBarOverlayRef.current?.style.setProperty(
      "--community-desktop-user-bar-width",
      `${desktopUserBarOverlayWidth(sidebarWidth)}px`,
    )
  }, [])

  const applyDesktopSidebarWidth = useCallback((sidebarWidth: number) => {
    if (!Number.isFinite(sidebarWidth) || sidebarWidth <= 0) return
    const clampedWidth = Math.min(
      COMMUNITY_SIDEBAR_MAX_WIDTH,
      Math.max(COMMUNITY_SIDEBAR_MIN_WIDTH, sidebarWidth),
    )
    desktopSidebarWidthRef.current = clampedWidth
    setDesktopUserBarWidth(clampedWidth)
    setCommittedDesktopSidebarWidth((current) => (current === clampedWidth ? current : clampedWidth))
    const body = shellBodyRef.current
    if (body) {
      body.style.setProperty("--community-desktop-sidebar-width", `${clampedWidth}px`)
      if (
        renderedBreakpointRef.current === "desktop"
        && pendingDesktopRestoreRef.current === null
      ) {
        body.setAttribute("data-community-sidebar-locked", "true")
      }
    }
  }, [setDesktopUserBarWidth])

  const setDesktopSidebarResizing = useCallback((active: boolean) => {
    const wasResizing = isResizingRef.current
    isResizingRef.current = active
    const body = shellBodyRef.current
    if (!body) return
    if (active) {
      body.setAttribute("data-community-sidebar-resizing", "true")
      return
    }
    if (
      wasResizing
      && renderedBreakpointRef.current === "desktop"
      && pendingDesktopRestoreRef.current === null
    ) {
      const measured = sidebarPanelRef.current?.getBoundingClientRect().width
      const settledWidth = measured && measured > 0
        ? measured
        : desktopSidebarWidthRef.current
      if (settledWidth !== undefined) applyDesktopSidebarWidth(settledWidth)
    }
    body.removeAttribute("data-community-sidebar-resizing")
  }, [applyDesktopSidebarWidth])

  const clearDesktopSidebarLock = useCallback(() => {
    isResizingRef.current = false
    const body = shellBodyRef.current
    if (!body) return
    body.removeAttribute("data-community-sidebar-locked")
    body.removeAttribute("data-community-sidebar-resizing")
  }, [])

  useInsertionEffect(() => {
    renderedBreakpointRef.current = breakpoint
    if (focused) {
      clearDesktopSidebarLock()
      releaseDesktopGeometryConstraint()
      return
    }
    if (breakpoint === "mobile") {
      clearDesktopSidebarLock()
    }
    if (breakpoint === "mobile" && pendingDesktopRestoreRef.current !== null) {
      const { animationFrame } = pendingDesktopRestoreRef.current
      if (animationFrame !== null) cancelAnimationFrame(animationFrame)
      pendingDesktopRestoreRef.current = null
      releaseDesktopGeometryConstraint()
    }
    if (
      committedBreakpointRef.current === "mobile"
      && breakpoint === "desktop"
      && pendingDesktopRestoreRef.current === null
    ) {
      clearDesktopSidebarLock()
      pendingDesktopRestoreRef.current = {
        target: desktopSidebarRestoreTarget(
          desktopSidebarWidthRef.current,
          persistedSidebarPercentage,
        ),
        animationFrame: null,
        attempts: 0,
      }
      constrainDesktopGeometry(pendingDesktopRestoreRef.current.target)
    }
  }, [breakpoint, clearDesktopSidebarLock, focused, persistedSidebarPercentage])

  const syncDesktopUserBarWidth = useCallback((size: PanelSize) => {
    if (
      renderedBreakpointRef.current !== "desktop"
      || pendingDesktopRestoreRef.current !== null
    ) return
    if (isResizingRef.current) {
      const rawWidth = size.inPixels
      if (!Number.isFinite(rawWidth) || rawWidth <= 0) return
      const clampedWidth = Math.min(
        COMMUNITY_SIDEBAR_MAX_WIDTH,
        Math.max(COMMUNITY_SIDEBAR_MIN_WIDTH, rawWidth),
      )
      if (desktopSidebarWidthRef.current === clampedWidth) return
      desktopSidebarWidthRef.current = clampedWidth
      setDesktopUserBarWidth(clampedWidth)
      return
    }
    const measuredSidebarWidth = sidebarPanelRef.current?.getBoundingClientRect().width
    const sidebarWidth = measuredSidebarWidth && measuredSidebarWidth > 0
      ? measuredSidebarWidth
      : size.inPixels
    if (!Number.isFinite(sidebarWidth) || sidebarWidth <= 0) return
    if (
      desktopSidebarWidthRef.current === sidebarWidth
      && shellBodyRef.current?.getAttribute("data-community-sidebar-locked") === "true"
    ) return
    applyDesktopSidebarWidth(sidebarWidth)
  }, [applyDesktopSidebarWidth, setDesktopUserBarWidth])

  const persistDoubleClickReset = useCallback(() => {
    const sidebarPanelHandle = sidebarPanelHandleRef.current
    if (!sidebarPanelHandle) return
    setDesktopSidebarResizing(true)
    sidebarPanelHandle.resize(COMMUNITY_SIDEBAR_DEFAULT_WIDTH)
    applyDesktopSidebarWidth(COMMUNITY_SIDEBAR_DEFAULT_WIDTH)
    queueMicrotask(() => {
      setDesktopSidebarResizing(false)
      const layout = panelGroupHandleRef.current?.getLayout()
      if (!layout || Object.keys(layout).length === 0) return
      onLayoutChanged(layout, { isUserInteraction: true })
    })
  }, [applyDesktopSidebarWidth, onLayoutChanged, setDesktopSidebarResizing])

  useLayoutEffect(() => {
    if (focused) return
    const onDoubleClick = (event: MouseEvent) => {
      const resizeHandle = resizeHandleRef.current
      if (!resizeHandle) return
      const rect = resizeHandle.getBoundingClientRect()
      const hitPadding = 10
      if (
        event.clientX >= rect.left - hitPadding
        && event.clientX <= rect.right + hitPadding
        && event.clientY >= rect.top
        && event.clientY <= rect.bottom
      ) persistDoubleClickReset()
    }
    document.addEventListener("dblclick", onDoubleClick, true)
    const resizeHandle = breakpoint === "desktop" ? resizeHandleRef.current : null
    if (!resizeHandle) {
      return () => document.removeEventListener("dblclick", onDoubleClick, true)
    }
    let keyTimer: number | null = null
    const endResize = () => {
      if (keyTimer !== null) {
        clearTimeout(keyTimer)
        keyTimer = null
      }
      setDesktopSidebarResizing(false)
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target
      let hit = target instanceof Node && resizeHandle.contains(target)
      if (!hit && target instanceof Node && shellBodyRef.current?.contains(target)) {
        const rect = resizeHandle.getBoundingClientRect()
        const hitPadding = event.pointerType === "touch" ? 16 : 6
        hit = rect.height > 0
          && event.clientX >= rect.left - hitPadding
          && event.clientX <= rect.right + hitPadding
          && event.clientY >= rect.top
          && event.clientY <= rect.bottom
      }
      if (!hit) return
      setDesktopSidebarResizing(true)
      window.addEventListener("pointerup", endResize, { once: true })
      window.addEventListener("pointercancel", endResize, { once: true })
      window.addEventListener("blur", endResize, { once: true })
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "ArrowLeft"
        || event.key === "ArrowRight"
        || event.key === "Home"
        || event.key === "End"
      ) {
        setDesktopSidebarResizing(true)
        if (keyTimer !== null) clearTimeout(keyTimer)
        keyTimer = window.setTimeout(endResize, 150)
      }
    }
    document.addEventListener("pointerdown", onPointerDown, true)
    resizeHandle.addEventListener("keydown", onKeyDown, true)
    resizeHandle.addEventListener("blur", endResize)
    return () => {
      document.removeEventListener("dblclick", onDoubleClick, true)
      if (keyTimer !== null) clearTimeout(keyTimer)
      document.removeEventListener("pointerdown", onPointerDown, true)
      resizeHandle.removeEventListener("keydown", onKeyDown, true)
      resizeHandle.removeEventListener("blur", endResize)
      window.removeEventListener("pointerup", endResize)
      window.removeEventListener("pointercancel", endResize)
      window.removeEventListener("blur", endResize)
      setDesktopSidebarResizing(false)
    }
  }, [breakpoint, focused, persistDoubleClickReset, setDesktopSidebarResizing])

  useLayoutEffect(() => {
    if (focused) return
    if (defaultLayout === undefined) {
      if (
        breakpoint === "desktop"
        && hydratedClient
        && pendingDesktopRestoreRef.current === null
        && desktopSidebarWidthRef.current === undefined
      ) {
        applyDesktopSidebarWidth(COMMUNITY_SIDEBAR_DEFAULT_WIDTH)
      }
      return
    }
    if (hydratedLayoutAppliedRef.current) return

    const panelGroupHandle = panelGroupHandleRef.current
    if (!panelGroupHandle) return
    const prepaintSidebarWidth = document.documentElement.hasAttribute(
      COMMUNITY_LAYOUT_PREPAINT_ATTRIBUTE,
    ) && window.matchMedia(DESKTOP_PREPAINT_MEDIA_QUERY).matches
      ? sidebarPanelRef.current?.getBoundingClientRect().width
      : undefined
    const panelGroupWidth = breakpoint === "desktop"
      ? sidebarPanelRef.current
        ?.closest<HTMLElement>('[data-slot="resizable-panel-group"]')
        ?.getBoundingClientRect().width
      : undefined
    const restoredSidebarWidth = panelGroupWidth && panelGroupWidth > COMMUNITY_SEPARATOR_WIDTH
      ? Math.min(
          COMMUNITY_SIDEBAR_MAX_WIDTH,
          Math.max(
            COMMUNITY_SIDEBAR_MIN_WIDTH,
            defaultLayout.sidebar / 100 * (panelGroupWidth - COMMUNITY_SEPARATOR_WIDTH),
          ),
        )
      : prepaintSidebarWidth
    hydratedLayoutAppliedRef.current = true
    panelGroupHandle.setLayout(defaultLayout)
    if (restoredSidebarWidth && restoredSidebarWidth > 0) {
      sidebarPanelHandleRef.current?.resize(restoredSidebarWidth)
      applyDesktopSidebarWidth(restoredSidebarWidth)
    } else {
      userBarOverlayRef.current?.style.setProperty(
        "--community-desktop-user-bar-width",
        desktopUserBarInitialOverlayCssWidth(defaultLayout.sidebar),
      )
    }
  }, [applyDesktopSidebarWidth, breakpoint, defaultLayout, focused, hydratedClient])

  useLayoutEffect(() => {
    if (
      focused || busy
      || defaultLayout === undefined
      || !hydratedLayoutAppliedRef.current
      || pendingDesktopRestoreRef.current !== null
      || !window.matchMedia(DESKTOP_PREPAINT_MEDIA_QUERY).matches
    ) return
    // The session-pending shell keeps owning the exact prepaint geometry. Once
    // the loaded shell has applied the saved layout, retain the constraint for
    // this commit so the panel library cannot expose its default for one frame.
    requestAnimationFrame(() => {
      releaseDesktopGeometryConstraint()
    })
  }, [breakpoint, busy, defaultLayout, focused])

  useLayoutEffect(() => {
    committedBreakpointRef.current = breakpoint
    const pendingRestore = pendingDesktopRestoreRef.current
    if (
      focused || breakpoint !== "desktop"
      || pendingRestore === null
    ) return

    const panelHandle = sidebarPanelHandleRef.current
    if (!panelHandle) return
    let cancelled = false
    const restore = () => {
      if (
        cancelled
        || pendingDesktopRestoreRef.current !== pendingRestore
        || renderedBreakpointRef.current !== "desktop"
      ) return
      const groupWidth = sidebarPanelRef.current
        ?.closest<HTMLElement>('[data-slot="resizable-panel-group"]')
        ?.getBoundingClientRect().width
      const panelTrackWidth = groupWidth && groupWidth > COMMUNITY_SEPARATOR_WIDTH
        ? groupWidth - COMMUNITY_SEPARATOR_WIDTH
        : undefined
      const clampedNumericTarget = typeof pendingRestore.target === "number"
        ? Math.min(
            COMMUNITY_SIDEBAR_MAX_WIDTH,
            panelTrackWidth ?? COMMUNITY_SIDEBAR_MAX_WIDTH,
            Math.max(COMMUNITY_SIDEBAR_MIN_WIDTH, pendingRestore.target),
          )
        : undefined
      const expectedPercentage = typeof pendingRestore.target === "string"
        ? Number.parseFloat(pendingRestore.target)
        : panelTrackWidth && clampedNumericTarget !== undefined
          ? clampedNumericTarget / panelTrackWidth * 100
          : undefined
      // Let the library observe its unconstrained panel geometry while applying
      // the canonical layout. If it is not ready yet, the constraint is put
      // back synchronously before the browser can paint.
      flushSync(() => {
        releaseDesktopGeometryConstraint()
        if (expectedPercentage !== undefined) {
          const groupHandle = panelGroupHandleRef.current
          const currentKeys = Object.keys(groupHandle?.getLayout() ?? {})
          const keyOrders = currentKeys.length === 2
            ? [currentKeys, currentKeys.toReversed()]
            : [["main", "sidebar"], ["sidebar", "main"]]
          for (const keys of keyOrders) {
            const candidate = Object.fromEntries(keys.map((key) => [
              key,
              key === "sidebar" ? expectedPercentage : 100 - expectedPercentage,
            ]))
            const applied = groupHandle?.setLayout(candidate)
            if (
              applied?.sidebar !== undefined
              && Math.abs(applied.sidebar - expectedPercentage)
                <= DESKTOP_RESTORE_PERCENTAGE_EPSILON
            ) break
          }
        } else {
          panelHandle.resize(clampedNumericTarget ?? pendingRestore.target)
        }
      })
      const size = panelHandle.getSize()
      const expectedWidth = clampedNumericTarget !== undefined
        ? clampedNumericTarget
        : panelTrackWidth && expectedPercentage !== undefined
          ? Math.min(
              COMMUNITY_SIDEBAR_MAX_WIDTH,
              panelTrackWidth,
              Math.max(
                COMMUNITY_SIDEBAR_MIN_WIDTH,
                expectedPercentage / 100 * panelTrackWidth,
              ),
            )
          : undefined
      const appliedPercentage = panelGroupHandleRef.current?.getLayout()?.sidebar
        ?? size.asPercentage
      const storeRestored = expectedPercentage === undefined
        ? expectedWidth !== undefined
          && Math.abs(size.inPixels - expectedWidth) <= DESKTOP_RESTORE_PIXEL_EPSILON
        : Math.abs(appliedPercentage - expectedPercentage)
          <= DESKTOP_RESTORE_PERCENTAGE_EPSILON
      const measuredWidth = sidebarPanelRef.current?.getBoundingClientRect().width
      const appliedWidth = measuredWidth && measuredWidth > 0
        ? measuredWidth
        : size.inPixels
      const widthMismatch = expectedWidth !== undefined
        && Math.abs(appliedWidth - expectedWidth) > DESKTOP_RESTORE_PIXEL_EPSILON
      if (!storeRestored || widthMismatch) {
        pendingRestore.attempts += 1
        if (pendingRestore.attempts < MAX_DESKTOP_RESTORE_ATTEMPTS) {
          constrainDesktopGeometry(clampedNumericTarget ?? pendingRestore.target)
          pendingRestore.animationFrame = requestAnimationFrame(restore)
          return
        }
      }
      pendingDesktopRestoreRef.current = null
      releaseDesktopGeometryConstraint()
      applyDesktopSidebarWidth(appliedWidth)
    }
    queueMicrotask(restore)
    return () => {
      cancelled = true
      if (pendingRestore.animationFrame !== null) {
        cancelAnimationFrame(pendingRestore.animationFrame)
      }
      if (pendingDesktopRestoreRef.current === pendingRestore) {
        pendingDesktopRestoreRef.current = null
        releaseDesktopGeometryConstraint()
      }
    }
  }, [applyDesktopSidebarWidth, breakpoint, defaultLayout, focused])

  const isDesktop = breakpoint === "desktop"
  const isMobileList = breakpoint === "mobile" && surface === "list"
  const isMobileDetail = breakpoint === "mobile" && surface === "detail"
  const { railHidden: mobileRailHidden, sidebarHidden: mobileSidebarHidden } = useStaggeredMobileBackground(isMobileDetail)
  const isInitial = breakpoint === "unknown"
  const isInitialDetail = isInitial && surface === "detail"
  const sidebarMobileActive = breakpoint === "mobile" || (isInitial && surface === "list")
  const sidebarMobileHidden = isInitialDetail
  const mainMobileActive = isInitialDetail
  const mainMobileHidden = isMobileList || (isInitial && surface === "list")
  const showUserBar = isDesktop || isMobileList || isInitial || preserveHiddenMobileModules

  const resolvedDesktopUserBarWidth = committedDesktopSidebarWidth !== null
    ? `${desktopUserBarOverlayWidth(committedDesktopSidebarWidth)}px`
    : desktopUserBarInitialOverlayCssWidth(persistedSidebarPercentage)

  const defaultUserBarClearancePx = resolveCommunityUserBarClearancePx(breakpoint)
  const resolvedUserBarClearancePx = userBarClearancePx ?? defaultUserBarClearancePx
  const hasCustomUserBarClearance = userBarClearancePx !== undefined
    && userBarClearancePx !== defaultUserBarClearancePx

  const initialUserBarStyle = useMemo(() => ({
    "--community-desktop-user-bar-width": resolvedDesktopUserBarWidth,
    marginLeft: -COMMUNITY_RAIL_WIDTH,
  } as CSSProperties), [resolvedDesktopUserBarWidth])

  return (
    <ThemeScopeProvider scope={scopedThemeActive ? shellScope : null} mountPortalHost={scopedThemeActive}>
    <Shell
      ref={shellRootRef}
      edgePaint={Boolean(preview)}
      frameScopeProps={shellScopeDomProps}
      className={!preview ? "community-shell-extended" : undefined}
      aria-busy={busy ? "true" : undefined}
      aria-label={label}
      data-community-route-kind={routeKind}
      data-testid={testId}
      data-slot="community-shell-root"
      data-alook="app-shell"
    >
      {!preview && !busy && (
        <a
          href="#community-main-content"
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-90 focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-foreground focus:ring-2 focus:ring-ring focus:outline-none"
        >
          Skip to main content
        </a>
      )}
      {!focused && (!isMobileDetail || preserveHiddenMobileModules) && (
        <div
          data-community-rail
          {...shellScopeDomProps}
          inert={mobileRailHidden || isInitialDetail}
          aria-hidden={mobileRailHidden || isInitialDetail || undefined}
          className={cn(
            shellScopeDomProps?.className,
            styles.railHost,
            "flex min-h-0",
            isInitialDetail && "invisible sm:visible sm:contents",
          )}
          style={{
            ...shellScopeDomProps?.style,
            ...(hasCustomUserBarClearance
              ? ({ "--community-rail-bottom-inset": `${resolvedUserBarClearancePx}px` } as CSSProperties)
              : {}),
          }}
        >
          {rail}
        </div>
      )}
      <div
        ref={shellBodyRef}
        data-slot="community-shell-body"
        className={cn(styles.shellBody, "relative flex min-h-0 min-w-0 flex-1 flex-col pt-2")}
      >
        <AppSurface
          ref={appSurfaceRef}
          data-slot="community-app-surface"
          data-alook="app-surface"
          {...contentScopeDomProps}
          className={cn(contentScopeDomProps?.className, SHELL_SURFACE_CLASS, focused && "rounded-tl-none border-l-0", !preview && "community-app-surface-extended")}
        >
          <ThemeScopeProvider
            scope={hydratedServerScope}
            mountPortalHost={Boolean(hydratedServerScope)}
          >
          <ResizablePanelGroup
            // Let each mounted preview register its own group, even when hidden.
            id={preview ? undefined : "community-shell"}
            data-testid="community-shell"
            groupRef={panelGroupHandleRef}
            orientation="horizontal"
            disabled={focused || !isDesktop}
            style={!preview ? { overflow: "visible" } : undefined}
            className={cn(
              "min-h-0 flex-1",
              focused && "*:data-[alook=shell-sidebar]:hidden! *:data-[alook=shell-main]:flex-1!",
              [
                "max-sm:*:data-[mobile-layer=true]:fixed!",
                "max-sm:*:data-[mobile-layer=true]:z-20!",
                "max-sm:*:data-[mobile-layer=true]:flex-none!",
                "max-sm:*:data-[mobile-layer=true]:min-w-0!",
                "max-sm:*:data-[mobile-layer=true]:max-w-none!",
                "max-sm:*:data-[mobile-layer=true]:overflow-visible!",
                "max-sm:*:data-[mobile-layer=true]:pointer-events-none!",
                "max-sm:*:data-[mobile-active=true]:flex-1!",
                "max-sm:*:data-[mobile-hidden=true]:flex-none!",
                "max-sm:*:data-[mobile-hidden=true]:w-0!",
                "max-sm:*:data-[mobile-hidden=true]:min-w-0!",
                "max-sm:*:data-[mobile-hidden=true]:max-w-0!",
                "max-sm:*:data-[mobile-hidden=true]:overflow-hidden!",
              ],
            )}
            defaultLayout={hydratedClient ? defaultLayout : undefined}
            onLayoutChanged={focused ? undefined : onLayoutChanged}
          >
            <ResizablePanel
              id="sidebar"
              panelRef={sidebarPanelHandleRef}
              defaultSize={COMMUNITY_SIDEBAR_DEFAULT_WIDTH}
              minSize={COMMUNITY_SIDEBAR_MIN_WIDTH}
              maxSize={COMMUNITY_SIDEBAR_MAX_WIDTH}
              groupResizeBehavior="preserve-pixel-size"
              onResize={focused ? undefined : syncDesktopUserBarWidth}
              disabled={focused || !isDesktop}
              data-alook="shell-sidebar"
              data-mobile-active={sidebarMobileActive || undefined}
              data-mobile-hidden={sidebarMobileHidden || undefined}
              style={{
                ...(!preview ? { overflow: "visible", isolation: "isolate" } : {}),
                ...(hasCustomUserBarClearance && (isDesktop || breakpoint === "mobile" || isInitial)
                  ? { paddingBottom: `${resolvedUserBarClearancePx}px` }
                  : {}),
              }}
              className={cn(
                "relative flex flex-col bg-sidebar",
                (isDesktop || breakpoint === "mobile" || isInitial) && "pb-17 sm:pb-15",
              )}
            >
              {!preview && <div aria-hidden data-slot="community-sidebar-background" className="community-pane-background community-sidebar-background" />}
              {SidebarBackdrop && (
                <div
                  data-slot="community-sidebar-backdrop"
                  className="pointer-events-none absolute inset-0 z-0 overflow-hidden"
                >
                  <SidebarBackdrop mode={contentScope.mode} />
                </div>
              )}
              <div
                ref={sidebarPanelRef}
                data-slot="community-sidebar-panel-content"
                data-community-mobile-surface={isMobileList ? "list" : undefined}
                inert={mobileSidebarHidden}
                aria-hidden={mobileSidebarHidden || undefined}
                className={cn(
                  "relative z-1 flex min-h-0 min-w-0 flex-1 flex-col",
                  isInitialDetail && "max-sm:hidden",
                )}
              >
                {!focused && sidebar}
              </div>
              {SidebarFooter && (
                <div
                  data-slot="community-sidebar-decoration-footer"
                  inert={mobileSidebarHidden}
                  aria-hidden={mobileSidebarHidden || undefined}
                  className={cn(
                    "relative z-1 shrink-0",
                    isInitialDetail && "max-sm:hidden",
                  )}
                >
                  <SidebarFooter mode={contentScope.mode} />
                </div>
              )}
            </ResizablePanel>
            <ResizableHandle
              disabled={focused || !isDesktop}
              className={cn(
                "bg-transparent",
                focused && "hidden!",
                !isDesktop && "max-sm:w-0! max-sm:min-w-0! max-sm:max-w-0! max-sm:overflow-hidden",
              )}
              disableDoubleClick
              elementRef={resizeHandleRef}
            />
            <ResizablePanel
              id="main"
              groupResizeBehavior="preserve-relative-size"
              disabled={focused || !isDesktop}
              data-alook="shell-main"
              data-mobile-active={mainMobileActive || undefined}
              data-mobile-hidden={mainMobileHidden || undefined}
              data-mobile-layer={surface === "detail" || undefined}
              style={!preview ? { overflow: "visible", isolation: "isolate" } : undefined}
              className={cn("relative has-data-[fullscreen=true]:z-30 flex min-w-0 flex-col sm:bg-background max-sm:absolute max-sm:inset-0 max-sm:pointer-events-none", isInitialDetail && "max-sm:bg-background", mainMobileHidden && "max-sm:hidden")}
            >
              {!preview && <div aria-hidden data-slot="community-main-background" className="community-pane-background community-main-background" />}
              {breakpoint !== "mobile" && MainBackdrop && (
                <div
                  aria-hidden
                  data-slot="community-main-backdrop"
                  className="pointer-events-none absolute inset-0 z-20 overflow-hidden max-sm:hidden"
                >
                  <MainBackdrop mode={contentScope.mode} />
                </div>
              )}
              <div
                id="community-main-content"
                tabIndex={-1}
                ref={mainContentRef}
                data-slot="community-main-panel-content"
                data-community-mobile-surface={isMobileDetail ? "detail" : undefined}
                hidden={isMobileList}
                inert={isMobileList}
                aria-hidden={isMobileList || undefined}
                className={cn(
                  "flex min-h-0 flex-1 flex-col outline-none max-sm:pointer-events-auto",
                  isInitial && surface === "list" && "max-sm:hidden",
                )}
              >
                <MobilePageMotionContext value={pageMotion}>{main}</MobilePageMotionContext>
              </div>
            </ResizablePanel>
          </ResizablePanelGroup>
          </ThemeScopeProvider>
        </AppSurface>

        {!focused && showUserBar && (
          <div
            ref={userBarOverlayRef}
            data-slot="community-user-bar-overlay"
            data-mobile-detail={isMobileDetail ? "true" : undefined}
            {...shellScopeDomProps}
            inert={mobileRailHidden}
            aria-hidden={mobileRailHidden || undefined}
            className={cn(
              shellScopeDomProps?.className,
              "absolute bottom-0 left-0 z-10",
              isDesktop && "w-(--community-desktop-user-bar-width)",
              isInitial && "w-[calc(100%+3.5rem)] sm:w-(--community-desktop-user-bar-width)",
              isInitialDetail && "max-sm:hidden",

            )}
            style={{
              ...shellScopeDomProps?.style,
              ...(breakpoint === "mobile" ? {
                width: `calc(100% + ${COMMUNITY_RAIL_WIDTH}px)`,
                marginLeft: -COMMUNITY_RAIL_WIDTH,
              } : initialUserBarStyle),
            }}
          >
            <div
              data-slot="community-user-bar-underlay"
              aria-hidden
              className={cn(
                "pointer-events-none absolute inset-x-0 bottom-0 -z-10",
                !hasCustomUserBarClearance && "h-17 sm:h-15",
              )}
              style={{
                ...(hasCustomUserBarClearance || breakpoint !== "unknown"
                  ? { height: `${resolvedUserBarClearancePx}px` }
                  : {}),
                backgroundImage: "linear-gradient(to top, var(--app-frame), transparent), linear-gradient(to top, var(--shell-active-sidebar-bg, var(--sidebar)), transparent)",
                backgroundSize: `${COMMUNITY_RAIL_WIDTH}px 100%, calc(100% - ${COMMUNITY_RAIL_WIDTH}px) 100%`,
                backgroundPosition: "left bottom, right bottom",
                backgroundRepeat: "no-repeat",
              }}
            />
            {userBar}
          </div>
        )}
      </div>
      {overlays}
    </Shell>
    </ThemeScopeProvider>
  )
}
