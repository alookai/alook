"use client"

import type { ReactNode } from "react"
import {
  community_machines_pair_copy_command_tooltip,
} from "#paraglide/messages/community_machines_pair_copy_command_tooltip"
import { common_action_done } from "#paraglide/messages/common_action_done"
import { common_filter_all } from "#paraglide/messages/common_filter_all"
import {
  community_messages_timeline_reply_many,
} from "#paraglide/messages/community_messages_timeline_reply_many"
import {
  community_messages_timeline_reply_one,
} from "#paraglide/messages/community_messages_timeline_reply_one"
import { community_shell_member_list_tooltip } from "#paraglide/messages/community_shell_member_list_tooltip"
import { community_social_profile_send_message } from "#paraglide/messages/community_social_profile_send_message"
import { home_demo_connect_machine_short } from "#paraglide/messages/home_demo_connect_machine_short"
import { home_preview_machines_heading } from "#paraglide/messages/home_preview_machines_heading"
import { home_preview_terminal_heading } from "#paraglide/messages/home_preview_terminal_heading"
import { home_preview_terminal_instructions } from "#paraglide/messages/home_preview_terminal_instructions"
import { home_preview_terminal_title } from "#paraglide/messages/home_preview_terminal_title"
import {
  ArrowLeft, Bell, Copy, MessageSquare, Monitor, MoreHorizontal, MoreVertical, MousePointer2, PlusCircle, Send,
  Terminal, Users,
} from "lucide-react"
import { ProviderLogo } from "@/components/brand/provider-logo"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { IconButton } from "@/components/ui/icon-button"
import { runtimeLabel } from "@/lib/community/bots/runtime-label"
import { defaultTutorialPair, type TutorialPair } from "@/lib/step-guides"
import { cn } from "@/lib/utils"
import { PublicAvatar, PublicOnlineBadge, PublicPreviewShell, PublicSheetOverlay } from "./public-preview-shell"
import styles from "./public-preview.module.css"

export type PreviewMessage = {
  id: string
  authorId: string
  authorName: string
  authorAvatar?: string | null
  content: string
  createdAt?: string
  timeLabel?: string
  grouped?: boolean
  image?: { url: string; name: string; width: number; height: number }
}

export type PreviewForumPost = {
  id: string
  title: string
  preview: string
  authorName: string
  tags: readonly string[]
  messageCount: number
  participants: readonly { id: string; avatar?: string | null }[]
}

export type PreviewMachine = {
  id: string
  displayName: string
  hostname?: string
  subtitle?: string
  platform: "darwin" | "win32" | "linux"
  runtimes: readonly (string | readonly [string, string])[]
}

const PAIRING_COMMAND = "npx --yes @alook/daemon@latest daemon start --machine-key <YOUR_MACHINE_KEY>"
const KEYCAP =
  "invisible col-start-1 row-start-1 justify-self-end rounded-xs border border-border px-1.5 py-0.5 opacity-0"
const OS_LABELS = { darwin: "macOS · Apple Silicon", win32: "Windows · x64", linux: "Linux · x64" } as const
const RUNTIME_CHIP =
  "inline-flex items-center gap-1.5 rounded-md border border-border bg-muted px-2 py-0.5 text-xs text-foreground"

export function PublicChannelHeader(props: { channel: string; kind?: "text" | "forum" | "thread" }) {
  const { channel, kind = "text" } = props
  const lead =
    kind === "thread" ? (
      <ArrowLeft className="size-4 shrink-0 text-muted-foreground" />
    ) : kind === "forum" ? (
      <MessageSquare className="size-4 shrink-0 text-muted-foreground" />
    ) : (
      <span className="text-muted-foreground">/</span>
    )
  return (
    <header className="flex h-12 shrink-0 items-center justify-between px-5">
      <div className="flex min-w-0 items-center gap-2 text-sm font-medium text-foreground">
        {lead}
        <span className="truncate">{channel}</span>
      </div>
      <div className="flex items-center gap-3 text-muted-foreground">
        <IconButton
          type="button"
          variant="ghost"
          size="icon-xs"
          tooltip={community_shell_member_list_tooltip()}
        >
          <Users className="size-4" />
        </IconButton>
        <Bell className="size-4" />
        <MoreHorizontal className="size-4" />
      </div>
    </header>
  )
}

function formatMessageTime(iso?: string, fallback?: string): string {
  if (fallback) return fallback
  const date = iso ? new Date(iso) : null
  if (!date || Number.isNaN(date.getTime())) return "9:00 AM"
  const h = date.getUTCHours()
  return `${h % 12 || 12}:${String(date.getUTCMinutes()).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`
}

