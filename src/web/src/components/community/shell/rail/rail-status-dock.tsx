"use client"

import { createContext, useCallback, useContext, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react"
import { createStore, useSelector } from "@tanstack/react-store"
import { community_bots_tasks_title } from "#paraglide/messages/community_bots_tasks_title"
import { community_shell_rail_bots } from "#paraglide/messages/community_shell_rail_bots"
import { community_shell_rail_dock_menu_label } from "#paraglide/messages/community_shell_rail_dock_menu_label"
import { MoreHorizontal } from "@/components/icons/lucide"
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuLabel,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Separator } from "@/components/ui/separator"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import { useDesktopSlotId } from "@/contexts/community/desktop-tabs"
import {
  useActiveSessions,
  useCloseTasksPanelOnOwnershipDrop,
} from "@/hooks/community/use-active-sessions"
import { useBotTasks } from "@/hooks/community/use-bot-tasks"
import { useRailDockPreference } from "@/hooks/community/use-rail-dock-preference"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useIsMobile } from "@/hooks/use-mobile"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { trackAnalyticsEvent } from "@/lib/analytics-foundation"
import { countOpenBotTasks, type BotTask } from "@/lib/community/models/bot-task"
import type { ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { RAIL_DOCK_TID } from "@/lib/community/rail/rail-dock-preference"
import { useCommunityPreviewNavigation } from "../community-preview-navigation"
import { ActiveSessionsRailCounterView } from "./active-sessions-rail-counter"
import { TasksRailTriggerView } from "./tasks-rail-trigger"

const RailLowerMenuContext = createContext({ menuOpen: false, closeSignal: 0 })
const ABSENT_UI_STORE = createStore<{ tasksPanelOpen: boolean }>({ tasksPanelOpen: false })

export function useRailLowerMenuOpen(): boolean {
  return useContext(RailLowerMenuContext).menuOpen
}

function dispatchContextMenuAtTarget(event: ReactMouseEvent<HTMLButtonElement>): void {
  const rect = event.currentTarget.getBoundingClientRect()
  event.currentTarget.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2,
  }))
}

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
  const [menuState, setMenuState] = useState({ menuOpen: false, closeSignal: 0 })

  return (
    <RailLowerMenuContext.Provider value={menuState}>
      <ContextMenu
        onOpenChange={(nextOpen, details) => {
          if (!details.isCanceled) {
            setMenuState((prev) => ({
              menuOpen: nextOpen,
              closeSignal: nextOpen ? prev.closeSignal + 1 : prev.closeSignal,
            }))
          }
        }}
      >
        <ContextMenuTrigger
          data-slot="community-server-rail-lower-section"
          data-testid={RAIL_DOCK_TID.lowerSection}
          className="relative z-1 flex w-full grow shrink-0 flex-col items-center [-webkit-touch-callout:none]"
        >
          <IconButton
            unstyled
            type="button"
            tooltip="Customize bottom-left bar"
            tooltipSide="right"
            data-slot="community-server-rail-lower-customize"
            data-testid={RAIL_DOCK_TID.lowerCustomize}
            aria-haspopup="menu"
            aria-expanded={menuState.menuOpen}
            onClick={dispatchContextMenuAtTarget}
            className="sr-only rounded-lg bg-sidebar-accent text-foreground focus-visible:not-sr-only focus-visible:relative focus-visible:z-20 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <span className="grid size-11 place-items-center sm:size-9">
              <MoreHorizontal className="size-4" aria-hidden="true" />
            </span>
          </IconButton>
          {children}
        </ContextMenuTrigger>

        <ContextMenuContent
          data-testid={RAIL_DOCK_TID.dockMenu}
          side={isMobile ? "top" : "right"}
          align={isMobile ? "start" : "end"}
          sideOffset={8}
          className="min-w-44"
        >
          <ContextMenuGroup>
            <ContextMenuLabel>{community_shell_rail_dock_menu_label()}</ContextMenuLabel>
            <ContextMenuCheckboxItem
              checked={showTasks}
              onCheckedChange={onToggleTasks}
              closeOnClick={false}
            >
              {community_bots_tasks_title()}
            </ContextMenuCheckboxItem>
            <ContextMenuCheckboxItem
              checked={showCombo}
              onCheckedChange={onToggleCombo}
              closeOnClick={false}
            >
              {community_shell_rail_bots()}
            </ContextMenuCheckboxItem>
          </ContextMenuGroup>
        </ContextMenuContent>
      </ContextMenu>
    </RailLowerMenuContext.Provider>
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
  onSelectTask,
  closeSignal: externalCloseSignal = 0,
  externalTasksOpen = false,
  onPopoverOpen,
  onExternalTasksClose,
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
  onSelectTask?: (task: BotTask) => void
  closeSignal?: number
  externalTasksOpen?: boolean
  onPopoverOpen?: () => void
  onExternalTasksClose?: () => void
  initialComboOpen?: boolean
  initialTasksOpen?: boolean
}) {
  const { menuOpen, closeSignal: menuCloseSignal } = useContext(RailLowerMenuContext)
  const [botsCloseToken, setBotsCloseToken] = useState(0)
  const [tasksCloseToken, setTasksCloseToken] = useState(0)
  const handleOpenBots = useCallback(() => {
    setTasksCloseToken((n) => n + 1)
    onPopoverOpen?.()
  }, [onPopoverOpen])
  const handleOpenTasks = useCallback(() => {
    setBotsCloseToken((n) => n + 1)
    onPopoverOpen?.()
  }, [onPopoverOpen])
  const showComboVisible = showCombo && snapshot.total > 0
  const showTasksVisible = (showTasks && countOpenBotTasks(tasks) > 0) || externalTasksOpen

  if (!showComboVisible && !showTasksVisible) return null

  return (
    <div
      data-slot="community-rail-status-dock"
      data-testid={RAIL_DOCK_TID.statusDock}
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
            closeSignal={menuCloseSignal + externalCloseSignal + botsCloseToken}
            onOpen={handleOpenBots}
            initialOpen={initialComboOpen}
            onOpenBot={onOpenBot}
          />
        )}
        {showTasksVisible && (
          <TasksRailTriggerView
            tasks={tasks}
            viewerUserId={viewerUserId}
            popoverSuppressed={menuOpen}
            closeSignal={menuCloseSignal + externalCloseSignal + tasksCloseToken}
            externalOpen={externalTasksOpen}
            onOpen={handleOpenTasks}
            onExternalClose={onExternalTasksClose}
            initialOpen={initialTasksOpen}
            onSelectTask={onSelectTask}
          />
        )}
      </div>
    </div>
  )
}

