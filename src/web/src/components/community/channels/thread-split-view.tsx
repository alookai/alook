"use client"

import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefCallback, type RefObject } from "react"
import { useDefaultLayout, type GroupImperativeHandle, type Layout, type LayoutChangedMeta } from "react-resizable-panels"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useSplitPanelRevealMotion } from "@/hooks/use-surface-continuity-motion"
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"
import { ConversationResolutionPendingFrame } from "./conversation-resolution-pending-frame"
import styles from "./thread-split-view.module.css"

const THREAD_SPLIT_PARENT_MIN_WIDTH = 320
export const THREAD_SPLIT_PANEL_MIN_WIDTH = 360
export const THREAD_SPLIT_PANEL_MAX_WIDTH = 800
const THREAD_SPLIT_PANEL_STYLE: CSSProperties = { overflow: "hidden", contain: "layout style" }

const threadSplitLayoutStorage = {
  getItem: (key: string) => typeof window === "undefined" ? null : window.localStorage.getItem(key),
  setItem: (key: string, value: string) => {
    if (typeof window !== "undefined") window.localStorage.setItem(key, value)
  },
}

export function ThreadSplitView({
  split,
  layoutPending = false,
  parent,
  thread,
  conversationSubtype = "thread",
  resolvingParent = false,
  modeMarkerRef,
  parentReadPaused = false,
  onResumeParentRead,
  revealScopeKey,
  allowSplit = true,
}: {
  split: boolean
  layoutPending?: boolean
  parent: ReactNode
  thread: ReactNode
  conversationSubtype?: "unknown" | "text" | "forum" | "thread"
  resolvingParent?: boolean
  modeMarkerRef?: RefCallback<HTMLElement>
  parentReadPaused?: boolean
  onResumeParentRead?: () => void
  revealScopeKey?: string
  allowSplit?: boolean
}) {
  const isThread = conversationSubtype === "thread"
  const hasPrimaryParent = !isThread && !split && !layoutPending && parent != null && thread == null
  // Latch split-group eligibility on mount so mobile sessions never mount
  // react-resizable-panels (avoiding synchronous offsetWidth/offsetLeft layout
  // reads on channel entry) while mobile <-> desktop resizes keep the mounted
  // primary conversation DOM intact without remounting.
  const [allowPrimarySplitGroup] = useState(allowSplit)
  const needsSplitGroup = split
    || layoutPending
    || (allowPrimarySplitGroup && (isThread || conversationSubtype === "unknown" || hasPrimaryParent))
  const resumeParentRead = parentReadPaused ? onResumeParentRead : undefined
  const threadSectionRef = useRef<HTMLElement | null>(null)
  useSplitPanelRevealMotion({
    ref: threadSectionRef,
    open: split,
    settled: !layoutPending && !resolvingParent,
    scopeKey: revealScopeKey,
    enabled: isThread,
  })

  return (
    <main
      data-testid={isThread ? tid.threadSplit : undefined}
      data-layout={layoutPending || resolvingParent ? "pending" : split ? "split" : "full"}
      data-layout-pending={layoutPending || undefined}
      data-community-conversation-subtype={conversationSubtype === "unknown" ? undefined : conversationSubtype}
      className={cn("relative flex min-h-0 min-w-0 flex-1", styles.layout, layoutPending && styles.pendingLayout)}
      style={{
        "--thread-split-parent-min": `${THREAD_SPLIT_PARENT_MIN_WIDTH}px`,
        "--thread-split-thread-min": `${THREAD_SPLIT_PANEL_MIN_WIDTH}px`,
        "--thread-split-thread-max": `${THREAD_SPLIT_PANEL_MAX_WIDTH}px`,
      } as CSSProperties}
    >
      <div aria-hidden data-thread-split-probe="" className={styles.modeProbe}>
        <span ref={modeMarkerRef} className={styles.modeMarker} />
      </div>
      {needsSplitGroup ? (
        <ThreadSplitPanelGroup
          split={split}
          layoutPending={layoutPending}
          resolvingParent={resolvingParent}
          isThread={isThread}
          hasPrimaryParent={hasPrimaryParent}
          parentReadPaused={parentReadPaused}
          resumeParentRead={resumeParentRead}
          parent={parent}
          thread={thread}
          threadSectionRef={threadSectionRef}
        />
      ) : (
        <div
          aria-hidden={resolvingParent || undefined}
          inert={resolvingParent || undefined}
          className={cn("flex min-h-0 min-w-0 flex-1 flex-col bg-background", resolvingParent && "invisible")}
        >
          <section
            ref={threadSectionRef}
            data-alook={isThread ? "thread-panel" : undefined}
            data-testid={isThread ? tid.threadSplitPanel : undefined}
            aria-label={isThread ? "Thread" : "Conversation"}
            className="flex min-h-0 min-w-0 flex-1 flex-col"
          >
            {hasPrimaryParent ? parent : thread}
          </section>
        </div>
      )}
      {resolvingParent && <div className="absolute inset-0 flex min-h-0 flex-col">
        <ConversationResolutionPendingFrame />
      </div>}
    </main>
  )
}

