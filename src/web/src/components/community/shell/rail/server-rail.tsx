"use client"
import { overlayLoad } from "@/lib/overlay-load"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useId,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react"
import { evaluateServerCapability, isTauri, type ServerRailEntry } from "@alook/shared"
import { Download, Plus, Pointer, RefreshCw, Search } from "@/components/icons/lucide";
import { openQuickSwitcher } from "@/hooks/community/use-quick-switcher-shortcut"
import { CommunityDndProvider, useCommunityDndScrolling } from "../../community-dnd"
import { RailIcon } from "./rail-icon"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { AnimatedAlookLogo } from "../../../brand/animated-alook-logo"
import { useBreakpoint } from "@/hooks/use-mobile"
import { useNativeSafeAreaTop } from "@/hooks/use-native-safe-area-top"
import { tid } from "@/lib/community/testids"
import { trackDesktopDownloadClicked } from "@/lib/analytics"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport } from "@/components/ui/scroll-area"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipTrigger, TooltipContent } from "@/components/ui/tooltip"
import { Skeleton } from "@/components/ui/skeleton"
import { SkeletonGroup } from "@/components/ui/skeleton-group"
import { NumberTicker } from "@/components/ui/number-ticker"
import { CommunityNavigationLink } from "../community-navigation-link"
import { serverRootHref, workThreadsHref } from "@/lib/community/navigation/community-route"
import { SortableServer } from "./sortable-server"
import { RailFolder } from "./rail-folder"
import { RailMegaFolderChildren } from "./rail-mega-folder-children"
import { ServerRailDragPreview } from "./server-rail-drag-preview"
import { createPreloadableLazy } from "@/lib/preloadable-lazy"
import { RailIndicator } from "./rail-indicator"
import {
  cloneRailState,
  commitRailInstruction,
  railMoveAnnouncement,
  railStateFromData,
  railTopLevel,
  type RailEntity,
  type RailInstruction,
  type RailState,
} from "@/lib/community/navigation/server-rail-model"
import {
  RAIL_END_DROP_ACTIVE_HEIGHT,
  RAIL_FOLDER_DRAWER_OFFSET,
  RAIL_VIEWPORT_PADDING_Y,
  computeRailAutoScrollTop,
  formatRailFocusEntity,
  isRailMegaFolder,
  resolveRailEntityLayout,
} from "@/lib/community/navigation/server-rail-layout"
import {
  RailEndDropTarget,
  RailFolderGapDropTarget,
  useServerRailDnd,
  type RailReturn,
} from "./use-server-rail-dnd"
import { useServerRailCommit } from "@/hooks/community/mutations"
import { useServerRailActiveTab, type RailActiveTabGeometry } from "@/hooks/community/use-server-rail-active-tab"
import { useServerRailVirtualizer } from "@/hooks/community/use-server-rail-virtualizer"
import { useServerRailFolderMotion } from "@/hooks/community/use-server-rail-folder-motion"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import type { NavigationServer, CommunityFolder } from "@/lib/community/models/navigation"
import type { View } from "@/components/community/shell/shell-types"

const CreateServerDialog = createPreloadableLazy(
  () => import("../shell-overlays-bundle").then((m) => m.CreateServerDialog),
).Component

function preloadMeRoutesBundle(): void {
  void import("../community-me-routes-bundle").catch(() => undefined)
}


function ServerRailActiveTab({ geometry }: { geometry: RailActiveTabGeometry }) {
  return (
    <div
      aria-hidden="true"
      data-slot="community-server-rail-active-tab"
      data-animate={geometry.animate ? "true" : undefined}
      data-folder-transition={geometry.folderTransition ? "true" : undefined}
      data-flush-top={geometry.flushTop && geometry.visible ? "true" : undefined}
      className="alook-rail-active-tab"
      style={{
        left: `${geometry.left}px`,
        height: `${geometry.height}px`,
        transform: `translateY(${geometry.top}px)`,
        opacity: geometry.visible ? 1 : 0,
      }}
    >
      <span className="alook-rail-active-tab-scoop" data-corner="top" />
      <span className="alook-rail-active-tab-scoop" data-corner="bottom" />
    </div>
  )
}

