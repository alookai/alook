"use client"

import { useRef, type CSSProperties, type ReactNode } from "react"
import { agents_preview_my_bots } from "#paraglide/messages/agents_preview_my_bots"
import { community_schedule_heading } from "#paraglide/messages/community_schedule_heading"
import { community_settings_server_create_title } from "#paraglide/messages/community_settings_server_create_title"
import { community_social_friends_tab } from "#paraglide/messages/community_social_friends_tab"
import { home_demo_invite_server_aria } from "#paraglide/messages/home_demo_invite_server_aria"
import { home_preview_machines_heading } from "#paraglide/messages/home_preview_machines_heading"
import * as m from "#paraglide/messages"
import {
  Bot, CalendarDays, ChevronDown, Inbox, MessageSquare, Monitor, Plus, Settings, UserPlus, Users, X,
} from "lucide-react"
import { GeneratedAvatar } from "@/components/avatar/generated-avatar"
import { LANDING_HUMAN_AVATARS } from "@/components/home/landing-human-avatars"
import { IconButton } from "@/components/ui/icon-button"
import { useBrandCjkFont } from "@/hooks/use-brand-cjk-font"
import { useElementScale } from "@/hooks/use-element-scale"
import { cn } from "@/lib/utils"
import styles from "./public-preview.module.css"

export type PreviewChannelCategory = {
  id: string
  name: string
  channels: readonly { id: string; name: string; active?: boolean; type?: "text" | "forum" }[]
}

const HOME_NAV = [
  { key: "home", label: community_social_friends_tab, icon: Users },
  { key: "machine", label: home_preview_machines_heading, icon: Monitor },
  { key: "bots", label: agents_preview_my_bots, icon: Bot },
  { key: "schedule", label: community_schedule_heading, icon: CalendarDays },
] as const

const HOME_DMS = [
  { name: "Nova", seed: "nova", subtitle: "Claude Code · Online" },
  { name: "Milo", seed: "milo", subtitle: "Codex · Online" },
  { name: "Austina", seed: "austina", subtitle: "Antigravity · Online" },
] as const

const DEFAULT_CHANNELS: readonly PreviewChannelCategory[] = [
  { id: "cat-public", name: "Public", channels: [{ id: "ch-general", name: "general", active: true }] },
]

const navRow = (active?: boolean) =>
  cn(
    "flex items-center gap-2 rounded-md px-2 py-1.5 text-xs",
    active ? "bg-sidebar-accent font-medium text-foreground" : "text-muted-foreground",
  )

export function PublicAvatar(props: { src?: string | null; seed: string; size?: number; className?: string }) {
  const { src, seed, size = 36, className = "" } = props
  if (src && (src.startsWith("/") || src.startsWith("http"))) {
    return (
      <img
        src={src}
        alt=""
        width={size}
        height={size}
        className={cn("shrink-0 rounded-full object-cover", className)}
        style={{ width: size, height: size }}
      />
    )
  }
  const beamSeed = src?.startsWith("avatar:beam:") ? src.slice("avatar:beam:".length) : seed
  return <GeneratedAvatar seed={beamSeed || "?"} size={size} className={cn("shrink-0 rounded-full", className)} />
}

export function PublicOnlineBadge() {
  return (
    <span className={styles.onlineBadge}>
      <span className="size-1.5 rounded-full bg-status-online" />
      <span>{m.common_status_online()}</span>
    </span>
  )
}

export function PublicUserRow(props: {
  name: string
  seed: string
  src?: string
  subtitle?: string
  subtitleMono?: boolean
  size?: number
}) {
  const { name, seed, src, subtitle, subtitleMono = false, size = 28 } = props
  return (
    <div className="flex items-center gap-2.5">
      <span className="relative shrink-0">
        <PublicAvatar src={src} seed={seed} size={size} />
        <span className="absolute right-0 bottom-0 size-2 rounded-full bg-status-online" />
      </span>
      <div className="min-w-0">
        <div className="truncate text-xs font-medium text-foreground">{name}</div>
        {subtitle && (
          <div className={cn("truncate text-muted-foreground", subtitleMono ? "font-mono text-2xs" : "text-xs")}>
            {subtitle}
          </div>
        )}
      </div>
    </div>
  )
}

