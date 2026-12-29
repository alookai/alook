import type { LocalTriggerSummary } from "@alook/shared"
import * as m from "#paraglide/messages"
import { Database, FileText, Folder, Globe } from "@/components/icons/lucide"
import { formatRelativeTime } from "@/lib/community/format-time"
import type { PrivacyStarterPreset } from "./bot-privacy-panel-shell"

export function buildLocalTriggerStarterPresets(): readonly PrivacyStarterPreset[] {
  return [
    {
      id: "watch-folder",
      title: m.community_bots_local_triggers_preset_folder_title(),
      description: m.community_bots_local_triggers_preset_folder_desc(),
      icon: Folder,
      prompt:
        "Help me set up a local trigger on my computer to watch a folder and wake you up "
        + "when files are added or changed. First ask me which folder and what changes matter.",
    },
    {
      id: "check-file-log",
      title: m.community_bots_local_triggers_preset_file_title(),
      description: m.community_bots_local_triggers_preset_file_desc(),
      icon: FileText,
      prompt:
        "Help me set up a local trigger on my computer to check a local file or log on a schedule "
        + "and wake you up when something needs attention. First ask me which file to watch.",
    },
    {
      id: "monitor-database",
      title: m.community_bots_local_triggers_preset_db_title(),
      description: m.community_bots_local_triggers_preset_db_desc(),
      icon: Database,
      prompt:
        "Help me set up a local trigger on my computer to check a local database on a schedule "
        + "and wake you up when a condition matches. First ask me what to check.",
    },
    {
      id: "poll-custom-api",
      title: m.community_bots_local_triggers_preset_tool_title(),
      description: m.community_bots_local_triggers_preset_tool_desc(),
      icon: Globe,
      prompt:
        "Help me set up a local trigger on my computer to poll a custom tool or API on a schedule "
        + "and wake you up when something changes. First ask me what endpoint or command to check.",
    },
  ]
}

export function formatLocalTriggerInterval(intervalSec: number): string {
  if (intervalSec < 60) {
    return m.community_bots_local_triggers_every_sec({ count: String(intervalSec) })
  }
  if (intervalSec === 60) return m.community_bots_local_triggers_every_minute()
  if (intervalSec < 3600) {
    return m.community_bots_local_triggers_every_min({ count: String(Math.round(intervalSec / 60)) })
  }
  if (intervalSec === 3600) return m.community_bots_local_triggers_every_hour()
  if (intervalSec < 86_400) {
    return m.community_bots_local_triggers_every_hours({ count: String(Math.round(intervalSec / 3600)) })
  }
  if (intervalSec === 86_400) return m.community_bots_local_triggers_every_day()
  return m.community_bots_local_triggers_every_days({ count: String(Math.round(intervalSec / 86_400)) })
}

export function formatNextRunLabel(nextRunAt: string | null, nowMs: number): string | null {
  if (!nextRunAt) return null
  const ms = Date.parse(nextRunAt)
  if (!Number.isFinite(ms)) return null
  const diffMs = ms - nowMs
  if (diffMs <= 0) return m.community_bots_local_triggers_due_now()
  const mins = Math.ceil(diffMs / 60_000)
  if (mins <= 1) return m.community_bots_local_triggers_next_soon()
  if (mins < 60) return m.community_bots_local_triggers_next_mins({ count: String(mins) })
  const hours = Math.round(mins / 60)
  if (hours < 24) return m.community_bots_local_triggers_next_hours({ count: String(hours) })
  const days = Math.round(hours / 24)
  return m.community_bots_local_triggers_next_days({ count: String(days) })
}

export function resolveTriggerStatus(trigger: LocalTriggerSummary): {
  label: string
  dotClass: string
  textClass: string
  pulsing?: boolean
} {
  if (trigger.inFlight) {
    return {
      label: m.community_bots_local_triggers_status_checking(),
      dotClass: "bg-primary",
      textClass: "text-primary",
      pulsing: true,
    }
  }
  if (trigger.lastStatus === "paused_failures" && !trigger.running) {
    return {
      label: m.community_bots_local_triggers_status_paused_errors(),
      dotClass: "bg-warning",
      textClass: "text-warning",
    }
  }
  if (trigger.running || trigger.enabled) {
    return {
      label: m.community_bots_tasks_running(),
      dotClass: "bg-approval-pass",
      textClass: "text-muted-foreground",
    }
  }
  return {
    label: m.community_bots_local_triggers_status_paused(),
    dotClass: "bg-muted-foreground/50",
    textClass: "text-muted-foreground",
  }
}

export function formatLastActivity(trigger: LocalTriggerSummary, nowMs: number): string {
  if (trigger.lastFiredAt) {
    return m.community_bots_local_triggers_last_woke({
      time: formatRelativeTime(trigger.lastFiredAt, nowMs),
    })
  }
  if (trigger.lastRunAt) {
    return m.community_bots_local_triggers_checked_ago({
      time: formatRelativeTime(trigger.lastRunAt, nowMs),
    })
  }
  return m.community_bots_local_triggers_not_checked()
}
