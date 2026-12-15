"use client"

import { useState } from "react"
import { ChevronRight } from "@/components/icons/lucide"
import { Avatar } from "@/components/community/community-avatar"
import { DmSidebarBotTasksFolder } from "@/components/community/channels/dm/dm-sidebar-bot-tasks"
import { BotWorkingBadgeView } from "@/components/community/social/bot-working-badge"
import { WorkRunningBars } from "@/components/community/work/work-running-bars"
import { IconButton } from "@/components/ui/icon-button"
import {
  ScrollAreaContent,
  ScrollAreaRoot,
  ScrollAreaViewport,
  ScrollBar,
} from "@/components/ui/scroll-area"
import type { ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

function toggleKey(prev: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(prev)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

export function ActiveSessionsPopoverBody({ snapshot }: { snapshot: ActiveSessionsSnapshot }) {
  const [collapsedBots, setCollapsedBots] = useState<ReadonlySet<string>>(() => new Set())
  const [collapsedProjects, setCollapsedProjects] = useState<ReadonlySet<string>>(() => new Set())

  const hasBotGroups = snapshot.botGroups.length > 0
  const hasWorkbenchGroups = snapshot.workbenchGroups.length > 0

  return (
    <ScrollAreaRoot className="min-h-0 flex-1">
      <ScrollAreaViewport
        aria-label="Active sessions"
        className="max-h-[min(32rem,calc(100dvh-7.5rem))] w-full overflow-x-hidden overflow-y-auto overscroll-contain scroll-fade-y scroll-fade-4"
      >
        <ScrollAreaContent className="flex flex-col p-2">
          {hasBotGroups && (
            <section aria-label="Bots" className="flex flex-col">
              <div className="flex min-h-7 items-center px-2">
                <h3
                  data-slot="active-sessions-section-heading"
                  className="text-xs font-semibold text-muted-foreground/80"
                >
                  Bots
                </h3>
              </div>

              <ul className="flex flex-col">
                {snapshot.botGroups.map((group) => {
                  const hasTasks = group.tasks.length > 0
                  const isExpanded = !collapsedBots.has(group.botId)
                  return (
                    <li
                      key={group.botId}
                      data-testid={tid.serverRailActiveSessionsBotGroup(group.botId)}
                      className="flex min-w-0 flex-col"
                    >
                      <div className="group/dm-row relative flex w-full items-center">
                        <div
                          data-slot="active-sessions-bot-row"
                          className="flex w-full items-center rounded-lg px-2 py-2 transition-colors duration-150"
                        >
                          <span
                            data-slot="active-sessions-bot-avatar"
                            className="inline-flex shrink-0"
                          >
                            <Avatar
                              label={group.avatar || group.name[0] || "B"}
                              seed={group.botId}
                              src={group.avatar && !group.avatar.startsWith("avatar:") && group.avatar.length > 2 ? group.avatar : undefined}
                              size={32}
                              presence="online"
                              ringColor="var(--tn-paper-raised,var(--popover))"
                            />
                          </span>
                          <div className="ml-3 min-w-0 flex-1 text-left">
                            <div className="truncate text-sm leading-tight font-medium text-foreground">
                              {group.name}
                            </div>
                            {group.isWorking ? (
                              <div className="mt-0.5 flex items-center text-xs leading-tight">
                                <BotWorkingBadgeView
                                  botId={group.botId}
                                  authorName={group.name}
                                  isWorking
                                  statusEmoji={group.statusEmoji}
                                  statusLabel={group.statusText}
                                  tasks={group.tasks}
                                  ownedByViewer
                                  interactive={false}
                                  compact
                                  className="max-w-full"
                                />
                              </div>
                            ) : (
                              <div className="mt-0.5 truncate text-xs leading-tight text-muted-foreground">
                                {group.tasks.length} {group.tasks.length === 1 ? "active task" : "active tasks"}
                              </div>
                            )}
                          </div>
                          {hasTasks && (
                            <span aria-hidden="true" className="ml-3 inline-flex size-7 shrink-0 sm:size-6" />
                          )}
                        </div>

                        {hasTasks && (
                          <span className="pointer-events-none absolute inset-y-0 right-2 z-10 flex items-center">
                            <IconButton
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              data-slot="dm-bot-tasks-toggle"
                              data-testid={tid.dmBotTasksToggle(group.botId)}
                              tooltip={isExpanded ? "Collapse parallel tasks" : "Expand parallel tasks"}
                              aria-expanded={isExpanded}
                              aria-controls={isExpanded ? tid.dmBotTasksFolder(group.botId) : undefined}
                              className="pointer-events-auto rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground sm:size-6"
                              onClick={() => setCollapsedBots((prev) => toggleKey(prev, group.botId))}
                            >
                              <ChevronRight
                                className={cn(
                                  "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                                  isExpanded && "rotate-90",
                                )}
                              />
                            </IconButton>
                          </span>
                        )}
                      </div>

                      {hasTasks && (
                        <DmSidebarBotTasksFolder
                          botId={group.botId}
                          tasks={group.tasks}
                          expanded={isExpanded}
                          defaultShowAll
                        />
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}

          {hasWorkbenchGroups && (
            <section
              aria-label="Workbench"
              className={cn("flex flex-col", hasBotGroups && "mt-1.5 border-t border-border/50 pt-1.5")}
            >
              <div className="flex min-h-7 items-center px-2">
                <h3
                  data-slot="active-sessions-section-heading"
                  className="text-xs font-semibold text-muted-foreground/80"
                >
                  Workbench
                </h3>
              </div>

              <ul className="flex flex-col">
                {snapshot.workbenchGroups.map((project) => {
                  const isCollapsed = collapsedProjects.has(project.projectKey)
                  return (
                    <li
                      key={project.projectKey}
                      data-testid={tid.serverRailActiveSessionsProjectGroup(project.projectKey)}
                      className="flex min-w-0 flex-col pb-0.5"
                    >
                      <button
                        type="button"
                        data-slot="active-sessions-project-toggle"
                        aria-expanded={!isCollapsed}
                        onClick={() => setCollapsedProjects((prev) => toggleKey(prev, project.projectKey))}
                        className="flex min-h-7.5 w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2 py-0.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none sm:py-1"
                      >
                        <span className="flex min-w-0 flex-1 items-center gap-2">
                          <ChevronRight
                            data-slot="active-sessions-project-chevron"
                            className={cn(
                              "size-3.5 shrink-0 text-muted-foreground/70 transition-transform duration-180 ease-continuity motion-reduce:transition-none",
                              !isCollapsed && "rotate-90",
                            )}
                            aria-hidden="true"
                          />
                          <span className="min-w-0 truncate font-semibold text-foreground/90">
                            {project.projectName}
                          </span>
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          {isCollapsed && (
                            <span
                              data-slot="active-sessions-project-collapsed-running"
                              className="inline-flex items-center gap-1 font-mono text-xs text-(--status-online) tabular-nums"
                              aria-label={`${project.threads.length} running`}
                            >
                              <WorkRunningBars size="sm" align="center" />
                              <span>{project.threads.length}</span>
                            </span>
                          )}
                          <span
                            data-slot="active-sessions-project-count"
                            className="font-mono text-xs text-muted-foreground/65 tabular-nums"
                          >
                            {project.threads.length}
                          </span>
                        </span>
                      </button>

                      {!isCollapsed && project.threads.map((thread, index) => (
                        <div
                          key={thread.channelId}
                          data-slot="active-sessions-wb-thread-wrap"
                          data-first={index === 0 ? "true" : undefined}
                          data-last={index === project.threads.length - 1 ? "true" : undefined}
                          className="relative pb-0.5 pl-5.5"
                        >
                          <div
                            data-slot="active-sessions-thread-row"
                            data-testid={tid.serverRailActiveSessionsThreadRow(thread.channelId)}
                            className="flex min-h-7.5 w-full items-center gap-2 rounded-lg px-2 py-1 transition-colors duration-150"
                          >
                            <span
                              data-slot="active-sessions-thread-bars"
                              className="flex size-3.5 shrink-0 items-center justify-center"
                            >
                              <WorkRunningBars size="sm" align="center" />
                            </span>
                            <div
                              title={thread.title}
                              data-slot="active-sessions-thread-title"
                              className="min-w-0 flex-1 truncate text-xs leading-snug font-medium text-foreground/85"
                            >
                              {thread.title}
                            </div>
                            <span
                              data-slot="active-sessions-thread-phase"
                              className="shrink-0 font-mono text-xs leading-none text-(--status-online) tabular-nums"
                            >
                              now
                            </span>
                          </div>
                        </div>
                      ))}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}
        </ScrollAreaContent>
      </ScrollAreaViewport>
      <ScrollBar />
    </ScrollAreaRoot>
  )
}