function ThreadSplitPanelGroup({
  split,
  layoutPending,
  resolvingParent,
  isThread,
  hasPrimaryParent,
  parentReadPaused,
  resumeParentRead,
  parent,
  thread,
  threadSectionRef,
}: {
  split: boolean
  layoutPending: boolean
  resolvingParent: boolean
  isThread: boolean
  hasPrimaryParent: boolean
  parentReadPaused: boolean
  resumeParentRead?: () => void
  parent: ReactNode
  thread: ReactNode
  threadSectionRef: RefObject<HTMLElement | null>
}) {
  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: "community-thread-split-layout",
    onlySaveAfterUserInteractions: true,
    storage: threadSplitLayoutStorage,
  })
  const hydratedClient = useHydratedClient()
  const groupRef = useRef<GroupImperativeHandle | null>(null)
  const hydratedLayoutAppliedRef = useRef(hydratedClient && split)
  const savedLayoutRef = useRef<Layout | undefined>(defaultLayout)
  const layoutStateRef = useRef({
    split,
    resolvingParent,
    hydratedClient,
    defaultLayout,
    onLayoutChanged,
  })
  const restorePersistedLayout = useCallback(() => {
    const state = layoutStateRef.current
    if (!state.hydratedClient || !state.split || state.resolvingParent || hydratedLayoutAppliedRef.current
      || !groupRef.current) return
    const targetLayout = savedLayoutRef.current ?? state.defaultLayout
    if (!targetLayout) {
      hydratedLayoutAppliedRef.current = true
      return
    }
    const currentLayout = groupRef.current.getLayout()
    const currentKeys = Object.keys(currentLayout)
    if (currentKeys.length === 0) return
    hydratedLayoutAppliedRef.current = true
    const alreadyMatches = currentKeys.length === Object.keys(targetLayout).length
      && currentKeys.every((key) => Math.abs((currentLayout[key] ?? 0) - (targetLayout[key] ?? 0)) < 0.01)
    if (!alreadyMatches) {
      groupRef.current.setLayout(targetLayout)
    }
  }, [])
  useLayoutEffect(() => {
    layoutStateRef.current = {
      split,
      resolvingParent,
      hydratedClient,
      defaultLayout,
      onLayoutChanged,
    }
    if (!split || resolvingParent) {
      hydratedLayoutAppliedRef.current = false
      return
    }
    restorePersistedLayout()
  }, [defaultLayout, hydratedClient, onLayoutChanged, resolvingParent, restorePersistedLayout, split])
  const handleLayoutChanged = useCallback((layout: Layout, meta: LayoutChangedMeta) => {
    const state = layoutStateRef.current
    if (!state.split || state.resolvingParent) return
    if (meta.isUserInteraction) {
      hydratedLayoutAppliedRef.current = true
      savedLayoutRef.current = layout
      state.onLayoutChanged(layout, meta)
      return
    }
    if (!hydratedLayoutAppliedRef.current) {
      restorePersistedLayout()
      if (hydratedLayoutAppliedRef.current) return
    }
    state.onLayoutChanged(layout, meta)
  }, [restorePersistedLayout])

  const groupActive = (split || hasPrimaryParent) && !resolvingParent

  return (
    <ResizablePanelGroup
      id="community-thread-split-layout"
      orientation="horizontal"
      groupRef={groupRef}
      defaultLayout={hydratedClient ? defaultLayout : undefined}
      onLayoutChanged={groupActive ? handleLayoutChanged : undefined}
      disabled={!groupActive}
      aria-hidden={resolvingParent || undefined}
      inert={resolvingParent || undefined}
      className={cn(
        "min-h-0 flex-1",
        "*:data-[layout-hidden=true]:flex-none!",
        "*:data-[layout-hidden=true]:w-0!",
        "*:data-[layout-hidden=true]:min-w-0!",
        "*:data-[layout-hidden=true]:max-w-0!",
        "*:data-[layout-hidden=true]:overflow-hidden!",
        "*:data-[layout-active=true]:flex-1!",
        "*:data-[layout-active=true]:min-w-0!",
        "*:data-[layout-active=true]:max-w-none!",
        resolvingParent && "invisible",
      )}
    >
      <ResizablePanel
        id="parent"
        defaultSize="56%"
        minSize={THREAD_SPLIT_PARENT_MIN_WIDTH}
        disabled={!groupActive}
        data-layout-hidden={!split && !layoutPending && !hasPrimaryParent || undefined}
        data-layout-active={hasPrimaryParent || undefined}
        style={THREAD_SPLIT_PANEL_STYLE}
        className="flex min-h-0 min-w-0 flex-col"
      >
        {(split || layoutPending || hasPrimaryParent) && <section
          data-testid={split || layoutPending ? tid.threadSplitParent : undefined}
          data-thread-parent={split || layoutPending ? "" : undefined}
          data-read-observation-paused={split && parentReadPaused ? true : undefined}
          onPointerDownCapture={split ? resumeParentRead : undefined}
          onWheelCapture={split ? resumeParentRead : undefined}
          onKeyDownCapture={split ? resumeParentRead : undefined}
          inert={!split && !hasPrimaryParent}
          aria-hidden={(!split && !hasPrimaryParent) || undefined}
          aria-label={split || layoutPending ? "Parent conversation" : "Conversation"}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          {parent}
        </section>}
      </ResizablePanel>
      {((split || hasPrimaryParent) && !resolvingParent || layoutPending) && <ResizableHandle
        aria-label="Resize thread panel"
        disabled={!split || resolvingParent}
        hidden={hasPrimaryParent}
        aria-hidden={hasPrimaryParent || undefined}
        data-layout-hidden={hasPrimaryParent || undefined}
        className={cn("bg-border/60", hasPrimaryParent && "pointer-events-none")}
      />}
      <ResizablePanel
        id="thread"
        defaultSize="44%"
        minSize={THREAD_SPLIT_PANEL_MIN_WIDTH}
        maxSize={THREAD_SPLIT_PANEL_MAX_WIDTH}
        disabled={!groupActive}
        data-layout-hidden={hasPrimaryParent || undefined}
        data-layout-active={!split && !layoutPending && !hasPrimaryParent || undefined}
        style={THREAD_SPLIT_PANEL_STYLE}
        className="flex min-h-0 min-w-0 flex-col bg-background"
      >
        {!hasPrimaryParent && <section
          ref={threadSectionRef}
          data-alook={isThread ? "thread-panel" : undefined}
          data-testid={isThread ? tid.threadSplitPanel : undefined}
          aria-label={isThread ? split ? "Thread panel" : "Thread" : "Conversation"}
          className="flex min-h-0 min-w-0 flex-1 flex-col"
        >
          {thread}
        </section>}
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