export function PublicPreviewShell(props: {
  scene?: "home" | "machine" | "bots" | "server"
  server?: boolean
  serverName?: string
  serverBadge?: { initial: string; bg: string; color: string }
  channels?: readonly PreviewChannelCategory[]
  userAvatar?: string
  ariaHidden?: boolean
  children: ReactNode
}) {
  const {
    scene = "home", server = false, serverName = "Studio", serverBadge,
    channels = DEFAULT_CHANNELS, userAvatar = LANDING_HUMAN_AVATARS.gus, ariaHidden = false, children,
  } = props
  const stageRef = useRef<HTMLDivElement>(null)
  const scale = useElementScale(stageRef, 1120)
  const badge = serverBadge ?? (server ? { initial: "S", bg: "#facc15", color: "#18181b" } : null)
  useBrandCjkFont([badge?.initial, serverName])

  return (
    <div
      ref={stageRef}
      data-testid="landing-motion-stage"
      className={styles.previewStage}
      aria-hidden={ariaHidden || undefined}
      inert={ariaHidden || undefined}
    >
      <div className={styles.previewCanvas} style={{ "--stage-scale": scale } as CSSProperties}>
        <div className="flex h-full w-full bg-(--app-bg) text-foreground">
          <div className="flex w-14 shrink-0 flex-col items-center gap-2 pt-2 pb-14">
            <img src="/alook.svg" alt="" width={36} height={36} className="size-9 rounded-xl" />
            {badge && (
              <div
                className="flex size-9 items-center justify-center rounded-full font-brand text-base font-medium"
                style={{ background: badge.bg, color: badge.color }}
              >
                {badge.initial}
              </div>
            )}
            <IconButton
              type="button"
              variant="ghost"
              size="icon"
              tooltip={community_settings_server_create_title()}
              data-testid="community-server-add"
              className="size-9 rounded-full border border-border text-muted-foreground"
            >
              <Plus className="size-4" />
            </IconButton>
          </div>
          <div className="relative flex min-w-0 flex-1 flex-col pt-2">
            <div
              className={cn(
                "flex min-h-0 flex-1 overflow-hidden bg-background",
                scene === "server" && "rounded-tl-xl",
              )}
            >
              <aside className="flex w-60 shrink-0 flex-col bg-sidebar px-2 py-3 pb-14">
                {scene === "server" ? (
                  <>
                    <div className="flex items-center justify-between px-2 pb-3">
                      <span className="inline-flex items-center gap-1 font-brand text-lg font-medium text-foreground">
                        {serverName}
                        <ChevronDown className="size-3 text-muted-foreground" />
                      </span>
                      <IconButton
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        tooltip={home_demo_invite_server_aria()}
                        data-testid="community-invite-entry"
                        className="text-muted-foreground"
                      >
                        <UserPlus className="size-4" />
                      </IconButton>
                    </div>
                    {channels.map((cat) => (
                      <div key={cat.id} className="flex flex-col gap-1">
                        <div className="px-2 py-1 text-xs font-medium text-muted-foreground">{cat.name}</div>
                        {cat.channels.map((ch) => (
                          <div
                            key={ch.id}
                            data-testid={`community-channel-row-${ch.name}`}
                            className={navRow(ch.active)}
                          >
                            {ch.type === "forum" ? (
                              <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" />
                            ) : (
                              <span className="text-muted-foreground">/</span>
                            )}
                            <span className="truncate">{ch.name}</span>
                          </div>
                        ))}
                      </div>
                    ))}
                  </>
                ) : (
                  <>
                    <div className="flex flex-col gap-1">
                      {HOME_NAV.map(({ key, label, icon: Icon }) => (
                        <div key={key} className={navRow(key === scene)}>
                          <Icon className="size-4 shrink-0" />
                          <span>{label()}</span>
                        </div>
                      ))}
                    </div>
                    <div className="mt-4 flex flex-col gap-2.5 px-1">
                      {HOME_DMS.map((dm) => (
                        <PublicUserRow key={dm.name} name={dm.name} seed={dm.seed} subtitle={dm.subtitle} />
                      ))}
                    </div>
                  </>
                )}
              </aside>
              <div className="relative flex min-w-0 flex-1 flex-col bg-background">{children}</div>
            </div>
            <div className="absolute bottom-0 left-0 z-10 -ml-14 flex h-12 w-74 items-center gap-2 bg-(--app-bg) px-3">
              <PublicAvatar src={userAvatar} seed="gus" size={28} />
              <span className="text-xs font-medium" translate="no">Gus</span>
              <span className="ml-auto inline-flex items-center gap-1 text-xs text-muted-foreground">
                <Inbox className="size-3" />
                {m.home_preview_inbox()}
              </span>
              <Settings className="size-3 text-muted-foreground" />
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

export function PublicSheetOverlay(props: { title: string; footer: ReactNode; children: ReactNode }) {
  return (
    <div className="absolute inset-0 z-20 flex justify-end bg-black/25">
      <div className="flex h-full w-110 max-w-full flex-col bg-background shadow-2xl">
        <div className="flex items-center justify-between px-6 pt-5 pb-3">
          <div className="text-lg font-semibold">{props.title}</div>
          <X className="size-4 text-muted-foreground" />
        </div>
        <div data-slot="sheet-body" className="min-h-0 flex-1 overflow-hidden px-6 py-3">
          {props.children}
        </div>
        <div className="flex items-center justify-end gap-2 px-6 py-4">{props.footer}</div>
      </div>
    </div>
  )
}