export function PublicMessageRow(props: { message: PreviewMessage; mentionPattern?: RegExp }) {
  const { message, mentionPattern = /(@[^#\s]+#\d{4})/g } = props
  return (
    <div className="flex items-start gap-3 px-5 py-1">
      {message.grouped ? (
        <div className="w-9 shrink-0" />
      ) : (
        <PublicAvatar src={message.authorAvatar} seed={message.authorId} size={36} className="mt-0.5" />
      )}
      <div className="min-w-0 flex-1">
        {!message.grouped && (
          <div className="flex items-baseline gap-2">
            <span className="text-sm font-semibold text-foreground">{message.authorName}</span>
            <span className="text-xs text-muted-foreground">
              {formatMessageTime(message.createdAt, message.timeLabel)}
            </span>
          </div>
        )}
        <p className="mt-0.5 text-base leading-snug text-foreground">
          {message.content.split(mentionPattern).map((part, idx) =>
            part.startsWith("@") && part.length > 1 ? (
              <span key={idx} className={styles.mentionHighlight}>
                {part.replace(/#\d{4}$/, "")}
              </span>
            ) : (
              part
            ),
          )}
        </p>
        {message.image && (
          <img
            src={message.image.url}
            alt={message.image.name}
            width={message.image.width}
            height={message.image.height}
            className="mt-2 max-h-56 w-auto rounded-lg object-cover"
          />
        )}
      </div>
    </div>
  )
}

export function PublicComposerPreview(props: { hasText?: boolean; placeholder?: string; children?: ReactNode }) {
  const { hasText = false, placeholder, children } = props
  return (
    <div className="mx-4 mb-4 flex items-center gap-3 rounded-xl border border-border bg-muted px-3 py-2">
      <PlusCircle className="size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1">
        {children ?? <span className="text-base text-muted-foreground">{placeholder}</span>}
      </div>
      <IconButton
        type="button"
        variant={hasText ? "default" : "ghost"}
        size="icon-xs"
        tooltip={community_social_profile_send_message()}
        className="size-7 shrink-0 rounded-lg"
      >
        <Send className="size-3.5" />
      </IconButton>
    </div>
  )
}

export function PublicMachineCard({ machine }: { machine: PreviewMachine }) {
  const os = OS_LABELS[machine.platform]
  const meta = machine.subtitle ?? (machine.hostname ? `${machine.hostname} · ${os}` : os)
  return (
    <Card className="flex flex-col gap-3 rounded-xl p-4 shadow-none">
      <div className="flex items-start gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
          <Monitor className="size-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground">{machine.displayName}</span>
            <PublicOnlineBadge />
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">{meta}</p>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {machine.runtimes.map((entry) => {
              const id = typeof entry === "string" ? entry : entry[0]
              const label = typeof entry === "string" ? runtimeLabel(entry) : entry[1]
              return (
                <span key={id} className={RUNTIME_CHIP}>
                  <ProviderLogo provider={id} className="size-3" />
                  {label}
                </span>
              )
            })}
          </div>
        </div>
        <MoreVertical className="size-4 shrink-0 text-muted-foreground" />
      </div>
    </Card>
  )
}

export function PublicBotCard(props: {
  name: string
  seed: string
  runtime: string
  subtitle?: string
  modelName?: string | null
}) {
  const { name, seed, runtime, subtitle, modelName } = props
  const label = subtitle ?? `${runtimeLabel(runtime)}${modelName ? ` · ${modelName}` : ""}`
  return (
    <Card className="flex flex-row items-center gap-3 rounded-xl p-4 shadow-none">
      <PublicAvatar seed={seed} size={36} />
      <div className="min-w-0">
        <div className="flex items-center gap-2">
          <span className="truncate text-sm font-medium text-foreground">{name}</span>
          <PublicOnlineBadge />
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          <ProviderLogo provider={runtime} className="size-3 shrink-0" />
          <span className="truncate">{label}</span>
        </div>
      </div>
    </Card>
  )
}

export function PublicForumView({ posts, tags }: { posts: readonly PreviewForumPost[]; tags: readonly string[] }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-hidden px-5 py-3">
      {tags.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <span className="rounded-full bg-foreground px-3 py-1 text-xs font-medium text-background">
            {common_filter_all()}
          </span>
          {tags.map((tag) => (
            <span key={tag} className="rounded-full bg-muted px-3 py-1 text-xs text-muted-foreground">{tag}</span>
          ))}
        </div>
      )}
      <div className="flex flex-col gap-3">
        {posts.map((post) => (
          <Card
            key={post.id}
            data-testid={`community-forum-post-${post.id}`}
            className="flex flex-col gap-2 rounded-xl p-4 shadow-none"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="truncate text-sm font-semibold text-foreground">{post.title}</div>
              <span className="shrink-0 text-xs text-muted-foreground">
                {post.messageCount === 1
                  ? community_messages_timeline_reply_one()
                  : community_messages_timeline_reply_many({ count: String(post.messageCount) })}
              </span>
            </div>
            <p className="line-clamp-2 text-xs text-muted-foreground">{post.preview}</p>
            <div className="mt-1 flex items-center gap-2">
              <div className="flex -space-x-1.5">
                {post.participants.slice(0, 4).map((p) => (
                  <PublicAvatar key={p.id} src={p.avatar} seed={p.id} size={20} className="ring-2 ring-background" />
                ))}
              </div>
              <span className="text-xs text-muted-foreground">{post.authorName}</span>
              <div className="ml-auto flex gap-1.5">
                {post.tags.map((t) => (
                  <span key={t} className="rounded-md bg-muted px-2 py-0.5 text-2xs text-muted-foreground">{t}</span>
                ))}
              </div>
            </div>
          </Card>
        ))}
      </div>
    </div>
  )
}

