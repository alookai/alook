"use client"

import {
  useRef,
  useState,
} from "react"
import { useQueryClient } from "@tanstack/react-query"
import { ChevronRight, Home, X } from "@/components/icons/lucide"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Avatar } from "@/components/community/community-avatar"
import { BotTaskSpinner } from "@/components/community/channels/dm/bot-task-spinner"
import { DmSidebarBotTasksFolder } from "@/components/community/channels/dm/dm-sidebar-bot-tasks"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { useCreateOrGetDm } from "@/hooks/community/mutations"
import { toastApiError } from "@/lib/api/client"
import { useOptionalCommunityDbRegistry } from "@/lib/community-db/projections"
import { findCachedActiveDmId } from "@/lib/community/channels/dm-cache"
import { formatSessionModelLabel } from "@/lib/community/bots/model-logo-provider"
import { dmHref } from "@/lib/community/navigation/community-route"
import { formatActiveSessionsCount, type ActiveSessionsSnapshot } from "@/lib/community/rail/active-sessions-model"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

type ActiveSessionsPopoverBodyProps = {
  snapshot: ActiveSessionsSnapshot
  showClose?: boolean
  onClose?: () => void
  onOpenBot?: (botId: string) => void
}

const SectionHeading = ({ title }: { title: string }) => (
  <div className="flex min-h-7 items-center justify-between gap-2 px-2">
    <h4 data-slot="active-sessions-section-heading" className="text-xs font-semibold text-muted-foreground/80">{title}</h4>
  </div>
)

function InlineModelIcon({ provider }: { provider?: string | null }) {
  if (!provider) return null
  return (
    <span
      data-slot="active-sessions-model-icon"
      data-provider={provider}
      aria-hidden="true"
      className="inline-flex size-3 shrink-0 items-center justify-center text-foreground/60"
    >
      <ProviderLogo provider={provider} className="size-3 shrink-0" />
    </span>
  )
}

