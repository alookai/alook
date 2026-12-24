"use client"

import { createContext, useCallback, useContext, useState, type ReactNode } from "react"
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuLabel,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { Separator } from "@/components/ui/separator"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import { useActiveSessions } from "@/hooks/community/use-active-sessions"
import { useBotTasks } from "@/hooks/community/use-bot-tasks"
import { useRailDockPreference } from "@/hooks/community/use-rail-dock-preference"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { countOpenBotTasks, type BotTask } from "@/lib/community/models/bot-task"
import type { ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { tid } from "@/lib/community/testids"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"
import { ActiveSessionsRailCounterView } from "./active-sessions-rail-counter"
import { TasksRailTriggerView } from "./tasks-rail-trigger"

const RailLowerMenuOpenContext = createContext(false)

export function RailLowerMenuView({
  showCombo,
  showTasks,
  onToggleCombo,
  onToggleTasks,
  children,
}: {
  showCombo: boolean
  showTasks: boolean
  onToggleCombo: (next: boolean) => void
  onToggleTasks: (next: boolean) => void
  children: ReactNode
}) {
  const isMobile = useIsMobile()
  const [menuOpen, setMenuOpen] = useState(false)

  return (
    <RailLowerMenuOpenContext.Provider value={menuOpen}>
      <ContextMenu
        onOpenChange={(nextOpen, details) => {
          if (!details.isCanceled) setMenuOpen(nextOpen)
        }}
      >
        <ContextMenuTrigger
          data-slot="community-server-rail-lower-section"
          data-testid={tid.serverRailLowerSection}
          style={{ WebkitTouchCallout: "none" }}
          className="relative z-1 flex min-h-0 w-full flex-1 flex-col items-center [-webkit-touch-callout:none]"
        >
          {children}
        </ContextMenuTrigger>

        <ContextMenuContent
          data-testid={tid.serverRailDockMenu}
          side={isMobile ? "top" : "right"}
          align={isMobile ? "start" : "end"}
          sideOffset={8}
          className="min-w-44"
        >
          <ContextMenuGroup>
            <ContextMenuLabel>Bottom-left bar</ContextMenuLabel>
            <ContextMenuCheckboxItem
              checked={showTasks}
              onCheckedChange={onToggleTasks}
              closeOnClick={false}
            >
              Tasks
            </ContextMenuCheckboxItem>
            <ContextMenuCheckboxItem
              checked={showCombo}
              onCheckedChange={onToggleCombo}
              closeOnClick={false}
            >
              Bots
            </ContextMenuCheckboxItem>
          </ContextMenuGroup>
        </ContextMenuContent>
      </ContextMenu>
    </RailLowerMenuOpenContext.Provider>
  )
}

export function RailLowerMenu({ children }: { children: ReactNode }) {
  const currentUserId = useOptionalCurrentUserId()
  const { showCombo, showTasks, setShowCombo, setShowTasks } = useRailDockPreference(currentUserId)

  const handleToggleCombo = useCallback((next: boolean) => {
    setShowCombo(next)
    trackAnalyticsEvent({
      kind: "feature",
      name: "feature.use",
      surface: "server_rail",
      target: next ? "rail_dock_bots_show" : "rail_dock_bots_hide",
    })
  }, [setShowCombo])

  const handleToggleTasks = useCallback((next: boolean) => {
    setShowTasks(next)
    trackAnalyticsEvent({
      kind: "feature",
      name: "feature.use",
      surface: "server_rail",
      target: next ? "rail_dock_tasks_show" : "rail_dock_tasks_hide",
    })
  }, [setShowTasks])

  return (
    <RailLowerMenuView
      showCombo={showCombo}
      showTasks={showTasks}
      onToggleCombo={handleToggleCombo}
      onToggleTasks={handleToggleTasks}
    >
      {children}
    </RailLowerMenuView>
  )
}

export function RailStatusDockView({
  snapshot,
  tasks,
  showCombo,
  showTasks,
  live = false,
  viewerUserId,
  onOpenBot,
  onOpenThread,
  onSelectTask,
  initialComboOpen = false,
  initialTasksOpen = false,
}: {
  snapshot: ActiveSessionsSnapshot
  tasks: readonly BotTask[]
  showCombo: boolean
  showTasks: boolean
  live?: boolean
  viewerUserId?: string | null
  onOpenBot?: (botId: string) => void
  onOpenThread?: (channelId: string) => void
  onSelectTask?: (task: BotTask) => void
  initialComboOpen?: boolean
  initialTasksOpen?: boolean
}) {
  const menuOpen = useContext(RailLowerMenuOpenContext)
  const showComboVisible = showCombo && snapshot.total > 0
  const showTasksVisible = showTasks && countOpenBotTasks(tasks) > 0

  if (!showComboVisible && !showTasksVisible) return null

  return (
    <div
      data-slot="community-rail-status-dock"
      data-testid={tid.serverRailStatusDock}
      className="flex w-full flex-col items-center [&:first-child>[data-slot=community-rail-status-dock-divider]]:hidden"
    >
      <Separator
        aria-hidden="true"
        data-slot="community-rail-status-dock-divider"
        className="mb-1.5 bg-border/55 dark:bg-border/45 data-horizontal:w-5"
      />
      <div
        data-slot="community-rail-status-dock-items"
        className="flex w-full flex-col items-center gap-1"
      >
        {showComboVisible && (
          <ActiveSessionsRailCounterView
            snapshot={snapshot}
            live={live}
            popoverSuppressed={menuOpen}
            initialOpen={initialComboOpen}
            onOpenBot={onOpenBot}
            onOpenThread={onOpenThread}
          />
        )}
        {showTasksVisible && (
          <TasksRailTriggerView
            tasks={tasks}
            viewerUserId={viewerUserId}
            popoverSuppressed={menuOpen}
            initialOpen={initialTasksOpen}
            onSelectTask={onSelectTask}
          />
        )}
      </div>
    </div>
  )
}

export function RailStatusDock({ isWorkThreadsRoute = false }: { isWorkThreadsRoute?: boolean }) {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const registry = useOptionalCommunityDbRegistry()
  const currentUserId = useOptionalCurrentUserId()
  const enabled = !isPreview && hydratedClient && Boolean(registry)
  const { showCombo, showTasks } = useRailDockPreference(currentUserId)
  const snapshot = useActiveSessions({ enabled: enabled && showCombo, isWorkThreadsRoute })
  const { tasks } = useBotTasks({ enabled: enabled && showTasks })
  const handleSelectTask = useCallback((task: BotTask) => {
    registry?.runtime.ui.actions.setActiveTaskMessageId(task.messageId)
  }, [registry])

  if (!enabled) return null

  return (
    <RailStatusDockView
      snapshot={snapshot}
      tasks={tasks}
      showCombo={showCombo}
      showTasks={showTasks}
      live
      viewerUserId={currentUserId}
      onSelectTask={handleSelectTask}
    />
  )
}