export function RailStatusDock({
  closeSignal = 0,
  railVisible = true,
  onPopoverOpen,
}: {
  closeSignal?: number
  railVisible?: boolean
  onPopoverOpen?: () => void
} = {}) {
  const isPreview = useCommunityPreviewNavigation()
  const hydratedClient = useHydratedClient()
  const slotId = useDesktopSlotId()
  const registry = useOptionalCommunityDbRegistry()
  const currentUserId = useOptionalCurrentUserId()
  const enabled = !isPreview && hydratedClient && Boolean(registry)
  const { showCombo, showTasks } = useRailDockPreference(currentUserId)
  const tasksPanelOpen = useSelector(
    registry?.runtime?.ui ?? ABSENT_UI_STORE,
    (s) => s.tasksPanelOpen,
  )
  const snapshot = useActiveSessions({ enabled: enabled && showCombo })
  const { tasks } = useBotTasks({
    enabled: enabled && (showTasks || tasksPanelOpen),
    eager: tasksPanelOpen,
  })
  const handleSelectTask = useCallback((task: BotTask) => {
    registry?.runtime?.ui.actions.setActiveTaskMessageId(task.messageId)
  }, [registry])
  const handleExternalTasksClose = useCallback(() => {
    registry?.runtime?.ui.actions.closeTasksPanel()
  }, [registry])
  const railOwnsTasksPopover = enabled && railVisible && slotId === null
  useCloseTasksPanelOnOwnershipDrop(
    railOwnsTasksPopover,
    tasksPanelOpen,
    handleExternalTasksClose,
  )

  if (!enabled) return null

  return (
    <RailStatusDockView
      snapshot={snapshot}
      tasks={tasks}
      showCombo={showCombo}
      showTasks={showTasks}
      live
      viewerUserId={currentUserId}
      closeSignal={closeSignal}
      externalTasksOpen={railOwnsTasksPopover && tasksPanelOpen}
      onPopoverOpen={onPopoverOpen}
      onExternalTasksClose={handleExternalTasksClose}
      onSelectTask={handleSelectTask}
    />
  )
}