function ServerRailFrame({
  home,
  threads,
  items,
  add,
  footer,
  bottomInset,
  navRef,
  viewportRootRef,
  scrollRef,
  addRef,
  folderMotionActive,
  activeTab,
  ariaLabel,
  ariaHidden,
  children,
}: {
  home: ReactNode
  threads?: ReactNode
  items: ReactNode
  add?: ReactNode
  footer?: ReactNode
  bottomInset?: number
  navRef?: Ref<HTMLElement>
  viewportRootRef?: Ref<HTMLDivElement>
  scrollRef?: Ref<HTMLDivElement>
  addRef?: Ref<HTMLDivElement>
  folderMotionActive?: boolean
  activeTab?: RailActiveTabGeometry | null
  ariaLabel?: string
  ariaHidden?: boolean
  children?: ReactNode
}) {
  const bottomInsetStyle = bottomInset === undefined
    ? undefined
    : ({ "--community-rail-bottom-inset": `${bottomInset}px` } as CSSProperties)
  return (
    <nav
      ref={navRef}
      data-alook="server-rail"
      aria-label={ariaLabel}
      aria-hidden={ariaHidden || undefined}
      className="group/rail isolate relative flex min-h-0 w-14 shrink-0 flex-col items-center overflow-visible pt-3"
    >
      {activeTab && <ServerRailActiveTab geometry={activeTab} />}
      <div className="relative z-1 flex w-full shrink-0 flex-col items-center gap-2">
        {home}
        {threads}
        {items && <Separator className="my-1 bg-border/50 data-horizontal:w-6" />}
      </div>

      <ScrollAreaRoot
        ref={viewportRootRef}
        data-slot="community-server-rail-viewport"
        className="relative z-1 flex min-h-0 w-full flex-1 flex-col items-center"
      >
        <div
          data-slot="community-server-rail-fade-layer"
          className="flex min-h-0 w-full shrink flex-col"
        >
          <ScrollAreaViewport
            ref={scrollRef}
            data-testid={tid.serverRailScroll}
            className={`h-auto min-h-0 w-full shrink overflow-y-auto overflow-x-clip overscroll-contain ${items ? "py-2 " : ""}thin-scrollbar`}
          >
            {items && <ScrollAreaContent className="w-full">{items}</ScrollAreaContent>}
          </ScrollAreaViewport>
        </div>

        {add && (
          <div
            ref={addRef}
            data-slot="community-server-rail-add"
            data-folder-motion={folderMotionActive ? "true" : undefined}
            className={`flex w-full shrink-0 flex-col items-center gap-2 ${items ? "pt-1" : "pt-2"} pb-[calc(var(--community-rail-bottom-inset,0px)+0.5rem)] group-has-[[data-slot=community-server-rail-footer]:not(:empty)]/rail:pb-2`}
            style={bottomInsetStyle}
          >
            {add}
          </div>
        )}
      </ScrollAreaRoot>

      {footer && (
        <div
          data-slot="community-server-rail-footer"
          className="relative z-1 flex w-full shrink-0 flex-col items-center gap-2 pt-2 empty:hidden"
          style={{
            ...bottomInsetStyle,
            paddingBottom: "calc(var(--community-rail-bottom-inset, 0px) + 0.5rem)",
          }}
        >
          {footer}
        </div>
      )}
      {children}
    </nav>
  )
}

