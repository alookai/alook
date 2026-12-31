"use client"

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import {
  community_shell_rail_servers_label,
} from "#paraglide/messages/community_shell_rail_servers_label"
import { AppSurface } from "@/components/ui/app-surface"
import { ScrollAreaRoot, ScrollAreaViewport } from "@/components/ui/scroll-area"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useServerRailActiveTab } from "@/hooks/community/use-server-rail-active-tab"
import { cn } from "@/lib/utils"
import type { ServerBadge } from "@alook/shared/community-resources"
import { RailIndicator, ServerRailActiveTab } from "./rail-indicator"
import { RailServerIcon } from "./rail-server-icon"

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

export interface EmbeddedRailServerItem {
  readonly id: string
  readonly name: string
  readonly initial: string
  readonly icon?: string | null
  readonly official?: boolean
  readonly badge?: ServerBadge | null
  readonly tooltip?: string
}

const SHELL_SURFACE_CLASS = [
  "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden",
  "rounded-tl-xl rounded-tr-lg rounded-br-none rounded-bl-none",
  "bg-sidebar ring-0 border-x border-t border-border/40 shadow-none",
].join(" ")

export function EmbeddedServerRailShell({
  servers,
  activeKey,
  onSelectServer,
  topSlot,
  railHidden = false,
  railLabel = community_shell_rail_servers_label(),
  railSlot,
  serverSlot,
  serverTestId,
  layoutSeed = "",
  className,
  railViewportClassName,
  children,
}: {
  servers: readonly EmbeddedRailServerItem[]
  activeKey: string
  onSelectServer: (serverId: string) => void
  topSlot?: ReactNode
  railHidden?: boolean
  railLabel?: string
  railSlot?: string
  serverSlot?: string
  serverTestId?: (serverId: string) => string
  layoutSeed?: string
  className?: string
  railViewportClassName?: string
  children: ReactNode
}) {
  const [railNavNode, setRailNavNode] = useState<HTMLElement | null>(null)
  const [isAtTop, setIsAtTop] = useState(true)
  const navRef = useRef<HTMLElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)

  const attachNavRef = (node: HTMLElement | null) => {
    navRef.current = node
    setRailNavNode((prev) => (prev === node ? prev : node))
  }

  useIsomorphicLayoutEffect(() => {
    if (railHidden) return
    const syncTop = () => {
      const el = scrollRef.current
      const nextAtTop = !el || el.scrollTop <= 0.5
      setIsAtTop((prev) => (prev === nextAtTop ? prev : nextAtTop))
    }
    syncTop()
    const el = scrollRef.current
    const observer =
      el && typeof ResizeObserver === "function" ? new ResizeObserver(syncTop) : null
    if (el && observer) observer.observe(el)
    return () => {
      observer?.disconnect()
    }
  }, [railHidden, servers.length])

  const activeTab = useServerRailActiveTab({
    navRef,
    scrollRef,
    activeKey,
    layoutKey: `${layoutSeed}:${railNavNode ? "m" : "u"}:${servers.length}:${isAtTop ? "t" : "s"}`,
    hidden: railHidden || !activeKey,
  })

  return (
    <div
      data-slot="community-shell-root"
      className={cn(
        "flex min-h-0 flex-1 overflow-hidden rounded-2xl border border-border/60 bg-(--app-frame)",
        className,
      )}
    >
      {!railHidden && (
        <div data-community-rail="" className="flex min-h-0">
          <nav
            ref={attachNavRef}
            data-alook="server-rail"
            aria-label={railLabel}
            data-slot={railSlot}
            className={cn(
              "group/rail isolate relative flex min-h-0 w-14 shrink-0 flex-col items-center overflow-visible",
              topSlot ? "pt-3" : "pt-1",
            )}
          >
            {activeTab && <ServerRailActiveTab geometry={activeTab} />}

            {topSlot ? (
              <div className="relative z-1 flex w-full shrink-0 flex-col items-center gap-2">
                {topSlot}
              </div>
            ) : null}

            <ScrollAreaRoot
              data-slot="community-server-rail-viewport"
              className="relative z-1 flex min-h-0 w-full flex-1 flex-col items-center"
            >
              <ScrollAreaViewport
                ref={scrollRef}
                onScroll={(event) => {
                  const nextAtTop = event.currentTarget.scrollTop <= 0.5
                  setIsAtTop((prev) => (prev === nextAtTop ? prev : nextAtTop))
                }}
                className={cn(
                  "h-auto min-h-0 w-full shrink overflow-y-auto overflow-x-clip overscroll-contain",
                  "scroll-fade-y scroll-fade-4 pt-2 pb-2 thin-scrollbar",
                  railViewportClassName,
                )}
              >
                <div className="flex w-full flex-col items-center gap-2.5">
                  {servers.map((server, index) => {
                    const isActive = activeKey === server.id
                    const flushFirst = !topSlot && index === 0 && isAtTop
                    const targetKind = isActive ? (flushFirst ? "home" : "server") : undefined
                    return (
                      <Tooltip key={server.id}>
                        <TooltipTrigger
                          render={(
                            <div
                              data-rail-active-tab-target={targetKind}
                              className="group relative flex w-full justify-center"
                            >
                              <RailIndicator active={isActive} />
                              <div data-rail-active-tab-box="" className="relative size-10">
                                <button
                                  type="button"
                                  aria-label={server.name}
                                  aria-pressed={isActive}
                                  data-embedded-rail-server=""
                                  data-slot={serverSlot}
                                  data-testid={serverTestId?.(server.id)}
                                  onClick={() => onSelectServer(server.id)}
                                  className={cn(
                                    "group/server absolute top-1/2 left-1/2 z-1 grid size-11",
                                    "-translate-x-1/2 -translate-y-1/2 cursor-pointer place-items-center",
                                    "rounded-xl focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                                  )}
                                >
                                  <RailServerIcon
                                    server={{
                                      id: server.id,
                                      name: server.name,
                                      initial: server.initial,
                                      icon: server.icon ?? undefined,
                                      official: server.official,
                                      badge: server.badge,
                                      active: isActive,
                                      unread: false,
                                      mentions: 0,
                                    }}
                                    active={isActive}
                                  />
                                </button>
                              </div>
                            </div>
                          )}
                        />
                        <TooltipContent side="right" sideOffset={8}>
                          {server.tooltip ?? server.name}
                        </TooltipContent>
                      </Tooltip>
                    )
                  })}
                </div>
              </ScrollAreaViewport>
            </ScrollAreaRoot>
          </nav>
        </div>
      )}

      <div className={cn("relative flex min-h-0 min-w-0 flex-1 flex-col", !railHidden && "pt-2 pr-2")}>
        <AppSurface
          data-slot="community-app-surface"
          data-alook="app-surface"
          className={cn(
            SHELL_SURFACE_CLASS,
            railHidden && "rounded-t-none border-t-0 border-x-0",
          )}
        >
          {children}
        </AppSurface>
      </div>
    </div>
  )
}
