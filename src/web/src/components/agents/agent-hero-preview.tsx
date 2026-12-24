"use client"

import { useRef, type CSSProperties, type ReactNode } from "react"
import { Bell, Bot, CalendarDays, ChevronDown, Inbox, Monitor, MoreHorizontal, MoreVertical, Plus, PlusCircle, Send, Settings, UserPlus, Users } from "lucide-react"
import { GeneratedAvatar } from "@/components/avatar/generated-avatar"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { LANDING_HUMAN_AVATARS } from "@/components/home/landing-human-avatars"
import { Card } from "@/components/ui/card"
import { useElementScale } from "@/hooks/use-element-scale"
import type { AgentRuntimePage } from "@/lib/agents"
import styles from "./agents-pages.module.css"

const HUB_DMS = [
  { name: "Nova", seed: "nova", preview: "Claude Code · Online" },
  { name: "Milo", seed: "milo", preview: "Codex · Online" },
  { name: "Austina", seed: "austina", preview: "Antigravity · Online" },
] as const

const HUB_RUNTIMES = [
  ["claude", "Claude"],
  ["codex-cli", "Codex CLI"],
  ["cursor", "Cursor"],
  ["agy", "Antigravity CLI"],
  ["grok", "Grok"],
  ["opencode", "OpenCode"],
  ["pi", "Pi"],
  ["copilot", "GitHub Copilot"],
  ["qoder", "Qoder"],
] as const

const HUB_BOTS = [
  { name: "Nova", seed: "nova", runtime: "claude", subtitle: "Claude · sonnet-4-6" },
  { name: "Milo", seed: "milo", runtime: "codex-cli", subtitle: "Codex CLI · gpt-5.4" },
  { name: "Austina", seed: "austina", runtime: "agy", subtitle: "Antigravity CLI · Default" },
  { name: "Kai", seed: "kai", runtime: "cursor", subtitle: "Cursor · Default" },
] as const

const HUB_NAV = [
  { label: "Friends", icon: Users, active: false },
  { label: "Machines", icon: Monitor, active: true },
  { label: "My Bots", icon: Bot, active: false },
  { label: "Schedule", icon: CalendarDays, active: false },
] as const

const HUMAN_AVATARS = [
  LANDING_HUMAN_AVATARS.gus,
  LANDING_HUMAN_AVATARS.shelly,
  LANDING_HUMAN_AVATARS.tracy,
  LANDING_HUMAN_AVATARS.ruth,
  LANDING_HUMAN_AVATARS.noah,
] as const

function OnlineBadge() {
  return (
    <span className={styles.onlineBadge}>
      <span className="size-1.5 rounded-full bg-status-online" />
      <span>Online</span>
    </span>
  )
}

