import type { LocalTriggerSummary } from "@alook/shared"
import {
  community_bots_local_triggers_checked_ago,
} from "#paraglide/messages/community_bots_local_triggers_checked_ago"
import { community_bots_local_triggers_due_now } from "#paraglide/messages/community_bots_local_triggers_due_now"
import {
  community_bots_local_triggers_every_day,
} from "#paraglide/messages/community_bots_local_triggers_every_day"
import {
  community_bots_local_triggers_every_days,
} from "#paraglide/messages/community_bots_local_triggers_every_days"
import {
  community_bots_local_triggers_every_hour,
} from "#paraglide/messages/community_bots_local_triggers_every_hour"
import {
  community_bots_local_triggers_every_hours,
} from "#paraglide/messages/community_bots_local_triggers_every_hours"
import {
  community_bots_local_triggers_every_min,
} from "#paraglide/messages/community_bots_local_triggers_every_min"
import {
  community_bots_local_triggers_every_minute,
} from "#paraglide/messages/community_bots_local_triggers_every_minute"
import {
  community_bots_local_triggers_every_sec,
} from "#paraglide/messages/community_bots_local_triggers_every_sec"
import {
  community_bots_local_triggers_last_woke,
} from "#paraglide/messages/community_bots_local_triggers_last_woke"
import {
  community_bots_local_triggers_next_days,
} from "#paraglide/messages/community_bots_local_triggers_next_days"
import {
  community_bots_local_triggers_next_hours,
} from "#paraglide/messages/community_bots_local_triggers_next_hours"
import {
  community_bots_local_triggers_next_mins,
} from "#paraglide/messages/community_bots_local_triggers_next_mins"
import {
  community_bots_local_triggers_next_soon,
} from "#paraglide/messages/community_bots_local_triggers_next_soon"
import {
  community_bots_local_triggers_not_checked,
} from "#paraglide/messages/community_bots_local_triggers_not_checked"
import {
  community_bots_local_triggers_preset_db_desc,
} from "#paraglide/messages/community_bots_local_triggers_preset_db_desc"
import {
  community_bots_local_triggers_preset_db_prompt,
} from "#paraglide/messages/community_bots_local_triggers_preset_db_prompt"
import {
  community_bots_local_triggers_preset_db_title,
} from "#paraglide/messages/community_bots_local_triggers_preset_db_title"
import {
  community_bots_local_triggers_preset_file_desc,
} from "#paraglide/messages/community_bots_local_triggers_preset_file_desc"
import {
  community_bots_local_triggers_preset_file_prompt,
} from "#paraglide/messages/community_bots_local_triggers_preset_file_prompt"
import {
  community_bots_local_triggers_preset_file_title,
} from "#paraglide/messages/community_bots_local_triggers_preset_file_title"
import {
  community_bots_local_triggers_preset_folder_desc,
} from "#paraglide/messages/community_bots_local_triggers_preset_folder_desc"
import {
  community_bots_local_triggers_preset_folder_prompt,
} from "#paraglide/messages/community_bots_local_triggers_preset_folder_prompt"
import {
  community_bots_local_triggers_preset_folder_title,
} from "#paraglide/messages/community_bots_local_triggers_preset_folder_title"
import {
  community_bots_local_triggers_preset_tool_desc,
} from "#paraglide/messages/community_bots_local_triggers_preset_tool_desc"
import {
  community_bots_local_triggers_preset_tool_prompt,
} from "#paraglide/messages/community_bots_local_triggers_preset_tool_prompt"
import {
  community_bots_local_triggers_preset_tool_title,
} from "#paraglide/messages/community_bots_local_triggers_preset_tool_title"
import {
  community_bots_local_triggers_status_checking,
} from "#paraglide/messages/community_bots_local_triggers_status_checking"
import {
  community_bots_local_triggers_status_paused,
} from "#paraglide/messages/community_bots_local_triggers_status_paused"
import {
  community_bots_local_triggers_status_paused_errors,
} from "#paraglide/messages/community_bots_local_triggers_status_paused_errors"
import { community_bots_tasks_running } from "#paraglide/messages/community_bots_tasks_running"
import { Database, FileText, Folder, Globe } from "@/components/icons/lucide"
import { formatRelativeTime } from "@/lib/community/format-time"
import type { PrivacyStarterPreset } from "./bot-pii-starter-presets"

