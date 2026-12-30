"use client"

import { community_machines_install_agent_aria } from "#paraglide/messages/community_machines_install_agent_aria"
import {
  community_machines_needs_agent_group_aria,
} from "#paraglide/messages/community_machines_needs_agent_group_aria"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  EMPTY_STATE_INSTALL_AGENT_ACTIONS,
  trackEmptyStateCtaClick,
} from "@/hooks/community/use-empty-state-telemetry"
import {
  DESKTOP_AGENT_INSTALL_GUIDES,
  type DesktopAgentInstallGuide,
} from "@/lib/community/desktop-onboarding-agents"
import { tid } from "@/lib/community/testids"
import { cn } from "@/lib/utils"

export function AgentInstallShortcutIcons({
  onSelect,
  onPreload,
  preview = false,
}: {
  onSelect: (agentId: DesktopAgentInstallGuide["id"]) => void
  onPreload?: () => void
  preview?: boolean
}) {
  return (
    <div
      role="group"
      aria-label={community_machines_needs_agent_group_aria()}
      className="flex shrink-0 items-center gap-2"
    >
      {DESKTOP_AGENT_INSTALL_GUIDES.map((guide) => {
        const label = community_machines_install_agent_aria({ agent: guide.name })
        return (
          <Tooltip key={guide.id}>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  data-testid={tid.machinesNeedsAgentShortcut(guide.id)}
                  aria-label={label}
                  onPointerEnter={onPreload}
                  onFocus={onPreload}
                  onClick={() => {
                    trackEmptyStateCtaClick(
                      "machines",
                      "needs_agent",
                      EMPTY_STATE_INSTALL_AGENT_ACTIONS[guide.id],
                      { preview },
                    )
                    onSelect(guide.id)
                  }}
                  className={cn(
                    "grid size-11 place-items-center rounded-lg border border-border/80",
                    "bg-background text-foreground shadow-xs transition",
                    "hover:-translate-y-px hover:border-ring/60 hover:bg-accent/40",
                    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    "motion-reduce:transition-none sm:size-9",
                  )}
                />
              }
            >
              <ProviderLogo provider={guide.id} className="size-4.5" />
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
          </Tooltip>
        )
      })}
    </div>
  )
}

export function AgentInstallShortcutCards({
  onSelect,
}: {
  onSelect?: (agentId: DesktopAgentInstallGuide["id"]) => void
}) {
  return (
    <div
      role="group"
      aria-label={community_machines_needs_agent_group_aria()}
      className="grid w-full max-w-md grid-cols-2 gap-2.5 sm:grid-cols-4"
    >
      {DESKTOP_AGENT_INSTALL_GUIDES.map((guide) => (
        <button
          key={guide.id}
          type="button"
          data-testid={tid.botsNeedsAgentShortcut(guide.id)}
          aria-label={community_machines_install_agent_aria({ agent: guide.name })}
          onClick={() => {
            trackEmptyStateCtaClick(
              "bots",
              "needs_agent",
              EMPTY_STATE_INSTALL_AGENT_ACTIONS[guide.id],
            )
            onSelect?.(guide.id)
          }}
          className={cn(
            "flex min-h-22 flex-col items-center justify-center gap-2 rounded-xl",
            "border border-border/80 bg-card/80 px-2.5 py-3.5 text-foreground shadow-xs",
            "transition hover:-translate-y-px hover:border-ring/60 hover:bg-accent/40",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            "motion-reduce:transition-none",
          )}
        >
          <ProviderLogo provider={guide.id} className="size-6 shrink-0" />
          <span className="text-xs font-medium leading-tight whitespace-nowrap">
            {guide.name}
          </span>
        </button>
      ))}
    </div>
  )
}