function PreviewShell({
  initial,
  badgeBg,
  badgeColor,
  serverView,
  sidebar,
  children,
}: {
  initial: string
  badgeBg: string
  badgeColor: string
  serverView: boolean
  sidebar: ReactNode
  children: ReactNode
}) {
  const stageRef = useRef<HTMLDivElement>(null)
  const scale = useElementScale(stageRef, 1120)

  return (
    <div ref={stageRef} className={styles.previewStage} aria-hidden inert>
      <div className={styles.previewCanvas} style={{ "--stage-scale": scale } as CSSProperties}>
        <div className="flex h-full w-full bg-(--app-bg) text-foreground">
          <div className="flex w-14 shrink-0 flex-col items-center gap-2 pt-2 pb-14">
            <img src="/alook.svg" alt="" width={36} height={36} className="size-9 rounded-xl" />
            <div className="flex size-9 items-center justify-center rounded-full font-brand text-base font-medium" style={{ background: badgeBg, color: badgeColor }}>
              {initial}
            </div>
            <div className="flex size-9 items-center justify-center rounded-full border border-border text-muted-foreground">
              <Plus className="size-4" />
            </div>
          </div>

          <div className="relative flex min-w-0 flex-1 flex-col pt-2">
            <div className={`flex min-h-0 flex-1 overflow-hidden border-l border-t border-border/40 bg-background ${serverView ? "rounded-tl-xl" : ""}`}>
              <div className="flex w-60 shrink-0 flex-col bg-sidebar px-2 py-3 pb-14">{sidebar}</div>
              <div className="flex min-w-0 flex-1 flex-col bg-background">{children}</div>
            </div>
            <div className="absolute bottom-0 left-0 z-10 -ml-14 flex h-12 w-74 items-center gap-2 border-t border-r border-border/40 bg-(--app-bg) px-3">
              <img src={LANDING_HUMAN_AVATARS.gus} alt="" width={28} height={28} className="size-7 rounded-full object-cover" />
              <span className="text-xs font-medium">Gus</span>
              <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground"><Inbox className="size-3" />Inbox</span>
              <Settings className="size-3 text-muted-foreground" />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export function AgentsHubPreview() {
  return (
    <PreviewShell
      initial="G"
      badgeBg="#0d9488"
      badgeColor="#fff"
      serverView={false}
      sidebar={(
        <>
          <div className="flex flex-col gap-1">
            {HUB_NAV.map(({ label, icon: Icon, active }) => (
              <div key={label} className={`flex items-center gap-2 rounded-md px-2 py-1.5 text-xs ${active ? "bg-sidebar-accent font-medium text-foreground" : "text-muted-foreground"}`}>
                <Icon className="size-4 shrink-0" />
                <span>{label}</span>
              </div>
            ))}
          </div>
          <div className="mt-4 flex flex-col gap-2 px-1">
            {HUB_DMS.map((dm) => (
              <div key={dm.name} className="flex items-center gap-2 py-0.5">
                <span className="relative shrink-0">
                  <GeneratedAvatar seed={dm.seed} size={28} className="rounded-full" />
                  <span className="absolute right-0 bottom-0 size-2 rounded-full bg-status-online" />
                </span>
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-foreground">{dm.name}</div>
                  <div className="truncate text-xs text-muted-foreground">{dm.preview}</div>
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    >
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-hidden p-6">
        <div className="flex flex-col gap-3">
          <div>
            <div className="font-heading text-lg font-medium text-foreground">Machines</div>
            <p className="text-xs text-muted-foreground">Your connected computers.</p>
          </div>
          <Card className="flex flex-col gap-3 rounded-xl p-4 shadow-none">
            <div className="flex items-start gap-3">
              <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                <Monitor className="size-4" />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-foreground">Gus’s MacBook Pro</span>
                  <OnlineBadge />
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">macOS · Apple Silicon · v0.1.71 · Last seen · Nov 24</p>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {HUB_RUNTIMES.map(([id, label]) => (
                    <span key={id} className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted px-2 py-0.5 text-xs text-foreground">
                      <ProviderLogo provider={id} className="size-3" />
                      {label}
                    </span>
                  ))}
                </div>
              </div>
              <MoreVertical className="size-4 shrink-0 text-muted-foreground" />
            </div>
          </Card>
        </div>

        <div className="flex flex-col gap-3">
          <div className="font-heading text-lg font-medium text-foreground">My Bots</div>
          <div className="grid grid-cols-2 gap-3">
            {HUB_BOTS.map((bot) => (
              <Card key={bot.name} className="flex flex-row items-center gap-3 rounded-xl p-4 shadow-none">
                <GeneratedAvatar seed={bot.seed} size={36} className="shrink-0 rounded-full" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-sm font-medium text-foreground">{bot.name}</span>
                    <OnlineBadge />
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <ProviderLogo provider={bot.runtime} className="size-3 shrink-0" />
                    <span className="truncate">{bot.subtitle}</span>
                  </div>
                </div>
              </Card>
            ))}
          </div>
        </div>
      </div>
    </PreviewShell>
  )
}

export function AgentChannelPreview({ agent }: { agent: AgentRuntimePage }) {
  const channelName = agent.channelPreview.channelName.replace(/^#/, "")
  const humanAvatars = new Map<string, string>()
  for (const msg of agent.channelPreview.messages) {
    if (msg.isHuman && !humanAvatars.has(msg.author)) {
      humanAvatars.set(msg.author, HUMAN_AVATARS[humanAvatars.size % HUMAN_AVATARS.length])
    }
  }

  return (
    <PreviewShell
      initial="S"
      badgeBg="#facc15"
      badgeColor="#18181b"
      serverView={true}
      sidebar={(
        <>
          <div className="flex items-center justify-between px-2 pb-3">
            <span className="inline-flex items-center gap-1 font-brand text-lg font-medium text-foreground">Studio<ChevronDown className="size-3 text-muted-foreground" /></span>
            <UserPlus className="size-4 text-muted-foreground" />
          </div>
          <div className="px-2 py-1 text-xs font-medium text-muted-foreground">Public</div>
          <div className="flex flex-col gap-1 text-xs">
            <div className="flex items-center gap-2 rounded-md bg-sidebar-accent px-2 py-1.5 font-medium text-foreground">
              <span className="text-muted-foreground">/</span>
              <span className="truncate">{channelName}</span>
            </div>
            <div className="flex items-center gap-2 rounded-md px-2 py-1.5 text-muted-foreground">
              <span>/</span>
              <span>general</span>
            </div>
          </div>
        </>
      )}
    >
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-5">
        <div className="flex items-center gap-2 text-sm font-medium text-foreground">
          <span className="text-muted-foreground">/</span>
          <span>{channelName}</span>
        </div>
        <div className="flex items-center gap-3 text-muted-foreground">
          <Users className="size-4" />
          <Bell className="size-4" />
          <MoreHorizontal className="size-4" />
        </div>
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        <div className="flex flex-1 flex-col gap-3 overflow-hidden px-5 py-3">
          {agent.channelPreview.messages.map((msg, index) => (
            <div key={`${msg.author}-${index}`} className="flex items-start gap-3">
              {msg.isHuman ? (
                <img src={humanAvatars.get(msg.author)} alt="" width={36} height={36} className="mt-0.5 size-9 shrink-0 rounded-full object-cover" />
              ) : (
                <GeneratedAvatar seed={(msg.seed ?? msg.author).toLowerCase()} size={36} className="mt-0.5 shrink-0 rounded-full" />
              )}
              <div className="min-w-0 flex-1">
                <div className="flex items-baseline gap-2">
                  <span className="text-sm font-semibold text-foreground">{msg.author}</span>
                  <span className="text-xs text-muted-foreground">Nov 24, 2026, 9:0{index} AM</span>
                </div>
                <p className="mt-0.5 text-base leading-snug text-foreground">
                  {msg.text.split(/(@[A-Za-z0-9_-]+)/g).map((part, i) => (
                    part.startsWith("@") ? <span key={i} className={styles.mentionPill}>{part}</span> : part
                  ))}
                </p>
              </div>
            </div>
          ))}
        </div>

        <div className="mx-4 mb-4 flex items-center gap-3 rounded-xl border border-border bg-muted px-3 py-2 text-muted-foreground">
          <PlusCircle className="size-4 shrink-0" />
          <span className="flex-1 text-base">Message /{channelName}</span>
          <Send className="size-4 shrink-0" />
        </div>
      </div>
    </PreviewShell>
  )
}