function ActiveSessionsLiveList({
  snapshot,
  onClose,
  onOpenBot,
}: {
  snapshot: ActiveSessionsSnapshot
  onClose?: () => void
  onOpenBot?: (botId: string) => void
}) {
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set())
  const toggle = (key: string) => setCollapsed((prev) => { const next = new Set(prev); if (next.has(key)) next.delete(key); else next.add(key); return next })
  const openBot = (botId: string) => { onOpenBot?.(botId); onClose?.() }
  const hasBots = snapshot.botGroups.length > 0

  return (
    <ScrollAreaRoot className="min-h-0 flex-1 overflow-hidden">
      <ScrollAreaViewport
        data-slot="active-sessions-scroll"
        aria-label="Active sessions"
        className="h-full max-h-[min(29rem,calc(100dvh-11rem))] w-full touch-pan-y overflow-x-hidden overflow-y-auto overscroll-y-contain rounded-b-2xl scroll-fade-y scroll-fade-4"
      >
        <ScrollAreaContent className="flex flex-col p-2">
          {hasBots && (
            <section aria-label="Bots" className="flex flex-col">
              <SectionHeading title="Bots" />
              <ul className="flex flex-col">
                {snapshot.botGroups.map((group) => {
                  const hasTasks = group.tasks.length > 0
                  const key = `bot:${group.botId}`
                  const isExpanded = !collapsed.has(key)
                  const folderId = tid.serverRailActiveSessionsBotTasksFolder(group.botId)
                  const displayModel = formatSessionModelLabel(group.modelProvider, group.modelLabel)
                  const showMetaLine = Boolean(group.modelProvider || displayModel || hasTasks)
                  return (
                    <li key={group.botId} data-testid={tid.serverRailActiveSessionsBotGroup(group.botId)} className="flex min-w-0 flex-col">
                      <div
                        data-slot="active-sessions-bot-row"
                        className={cn(
                          "group/dm-row relative flex w-full items-center rounded-lg px-2 transition-colors duration-150",
                          hasTasks && isExpanded ? "pt-2 pb-1" : "py-2",
                        )}
                      >
                        <button
                          type="button"
                          data-testid={tid.serverRailActiveSessionsBotRow(group.botId)}
                          aria-label={`Open ${group.name}`}
                          title={group.modelLabel ?? undefined}
                          onClick={() => openBot(group.botId)}
                          className="absolute inset-0 cursor-pointer rounded-lg focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                        />
                        <span data-slot="active-sessions-bot-avatar" className="pointer-events-none relative z-10 inline-flex shrink-0">
                          <Avatar
                            label={group.avatar || group.name}
                            seed={group.botId}
                            size={32}
                            presence="online"
                            ringColor="var(--tn-paper-raised,var(--popover))"
                          />
                        </span>
                        <div className="pointer-events-none relative z-10 ml-3 min-w-0 flex-1 text-left">
                          <div className="truncate text-sm leading-tight font-semibold text-foreground">{group.name}</div>
                          <div
                            data-slot="active-sessions-bot-meta"
                            className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs leading-tight text-muted-foreground/80"
                          >
                            <span
                              data-slot="active-sessions-bot-status"
                              data-status={group.isWorking ? "working" : "idle"}
                              aria-hidden="true"
                              className="inline-flex h-4 w-3 shrink-0 items-center justify-center"
                            >
                              {group.isWorking ? (
                                <BotTaskSpinner />
                              ) : (
                                <Home
                                  data-slot="active-sessions-bot-idle-icon"
                                  className="size-3 text-muted-foreground/75"
                                  strokeWidth={1.9}
                                />
                              )}
                            </span>
                            <span className="sr-only">{group.isWorking ? "Working" : "Idle"}</span>
                            {showMetaLine && (
                              <span className="flex min-w-0 items-center gap-1">
                                <InlineModelIcon provider={group.modelProvider} />
                                {displayModel && (
                                  <span data-slot="active-sessions-bot-model" className="min-w-0 truncate font-mono">
                                    {displayModel}
                                  </span>
                                )}
                                {(group.modelProvider || displayModel) && hasTasks && (
                                  <span aria-hidden="true" className="shrink-0 text-muted-foreground/60">·</span>
                                )}
                                {hasTasks && (
                                  <span data-slot="active-sessions-bot-task-count" className="shrink-0 tabular-nums">
                                    {group.tasks.length} {group.tasks.length === 1 ? "task" : "tasks"}
                                  </span>
                                )}
                              </span>
                            )}
                          </div>
                        </div>
                        {hasTasks && (
                          <IconButton
                            type="button"
                            variant="ghost"
                            size="icon-sm"
                            data-slot="dm-bot-tasks-toggle"
                            data-testid={tid.serverRailActiveSessionsBotTasksToggle(group.botId)}
                            tooltip={isExpanded ? "Collapse tasks" : "Expand tasks"}
                            aria-expanded={isExpanded}
                            aria-controls={isExpanded ? folderId : undefined}
                            className="relative z-10 ml-2 shrink-0 rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-foreground max-sm:after:-inset-2 sm:size-6"
                            onClick={(e) => { e.stopPropagation(); toggle(key) }}
                          >
                            <ChevronRight className={cn("size-3.5 transition-transform duration-150 motion-reduce:transition-none", isExpanded && "rotate-90")} />
                          </IconButton>
                        )}
                      </div>
                      {hasTasks && (
                        <DmSidebarBotTasksFolder
                          botId={group.botId}
                          tasks={group.tasks}
                          expanded={isExpanded}
                          defaultShowAll
                          fallbackModelProvider={group.modelProvider}
                          fallbackModelLabel={group.modelLabel}
                          testIds={{ folder: folderId, row: tid.serverRailActiveSessionsBotTasksRow, showMore: tid.serverRailActiveSessionsBotTasksShowMore(group.botId) }}
                        />
                      )}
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

function ActiveSessionsPopoverBodyView({
  snapshot,
  showClose = false,
  onClose,
  onOpenBot,
}: ActiveSessionsPopoverBodyProps) {
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <header
        data-slot="active-sessions-live-header"
        className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border/50 px-4 sm:h-11"
      >
        <div className="flex min-w-0 items-baseline gap-2">
          <h3 className="shrink-0 text-sm font-semibold tracking-tight text-foreground">Live</h3>
          <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
            {formatActiveSessionsCount(snapshot.total)}
          </span>
        </div>
        {showClose && onClose && (
          <IconButton
            type="button"
            variant="ghost"
            size="icon-sm"
            data-slot="active-sessions-close"
            data-testid={tid.serverRailActiveSessionsClose}
            aria-label="Close active sessions"
            tooltip="Close"
            className="relative isolate size-7 shrink-0 rounded-lg text-muted-foreground hover:bg-sidebar-accent hover:text-foreground max-sm:after:-inset-2 sm:size-6"
            onClick={onClose}
          >
            <X className="size-3.5" />
          </IconButton>
        )}
      </header>
      <ActiveSessionsLiveList
        snapshot={snapshot}
        onClose={onClose}
        onOpenBot={onOpenBot}
      />
    </div>
  )
}

function ActiveSessionsLivePopoverBody(props: ActiveSessionsPopoverBodyProps) {
  const queryClient = useQueryClient()
  const registry = useOptionalCommunityDbRegistry()
  const createOrGetDm = useCreateOrGetDm()
  const openingBotRef = useRef(false)
  const openBot = (botId: string) => {
    if (props.onOpenBot) { props.onOpenBot(botId); return }
    const nav = registry?.runtime.ui.get().uiHandlers.navigatePath
    if (!nav) return
    const cachedDmId = findCachedActiveDmId(queryClient, botId)
    if (cachedDmId) { nav(dmHref(cachedDmId)); return }
    if (openingBotRef.current) return
    openingBotRef.current = true
    void createOrGetDm.mutateAsync({ userId: botId })
      .then(({ conversation }) => registry?.runtime.ui.get().uiHandlers.navigatePath?.(dmHref(conversation.id)))
      .catch((error) => toastApiError(error, "Failed to open bot DM"))
      .finally(() => { openingBotRef.current = false })
  }
  return <ActiveSessionsPopoverBodyView {...props} onOpenBot={openBot} />
}

export function ActiveSessionsPopoverBody({ live = false, ...props }: ActiveSessionsPopoverBodyProps & { live?: boolean }) {
  return live ? <ActiveSessionsLivePopoverBody {...props} /> : <ActiveSessionsPopoverBodyView {...props} />
}