function ServerRailContent({
  servers,
  homeHref = "/c/me",
  homeUnread = false,
  homeUnreadCount = 0,
  threadsHref = workThreadsHref(),
  serverHrefs = {},
  folders,
  topOrder,
  activeServerId: activeServerIdProp,
  serversLoading,
  serversError = false,
  retryingServers = false,
  onRetryServers,
  view,
  workbenchUnreadCount = 0,
  workbenchNeedsInputCount = 0,
  bottomInset,
  footer,
  onHome,
  onThreads,
  onServer,
  onServerNavigate,
  onCreateServer,
  onLeaveServer,
  onOpenSettings,
  onOpenInvitePopover,
  onOpenNotifications,
}: {
  servers: NavigationServer[]
  homeHref?: string
  homeUnread?: boolean
  homeUnreadCount?: number
  threadsHref?: string
  serverHrefs?: Readonly<Record<string, string>>
  folders: CommunityFolder[]
  topOrder?: ServerRailEntry[]
  activeServerId?: string
  serversLoading?: boolean
  serversError?: boolean
  retryingServers?: boolean
  onRetryServers?: () => void
  view: View
  workbenchUnreadCount?: number
  workbenchNeedsInputCount?: number
  bottomInset?: number
  footer?: ReactNode
  onHome: () => void
  onThreads?: () => void
  onServer?: () => void
  onServerNavigate?: (id: string) => void
  onCreateServer?: (name: string, icon?: File) => void
  onLeaveServer?: (id: string) => void
  onOpenSettings?: (serverId: string) => void
  onOpenInvitePopover?: (serverId: string) => void
  onOpenNotifications?: (serverId: string) => void
}) {
  const dragInstructionsId = useId()
  const [announcement, announce] = useAtom(useCreateAtom(""))
  const breakpoint = useBreakpoint()
  const safeAreaTop = useNativeSafeAreaTop()
  const characterOnly = breakpoint === "desktop" && safeAreaTop === 0
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const showDownload = !isPreview && hydratedClient && !isTauri()
  const expandedAtom = useCreateAtom<string[]>([])
  const [expanded, setExpanded] = useAtom(expandedAtom)
  const expansionOverrides = useCreateAtom(new Map<string, boolean>())
  const dragSnapshotAtom = useCreateAtom<RailState | null>(null)
  const [preview, setPreview] = useAtom(useCreateAtom<RailInstruction | null>(null))
  const [dragSource, setDragSource] = useAtom(useCreateAtom<RailEntity | null>(null))
  const [dragMinHeight, setDragMinHeight] = useAtom(useCreateAtom<number | null>(null))
  const [pendingFocusEntity, setPendingFocusEntity] = useAtom(useCreateAtom<RailEntity | null>(null))
  const fallbackReturningAtom = useCreateAtom<RailReturn | null>(null)
  const [createOpen, setCreateOpen] = useAtom(useCreateAtom(false))
  const navRef = useRef<HTMLElement>(null)
  const viewportRootRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const itemsRef = useRef<HTMLDivElement>(null)
  const addRef = useRef<HTMLDivElement>(null)
  useCommunityDndScrolling(scrollRef, "community/server-rail")
  const serverActivationRef = useRef({ onServer, onServerNavigate, onOpenSettings, onOpenInvitePopover, onOpenNotifications })
  const railMutation = useServerRailCommit()
  const registry = useOptionalCommunityDbRegistry()
  const viewLifecycle = useCreateAtom({ active: true, generation: 0 })
  useLayoutEffect(() => {
    viewLifecycle.set((state) => ({ ...state, active: true }))
    return () => viewLifecycle.set((state) => ({ active: false, generation: state.generation + 1 }))
  }, [viewLifecycle])
  const captureUI = useCallback(() => {
    const generation = viewLifecycle.get().generation
    const ownerGeneration = registry?.runtime.lifecycle.get().generation
    return () => {
      const view = viewLifecycle.get(), owner = registry?.runtime.lifecycle.get()
      if (!view.active || view.generation !== generation || (owner && (!owner.active || owner.generation !== ownerGeneration))) throw new DOMException("Retired server rail view", "AbortError")
    }
  }, [registry, viewLifecycle])
  const accountKey = registry?.accountId ?? "anon"
  const storageKey = `alook:community:${accountKey}:rail-open-folders`
  const renderState = useMemo(() => railStateFromData(servers.map((server) => server.id), folders, expanded, topOrder), [servers, folders, expanded, topOrder])
  const topEntries = useMemo(() => railTopLevel(renderState), [renderState])
  const railLayoutRef = useRef({ topEntries, renderState })
  const serverIds = useMemo(() => new Set(servers.map((server) => server.id)), [servers])
  const claimMutation = useCallback(() => {
    if (railMutation.isCommandPending()) {
      announce("A server rail move is already being saved")
      return false
    }
    return true
  }, [announce, railMutation])
  const releaseMutation = useCallback(() => expansionOverrides.set(() => new Map()), [expansionOverrides])
  useEffect(() => {
    try {
      if (isPreview) return
      const saved = JSON.parse(sessionStorage.getItem(storageKey) ?? "[]") as unknown
      if (Array.isArray(saved)) setExpanded(saved.filter((id): id is string => typeof id === "string"))
    } catch {}
  }, [isPreview, storageKey, setExpanded])
  useLayoutEffect(() => {
    serverActivationRef.current = { onServer, onServerNavigate, onOpenSettings, onOpenInvitePopover, onOpenNotifications }
    railLayoutRef.current = { topEntries, renderState }
  }, [onServer, onServerNavigate, onOpenSettings, onOpenInvitePopover, onOpenNotifications, topEntries, renderState])

  useEffect(() => {
    if (isPreview) return
    sessionStorage.setItem(storageKey, JSON.stringify(expanded))
  }, [isPreview, expanded, storageKey])


  const activeFromProps = activeServerIdProp ?? servers.find((server) => server.active)?.id ?? ""
  const [localActiveId, setLocalActiveId] = useAtom(useCreateAtom(activeFromProps))
  const activeId = activeFromProps || localActiveId
  useEffect(() => { if (activeFromProps) setLocalActiveId(activeFromProps) }, [activeFromProps, setLocalActiveId])
  // SortableServer deliberately ignores callback identity to keep rail-wide
  // presence/roster ticks cheap. Keep the dispatcher stable while reading the
  // latest committed navigation semantics through a layout-synchronized ref.
  const pickServer = useCallback((id: string) => {
    setLocalActiveId(id)
    serverActivationRef.current.onServer?.()
    serverActivationRef.current.onServerNavigate?.(id)
  }, [setLocalActiveId])

  const serverById = useMemo(() => new Map(servers.map((server) => [server.id, server])), [servers])
  const serverNames = useMemo(
    () => new Map(servers.map((server) => [server.id, server.name])),
    [servers],
  )
  const folderNames = useMemo(
    () => new Map(folders.map((folder) => [folder.id, folder.name])),
    [folders],
  )

  const focusEntity = useCallback((
    entity: RailEntity,
    options?: { preferred?: HTMLElement; afterReconcile?: boolean },
    assertUI = captureUI(),
  ) => {
    const clearPending = () => {
      setPendingFocusEntity((current) =>
        current?.kind === entity.kind && current.id === entity.id ? null : current,
      )
    }
    const current = () => { try { assertUI(); return true } catch { return false } }
    const focusCurrentEntity = () => {
      if (!current()) {
        clearPending()
        return
      }
      const scrollEl = scrollRef.current
      if (scrollEl && scrollEl.clientHeight > 0) {
        const { topEntries: currentTopEntries, renderState: currentRenderState } = railLayoutRef.current
        const layout = resolveRailEntityLayout(currentTopEntries, currentRenderState, entity)
        if (layout) {
          const nextScrollTop = computeRailAutoScrollTop({
            itemTop: layout.top,
            itemBottom: layout.bottom,
            scrollTop: scrollEl.scrollTop,
            clientHeight: scrollEl.clientHeight,
            viewportPaddingY: RAIL_VIEWPORT_PADDING_Y,
          })
          if (nextScrollTop !== null && nextScrollTop !== scrollEl.scrollTop) {
            scrollEl.scrollTop = nextScrollTop
          }
        }
      }
      const testId = entity.kind === "server"
        ? tid.serverIcon(entity.id)
        : tid.serverRailFolder(entity.id)
      scrollEl?.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.focus()
      clearPending()
    }
    requestAnimationFrame(() => {
      if (!current()) {
        clearPending()
        return
      }
      if (options?.afterReconcile) {
        requestAnimationFrame(focusCurrentEntity)
        return
      }
      if (options?.preferred?.isConnected) {
        options.preferred.focus()
        clearPending()
      } else {
        focusCurrentEntity()
      }
    })
  }, [captureUI, setPendingFocusEntity])

  const applyInstruction = useCallback((
    rawInstruction: RailInstruction,
    before: RailState,
    focusTarget?: HTMLElement,
  ) => {
    if (isPreview) return
    let instruction = rawInstruction
    if (
      instruction.operation === "combine"
      && instruction.source.kind === "server"
      && instruction.target.kind === "server"
      && !instruction.newFolderId
    ) {
      instruction = { ...instruction, newFolderId: `temp_${crypto.randomUUID()}` }
    }
    const result = commitRailInstruction(before, instruction)
    if (!result.applied) {
      announce(result.reason)
      setPendingFocusEntity(instruction.source)
      focusEntity(instruction.source, { preferred: focusTarget })
      return
    }
    if (!claimMutation()) return
    setPendingFocusEntity(instruction.source)
    const label = railMoveAnnouncement(instruction, { servers: serverNames, folders: folderNames })
    const assertUI = captureUI()
    setExpanded(result.state.expanded)
    railMutation.mutate(
      { commands: result.commands, assertUI },
      {
        onSuccess: (response) => {
          try { assertUI() } catch { return }
          setExpanded((current) => {
            const next = new Set(current.map((id) => response.createdFolderIds[id] ?? id))
            for (const [clientId, id] of Object.entries(response.createdFolderIds)) if (expansionOverrides.get().get(clientId) !== false && expansionOverrides.get().get(id) !== false) next.add(id)
            return [...next]
          })
          announce(label)
        },
        onError: () => {
          try { assertUI() } catch { return }
          const created = new Set(result.commands.flatMap((command) => command.kind === "create-folder" ? [command.clientId] : []))
          setExpanded(() => {
            const restored = new Set(before.expanded)
            for (const [id, open] of expansionOverrides.get()) { if (open) restored.add(id); else restored.delete(id) }
            return [...restored].filter((id) => !created.has(id))
          })
          announce(`${label} failed and was rolled back`)
        },
        onSettled: () => {
          try { assertUI() } catch { return }
          releaseMutation()
          focusEntity(instruction.source, { afterReconcile: true }, assertUI)
        },
      },
    )
  }, [announce, isPreview, captureUI, claimMutation, expansionOverrides, focusEntity, folderNames, railMutation, releaseMutation, serverNames, setExpanded, setPendingFocusEntity])

  const dnd = useServerRailDnd({
    getState: () => renderState,
    canStart: () => !isPreview && !railMutation.isCommandPending(),
    onDragStart: (source) => {
      dragSnapshotAtom.set(() => cloneRailState(renderState))
      const currentHeight = itemsRef.current?.offsetHeight ?? 0
      setDragMinHeight(currentHeight > 0 ? currentHeight : null)
      setDragSource(source)
    },
    onPreview: (instruction) => {
      setPreview(instruction)
    },
    onDrop: (instruction) => {
      const before = dragSnapshotAtom.get() ?? cloneRailState(renderState)
      dragSnapshotAtom.set(() => null)
      setDragMinHeight(null)
      setDragSource(null)
      applyInstruction(instruction, before)
    },
    onCancel: () => {
      dragSnapshotAtom.set(() => null)
      setDragMinHeight(null)
      setDragSource(null)
    },
    resetKey: `${activeFromProps ?? ""}:${view}:${registry?.accountId ?? ""}`,
  })

  const [returningDrag] = useAtom(dnd.returning ?? fallbackReturningAtom)
  const dragging = (entity: RailEntity) => dragSource?.kind === entity.kind
    && dragSource.id === entity.id
  const folderServers = (folderId: string): NavigationServer[] => (renderState.folders[folderId] ?? [])
    .map((serverId) => serverById.get(serverId))
    .filter((server): server is NavigationServer => !!server)

  const isHomeActive = view === "dm"
  const isThreadsActive = view === "threads"
  const isServerView = view !== "dm" && view !== "threads"
  const rootEndActive = preview?.operation === "append" && preview.target.kind === "root"
  const activeEndDropFolderId = preview?.operation === "append" && preview.target.kind === "folder-content"
    ? preview.target.id
    : null
  const {
    virtualItems,
    totalSize: totalRailSize,
    displayedTotalSize: displayedRailHeight,
    heldRailHeight,
    getTotalSize: getRailTotalSize,
    resolvedScrollMargin,
    bindContainer,
    measureItem,
    closingFolderIds,
    retainedNormalFolderIds,
    folderMotionActive,
    beginFolderExpand,
    beginFolderCollapse,
    pinnedEntities,
    onItemsFocusCapture,
    onItemsBlurCapture,
    onServerOverlayOpenChange,
    activeEntityOffset,
  } = useServerRailVirtualizer({
    scrollRef,
    itemsRef,
    entries: topEntries,
    renderState,
    serverIds,
    activeServerId: activeId,
    isServerView,
    dragSource,
    returningEntity: returningDrag?.entity ?? null,
    pendingFocusEntity,
    activeEndDropFolderId,
    rootEndActive,
    accountKey,
  })
  const animateRailDisplacement = folderMotionActive && dragSource === null
  const activeTabKey = isHomeActive ? "home" : isThreadsActive ? "threads" : activeId
  const activeTabLayoutKey = `${expanded.join(",")}:${servers.length}:${folders.length}:${activeEntityOffset}`
  const activeTab = useServerRailActiveTab({
    navRef,
    scrollRef,
    activeKey: activeTabKey,
    layoutKey: activeTabLayoutKey,
    activeEntityOffset,
    folderMotionActive: animateRailDisplacement,
    hidden: dragSource !== null,
  })

  const { captureFolderToggle } = useServerRailFolderMotion({
    viewportRootRef,
    itemsRef,
    addRef,
    animateRailDisplacement,
    heldRailHeight,
    getRailTotalSize,
    renderState,
    activeEndDropFolderId,
    expanded,
  })

  const homeBadgeCount = Math.max(0, Math.floor(homeUnreadCount))
  const homeDisplayCount = homeBadgeCount > 99 ? "99+" : String(homeBadgeCount)
  const homeAriaLabel = homeBadgeCount > 0 ? `Home, ${homeDisplayCount} unread` : "Home"
  const homeTooltipLabel = homeBadgeCount > 0 ? `Home · ${homeDisplayCount} unread` : "Home"

  const home = (
    <Tooltip>
      <TooltipTrigger render={<div data-rail-active-tab-target={isHomeActive ? "home" : undefined} className="group relative flex w-full justify-center" />}>
        <RailIndicator active={isHomeActive} unread={homeUnread || homeBadgeCount > 0} testId={tid.homeRailIndicator} />
        <div data-rail-active-tab-box="" className="relative size-10 shrink-0">
          <CommunityNavigationLink
            href={homeHref}
            active={isHomeActive}
            data-slot="server-rail-home"
            data-active={isHomeActive ? "true" : undefined}
            onActivate={onHome}
            onPointerEnter={preloadMeRoutesBundle}
            onFocus={preloadMeRoutesBundle}
            navigationDisabled={dragSource !== null}
            aria-label={homeAriaLabel}
            data-testid={tid.homeButton}
            className="group/alook grid size-10 shrink-0 place-items-center rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <div className={`pointer-events-none relative grid size-10 place-items-center overflow-hidden rounded-xl${characterOnly ? " bg-card" : ""}`}>
              <AnimatedAlookLogo className="size-10" characterOnly={characterOnly} />
            </div>
          </CommunityNavigationLink>
          {homeBadgeCount > 0 && (
            <span
              data-testid={tid.homeRailUnreadBadge}
              aria-hidden="true"
              className={[
                "pointer-events-none absolute -bottom-1 -right-1 z-2 grid h-5 min-w-5 place-items-center rounded-full bg-primary px-1 text-[11px] font-bold leading-none text-primary-foreground ring-2",
                isHomeActive ? "ring-(--shell-active-sidebar-bg,var(--sidebar))" : "ring-(--app-frame)",
              ].join(" ")}
            >
              {homeBadgeCount > 99 ? "99+" : <NumberTicker value={homeBadgeCount} />}
            </span>
          )}
        </div>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={8}>{homeTooltipLabel}</TooltipContent>
    </Tooltip>
  )
  const workbenchNeedsInput = Math.max(0, workbenchNeedsInputCount)
  const workbenchBadgeCount = Math.max(Math.max(0, workbenchUnreadCount), workbenchNeedsInput)
  const workbenchCompletedUnread = Math.max(0, workbenchBadgeCount - workbenchNeedsInput)
  const hasWorkbenchAttention = workbenchBadgeCount > 0
  const workbenchLabel = workbenchNeedsInput > 0 && workbenchCompletedUnread > 0
    ? `Workbench · ${workbenchNeedsInput} needs input, ${workbenchCompletedUnread} unread`
    : workbenchNeedsInput > 0
      ? `Workbench · ${workbenchNeedsInput} needs input`
      : workbenchBadgeCount > 0
        ? `Workbench · ${workbenchBadgeCount} unread`
        : "Workbench"
  const threads = onThreads ? (
    <Tooltip>
      <TooltipTrigger render={<div data-rail-active-tab-target={isThreadsActive ? "threads" : undefined} className="group relative flex w-full justify-center" />}>
        <RailIndicator
          active={isThreadsActive}
          unread={hasWorkbenchAttention}
          testId={tid.serverRailThreadsIndicator}
        />
        <div data-rail-active-tab-box="" className="relative size-10">
          <CommunityNavigationLink
            href={threadsHref}
            active={isThreadsActive}
            data-slot="community-server-rail-threads"
            data-active={isThreadsActive ? "true" : undefined}
            onPointerEnter={preloadMeRoutesBundle}
            onFocus={preloadMeRoutesBundle}
            onActivate={onThreads}
            navigationDisabled={dragSource !== null}
            aria-label={workbenchLabel}
            data-testid={tid.serverRailThreads}
            className={[
              "grid size-10 shrink-0 place-items-center rounded-[12px] border transition-[color,background-color,border-color,box-shadow,transform] duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              isThreadsActive
                ? "border-border/60 bg-accent/80 text-primary shadow-inner"
                : "border-border/75 bg-card/85 text-muted-foreground shadow-xs hover:bg-accent hover:text-foreground",
            ].join(" ")}
          >
            <Pointer
              className="size-5"
              fill={isThreadsActive ? "currentColor" : "none"}
              strokeWidth={isThreadsActive ? 1.5 : 2}
              data-filled={isThreadsActive ? "true" : undefined}
            />
          </CommunityNavigationLink>
          {workbenchNeedsInput > 0 && (
            <span
              data-testid={tid.serverRailThreadsNeedsInput}
              data-slot="community-server-rail-threads-needs-input"
              aria-hidden="true"
              className="pointer-events-none absolute -top-0.5 -right-0.5 z-2 size-2.5 rounded-full bg-warning ring-2 ring-(--app-frame)"
            />
          )}
          {workbenchBadgeCount > 0 && (
            <span
              data-testid={tid.serverRailThreadsBadge}
              data-slot="community-server-rail-threads-badge"
              aria-hidden="true"
              className="pointer-events-none absolute -bottom-1 -right-1 z-2 grid h-5 min-w-5 place-items-center rounded-full bg-primary px-1 text-xs font-bold leading-none tabular-nums text-primary-foreground ring-2 ring-(--app-frame)"
            >
              {workbenchBadgeCount > 99 ? "99+" : <NumberTicker value={workbenchBadgeCount} />}
            </span>
          )}
        </div>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={8}>{workbenchLabel}</TooltipContent>
    </Tooltip>
  ) : null
  const serverListPending = serversLoading && servers.length === 0 && folders.length === 0
  const serverItem = (server: NavigationServer, inFolder = false, dndEnabled = true) => {
    const role = server.role ?? (server.isOwner ? "owner" : undefined)
    const canInvite = role
      ? evaluateServerCapability(
          { userId: "", role },
          "server.create_invite",
          {
            policy: {
              invitePolicy: server.invitePolicy ?? "everyone",
              privateChannelCreatePolicy: server.privateChannelCreatePolicy ?? "everyone",
            },
          },
        )
      : (server.invitePolicy ?? "everyone") === "everyone"
    return (
      <SortableServer key={server.id} server={server}
        href={serverHrefs[server.id] ?? serverRootHref(server.id)}
        navigationDisabled={dragSource !== null}
        active={isServerView && activeId === server.id}
        onClick={() => pickServer(server.id)}
        onLeave={onLeaveServer ? () => onLeaveServer(server.id) : undefined}
        onOpenSettings={onOpenSettings ? () => serverActivationRef.current.onOpenSettings?.(server.id) : undefined}
        onOpenInvitePopover={onOpenInvitePopover && canInvite ? () => serverActivationRef.current.onOpenInvitePopover?.(server.id) : undefined}
        onOpenNotifications={onOpenNotifications ? () => serverActivationRef.current.onOpenNotifications?.(server.id) : undefined}
        onOverlayOpenChange={(kind, open) => onServerOverlayOpenChange(server.id, kind, open)}
        inFolder={inFolder} dragging={dragging({ kind: "server", id: server.id })}
        preview={preview?.target.kind === "server" && preview.target.id === server.id && preview.operation !== "append" ? preview.operation : null}
        combineWith={preview?.operation === "combine" && preview.target.kind === "server" && preview.target.id === server.id && preview.source.kind === "server" ? serverById.get(preview.source.id) : undefined}
        dnd={dndEnabled ? dnd : undefined} dragDescriptionId={dragInstructionsId}
      />
    )
  }
  const effectiveMinHeight = Math.max(dragMinHeight ?? 0, heldRailHeight ?? 0)
  const rootEndDropTop = totalRailSize - (rootEndActive ? RAIL_END_DROP_ACTIVE_HEIGHT : 0)
  const items = serverListPending ? <ServerRailSkeleton /> : topEntries.length === 0 ? (
    serversError && onRetryServers ? (
      <div role="alert" className="flex w-full justify-center" data-slot="server-rail-error">
        <RailIcon
          label={<RefreshCw aria-hidden="true" className={retryingServers ? "size-5 animate-spin motion-reduce:animate-none" : "size-5"} />}
          round
          disabled={retryingServers}
          tooltip={retryingServers ? "Retrying servers…" : "Couldn’t load servers · Retry"}
          onClick={onRetryServers}
        />
      </div>
    ) : null
  ) : (
    <div
      ref={bindContainer}
      data-slot="community-server-rail-items"
      data-folder-motion={animateRailDisplacement ? "true" : undefined}
      className="relative w-full shrink-0"
      style={{
        height: `${displayedRailHeight}px`,
        ...(effectiveMinHeight > 0 ? { minHeight: `${effectiveMinHeight}px` } : {}),
      }}
      onFocusCapture={onItemsFocusCapture}
      onBlurCapture={onItemsBlurCapture}
    >
      {virtualItems.map((virtualItem) => {
        const entry = topEntries[virtualItem.index]
        if (!entry) return null
        if (entry.kind === "server") {
          const server = serverById.get(entry.id)
          if (!server) return null
          return (
            <div
              key={server.id}
              data-index={virtualItem.index}
              ref={measureItem}
              data-rail-focus-entity={formatRailFocusEntity(entry)}
              className="absolute top-0 left-0 w-full"
              style={{ transform: `translate3d(0, ${virtualItem.start - resolvedScrollMargin}px, 0)` }}
            >
              {serverItem(server)}
            </div>
          )
        }
        const folderId = entry.id
        const children = folderServers(folderId)
        const open = renderState.expanded.includes(folderId) && !dragging(entry)
        const isMega = isRailMegaFolder(children.length)
        const isClosing = !open && !isMega && closingFolderIds.has(folderId)
        const showExpandedLayout = open || isClosing
        const mountChildren = showExpandedLayout || (!isMega && retainedNormalFolderIds.has(folderId))
        const active = isServerView && children.some((server) => server.id === activeId)
        const folderMentions = children.reduce((total, server) => total + Math.max(0, server.mentions), 0)
        const operation = preview?.target.kind === "folder" && preview.target.id === folderId && preview.operation !== "append" ? preview.operation : null
        const folderEndActive = activeEndDropFolderId === folderId
        return (
          <div
            key={`folder:${folderId}`}
            data-index={virtualItem.index}
            ref={measureItem}
            className="absolute top-0 left-0 w-full"
            style={{ transform: `translate3d(0, ${virtualItem.start - resolvedScrollMargin}px, 0)` }}
          >
            <div
              data-slot="community-rail-folder-surface"
              data-folder-id={folderId}
              data-rail-focus-entity={formatRailFocusEntity(entry)}
              data-rail-preview={operation || undefined}
              className={`group/folder relative w-full ${showExpandedLayout ? "py-1" : "py-0"}`}
            >
              <RailFolderGapDropTarget dnd={dnd} folderId={folderId} operation="reorder-before" testId={tid.serverRailFolderBefore(folderId)} />
              {virtualItem.index < topEntries.length - 1 && <RailFolderGapDropTarget dnd={dnd} folderId={folderId} operation="reorder-after" testId={tid.serverRailFolderAfter(folderId)} />}
              <div
                data-slot="community-rail-folder-backdrop"
                data-folder-motion={animateRailDisplacement && !isMega ? "true" : undefined}
                style={showExpandedLayout ? { transformOrigin: "top center" } : undefined}
                className={`pointer-events-none absolute bg-accent/50 dark:bg-accent ${showExpandedLayout ? "inset-x-1 inset-y-0 rounded-[12px]" : `inset-x-2 top-0 h-10 ${active ? "rounded-xl" : "rounded-[18px] group-hover/folder:rounded-xl"}`} ${operation === "combine" ? "ring-2 ring-primary" : ""}`}
              />
              {operation && operation !== "combine" && <span data-slot="community-server-rail-insert" className={`pointer-events-none absolute inset-x-2 z-10 h-0.5 rounded-full bg-primary ${operation === "reorder-before" ? "-top-1 -translate-y-1/2" : "-bottom-1 translate-y-1/2"}`} />}
              <div
                data-slot="community-rail-folder-header"
                data-folder-motion={animateRailDisplacement && !isMega ? "true" : undefined}
              >
                <RailFolder folderId={folderId} name={folderNames.get(folderId) ?? "Group"} open={open}
                  active={!open && active}
                  unread={!open && children.some((server) => server.unread || server.mentions > 0)}
                  mentions={open ? 0 : folderMentions}
                  onToggle={() => {
                    const expanding = !expanded.includes(folderId)
                    if (!isMega && children.length > 0) {
                      captureFolderToggle(folderId, expanding ? "expand" : "collapse")
                    }
                    if (expanding) beginFolderExpand(folderId, children.length)
                    else beginFolderCollapse(folderId, children.length)
                    setExpanded((current) => {
                      const nextExpanding = !current.includes(folderId)
                      if (railMutation.isCommandPending()) expansionOverrides.set((previous) => new Map(previous).set(folderId, nextExpanding))
                      return nextExpanding ? [...current, folderId] : current.filter((id) => id !== folderId)
                    })
                  }}
                  folderServers={children} dragging={dragging(entry)} dnd={dnd} dragDescriptionId={dragInstructionsId}
                />
              </div>
              <div
                data-slot="community-rail-folder-grid"
                data-open={open ? "true" : "false"}
                data-mega={isMega ? "true" : undefined}
                className={`relative overflow-hidden ${showExpandedLayout ? "" : "h-0"} ${open ? "" : "pointer-events-none"}`}
                inert={!open}
                aria-hidden={!open || undefined}
              >
                <div data-rail-folder-drawer="" className="min-h-0 overflow-hidden">
                  {mountChildren && (
                    isMega ? (
                      <div className="w-full pt-2">
                        <RailMegaFolderChildren
                          folderId={folderId}
                          childrenServers={children}
                          scrollRef={scrollRef}
                          scrollMargin={virtualItem.start + RAIL_FOLDER_DRAWER_OFFSET}
                          pinnedEntities={pinnedEntities}
                          dnd={dnd}
                          endDropActive={folderEndActive}
                          renderServer={(server) => serverItem(server, true, open)}
                        />
                      </div>
                    ) : (
                      <div
                        data-slot="community-rail-folder-drawer-content"
                        data-open={open ? "true" : "false"}
                        className="flex w-full flex-col items-center gap-2 pt-2"
                      >
                        {children.map((server) => (
                          <div
                            key={server.id}
                            data-rail-focus-entity={formatRailFocusEntity({ kind: "server", id: server.id })}
                            className="w-full"
                          >
                            {serverItem(server, true, open)}
                          </div>
                        ))}
                        {showExpandedLayout && <RailEndDropTarget dnd={dnd} target={{ kind: "folder-content", id: folderId }} testId={tid.serverRailFolderEnd(folderId)} active={folderEndActive} />}
                      </div>
                    )
                  )}
                </div>
              </div>
            </div>
          </div>
        )
      })}
      <RailEndDropTarget dnd={dnd} target={{ kind: "root", id: "root" }} testId={tid.serverRailEnd} active={rootEndActive} positioned top={rootEndDropTop} />
    </div>
  )

  return (
    <ServerRailFrame
      ariaLabel="Server navigation"
      home={home}
      threads={threads}
      items={items}
      footer={serverListPending ? undefined : footer}
      bottomInset={bottomInset}
      navRef={navRef}
      viewportRootRef={viewportRootRef}
      scrollRef={scrollRef}
      addRef={addRef}
      folderMotionActive={animateRailDisplacement}
      activeTab={activeTab}
      add={serverListPending ? undefined : (
        <>
          <RailIcon
            label={<Plus className="size-6" />}
            round
            accent
            tooltip="Add a Server"
            testId={tid.serverAdd}
            onboardingTarget="add-server"
            onClick={() => {
              setCreateOpen(true)
            }}
          />
          {!isPreview && (
            <RailIcon
              label={<Search className="size-5" />}
              round
              accent
              tooltip="Quick Switcher (⌘K)"
              testId={tid.serverRailQuickSwitcher}
              onClick={openQuickSwitcher}
            />
          )}
          {showDownload && (
            <RailIcon
              label={<Download className="size-5" />}
              round
              accent
              tooltip="Download App"
              testId={tid.serverRailDownload}
              href="/download"
              target="_blank"
              rel="noopener noreferrer"
              onClick={() => trackDesktopDownloadClicked({
                surface: "server_rail",
                platform: "unknown",
                delivery: "download_page",
              })}
            />
          )}
        </>
      )}
    >
      <ServerRailDragPreview dnd={dnd} servers={serverById} folderNames={folderNames} state={renderState} activeServerId={isServerView ? activeId : ""} />
      <span id={dragInstructionsId} className="sr-only">
        Drag to move a server or group. On touch screens, hold before moving. Escape cancels.
      </span>
      <span className="sr-only" role="status" aria-live="polite">{announcement}</span>
      {createOpen && (
        <CreateServerDialog
          loadControl={overlayLoad(() => setCreateOpen(false))}
          onClose={() => setCreateOpen(false)}
          onCreateServer={(name, icon) => { onCreateServer?.(name, icon) }}
        />
      )}
    </ServerRailFrame>
  )
}

export const ServerRail = memo(function ServerRail(props: ComponentProps<typeof ServerRailContent>) {
  return <CommunityDndProvider><ServerRailContent {...props} /></CommunityDndProvider>
})

export function ServerRailPending({ bottomInset }: { bottomInset?: number }) {
  return (
    <ServerRailFrame
      ariaHidden
      bottomInset={bottomInset}
      home={(
        <Skeleton
          data-slot="community-home-logo-pending"
          className="size-10 shrink-0 rounded-[9px]"
        />
      )}
      threads={(
        <Skeleton
          data-slot="community-threads-rail-pending"
          className="size-10 shrink-0 rounded-lg"
          style={{ borderRadius: "12px" }}
        />
      )}
      items={<ServerRailSkeleton />}
    />
  )
}

export function ServerRailSkeleton() {
  return (
    <SkeletonGroup
      data-testid={tid.initialRailPending}
      aria-hidden
      className="flex w-full flex-col items-center gap-2"
    >
      {Array.from({ length: 1 }).map((_, index) => (
        <Skeleton key={index} className="size-10 rounded-[20px]" />
      ))}
    </SkeletonGroup>
  )
}