export function buildLocalTriggerStarterPresets(): readonly PrivacyStarterPreset[] {
  return [
    {
      id: "watch-folder",
      title: community_bots_local_triggers_preset_folder_title(),
      description: community_bots_local_triggers_preset_folder_desc(),
      icon: Folder,
      prompt: community_bots_local_triggers_preset_folder_prompt(),
    },
    {
      id: "check-file-log",
      title: community_bots_local_triggers_preset_file_title(),
      description: community_bots_local_triggers_preset_file_desc(),
      icon: FileText,
      prompt: community_bots_local_triggers_preset_file_prompt(),
    },
    {
      id: "monitor-database",
      title: community_bots_local_triggers_preset_db_title(),
      description: community_bots_local_triggers_preset_db_desc(),
      icon: Database,
      prompt: community_bots_local_triggers_preset_db_prompt(),
    },
    {
      id: "poll-custom-api",
      title: community_bots_local_triggers_preset_tool_title(),
      description: community_bots_local_triggers_preset_tool_desc(),
      icon: Globe,
      prompt: community_bots_local_triggers_preset_tool_prompt(),
    },
  ]
}

export function formatLocalTriggerInterval(intervalSec: number): string {
  if (intervalSec < 60) return community_bots_local_triggers_every_sec({ count: String(intervalSec) })
  if (intervalSec === 60) return community_bots_local_triggers_every_minute()
  if (intervalSec < 3600) {
    return community_bots_local_triggers_every_min({ count: String(Math.round(intervalSec / 60)) })
  }
  if (intervalSec === 3600) return community_bots_local_triggers_every_hour()
  if (intervalSec < 86_400) {
    return community_bots_local_triggers_every_hours({ count: String(Math.round(intervalSec / 3600)) })
  }
  if (intervalSec === 86_400) return community_bots_local_triggers_every_day()
  return community_bots_local_triggers_every_days({ count: String(Math.round(intervalSec / 86_400)) })
}

export function formatNextRunLabel(nextRunAt: string | null, nowMs: number): string | null {
  if (!nextRunAt) return null
  const ms = Date.parse(nextRunAt)
  if (!Number.isFinite(ms)) return null
  const diffMs = ms - nowMs
  if (diffMs <= 0) return community_bots_local_triggers_due_now()
  const mins = Math.ceil(diffMs / 60_000)
  if (mins <= 1) return community_bots_local_triggers_next_soon()
  if (mins < 60) return community_bots_local_triggers_next_mins({ count: String(mins) })
  const hours = Math.round(mins / 60)
  if (hours < 24) return community_bots_local_triggers_next_hours({ count: String(hours) })
  return community_bots_local_triggers_next_days({ count: String(Math.round(hours / 24)) })
}

export function resolveTriggerStatus(
  trigger: LocalTriggerSummary,
  options?: { botInactive?: boolean },
) {
  const botInactive = options?.botInactive === true
  if (!botInactive && trigger.inFlight) {
    return {
      label: community_bots_local_triggers_status_checking(),
      dotClass: "bg-primary",
      textClass: "text-primary",
      pulsing: true,
    }
  }
  if (trigger.lastStatus === "paused_failures" && (botInactive || !trigger.running)) {
    return {
      label: community_bots_local_triggers_status_paused_errors(),
      dotClass: "bg-warning",
      textClass: "text-warning",
    }
  }
  if (!botInactive && (trigger.running || trigger.enabled)) {
    return {
      label: community_bots_tasks_running(),
      dotClass: "bg-approval-pass",
      textClass: "text-muted-foreground",
    }
  }
  return {
    label: community_bots_local_triggers_status_paused(),
    dotClass: "bg-muted-foreground/50",
    textClass: "text-muted-foreground",
  }
}

export function formatLastActivity(trigger: LocalTriggerSummary, nowMs: number): string {
  if (trigger.lastFiredAt) {
    return community_bots_local_triggers_last_woke({
      time: formatRelativeTime(trigger.lastFiredAt, nowMs),
    })
  }
  if (trigger.lastRunAt) {
    return community_bots_local_triggers_checked_ago({
      time: formatRelativeTime(trigger.lastRunAt, nowMs),
    })
  }
  return community_bots_local_triggers_not_checked()
}