export function PublicConnectMachineFrames(props: {
  agents?: TutorialPair
  pointerClassName?: string
  pointerSize?: number
  userAvatar?: string
}) {
  const { agents = defaultTutorialPair, pointerClassName, pointerSize = 30, userAvatar } = props
  const machineFrame = (body: ReactNode) => (
    <div data-demo-frame>
      <PublicPreviewShell scene="machine" userAvatar={userAvatar}>{body}</PublicPreviewShell>
    </div>
  )
  const header = (
    <div className="flex flex-1 flex-col gap-6 p-6">
      <header className="flex items-center justify-between">
        <div className="text-xl font-medium">{home_preview_machines_heading()}</div>
        <Button data-connect-entry>{home_demo_connect_machine_short()}</Button>
      </header>
    </div>
  )
  return (
    <>
      {machineFrame(header)}
      {machineFrame(
        <>
          {header}
          <PublicSheetOverlay
            title={home_demo_connect_machine_short()}
            footer={<Button variant="secondary">{common_action_done()}</Button>}
          >
            <div className="flex flex-col gap-4">
              <div className="text-sm font-medium text-foreground">{home_preview_terminal_heading()}</div>
              <p className="text-xs text-muted-foreground">{home_preview_terminal_instructions()}</p>
              <div className="flex items-center gap-2 rounded-lg bg-muted p-3">
                <code className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{PAIRING_COMMAND}</code>
                <IconButton
                  type="button"
                  size="icon-sm"
                  variant="secondary"
                  tooltip={community_machines_pair_copy_command_tooltip()}
                >
                  <Copy className="size-3.5" />
                </IconButton>
              </div>
            </div>
          </PublicSheetOverlay>
        </>,
      )}
      <div data-demo-frame>
        <div
          className={cn(
            "m-auto w-[calc(100%-32px)] max-w-130 overflow-hidden rounded-lg border border-border",
            "bg-background font-mono text-foreground max-sm:w-[calc(100%-16px)]",
          )}
        >
          <div
            className="flex items-center gap-2 bg-muted/50 px-3.5 py-2.5 text-xs text-muted-foreground max-sm:px-2.5"
            data-terminal-header
          >
            <Terminal size={14} aria-hidden="true" />
            <span>{home_preview_terminal_title()}</span>
            <span className="ml-auto grid">
              <span className={KEYCAP} data-paste-key translate="no">⌘ V</span>
              <span className={KEYCAP} data-enter-key translate="no">Enter ↵</span>
            </span>
          </div>
          <pre
            className="m-0 p-5 font-mono text-xs leading-6 whitespace-pre-wrap wrap-anywhere max-sm:px-3 max-sm:py-2.5"
            data-command
          >
            <span className="select-none text-muted-foreground">$ </span>
            <span data-command-text>{PAIRING_COMMAND}</span>
            <span data-terminal-newline>{"\n"}</span>
            <span className={styles.terminalCaret} data-terminal-caret />
          </pre>
        </div>
      </div>
      {machineFrame(
        <div className="flex flex-1 flex-col gap-6 p-6">
          <div className="text-xl font-medium">{home_preview_machines_heading()}</div>
          <PublicMachineCard
            machine={{
              id: "tutorial-machine",
              displayName: "Studio Mac",
              hostname: "studio-mac",
              platform: "darwin",
              runtimes: agents,
            }}
          />
        </div>,
      )}
      <MousePointer2 className={pointerClassName} data-demo-pointer size={pointerSize} fill="var(--background)" />
    </>
  )
}
