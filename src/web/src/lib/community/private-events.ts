import type { AuditEvent } from "@/lib/community/models/audit"

export type PrivateEventKind = "schedule" | "webhook" | "im" | "system"

export type PrivateEventItem = {
  id: string
  eventKind: PrivateEventKind
  source: string
  summary: string
  provider?: string
  createdAt: string
}

const PROVIDER_LABELS: Record<string, string> = {
  github: "GitHub",
  sentry: "Sentry",
  linear: "Linear",
  stripe: "Stripe",
  vercel: "Vercel",
  gitlab: "GitLab",
  slack: "Slack",
  telegram: "Telegram",
  feishu: "Feishu",
  wechat: "WeChat",
  openai: "OpenAI",
  resend: "Resend",
  clerk: "Clerk",
  polar: "Polar",
  supabase: "Supabase",
  cloudflare: "Cloudflare",
  posthog: "PostHog",
  discord: "Discord",
}

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return ""
  return value.replace(/\s+/g, " ").trim().slice(0, maxLen)
}

function formatProviderSource(provider: string | undefined, fallbackName: string | undefined, defaultLabel: string): string {
  const key = provider?.trim().toLowerCase()
  if (key && key !== "custom" && PROVIDER_LABELS[key]) {
    return PROVIDER_LABELS[key]
  }
  return cleanText(fallbackName, 48) || cleanText(provider, 48) || defaultLabel
}

export function privateEventFromAuditEvent(event: AuditEvent): PrivateEventItem | null {
  if (event.kind !== "wake_trigger" || !event.payload || typeof event.payload !== "object") {
    return null
  }
  const payload = event.payload as Record<string, unknown>
  const reason = payload.reason

  if (reason === "schedule") {
    const title = cleanText(payload.title, 180) || "Scheduled task"
    return {
      id: event.id,
      eventKind: "schedule",
      source: "Schedule",
      summary: title,
      createdAt: event.createdAt,
    }
  }

  if (reason === "webhook") {
    const provider = cleanText(payload.provider, 40) || undefined
    const source = formatProviderSource(provider, cleanText(payload.triggerName, 48), "Webhook")
    const summary = cleanText(payload.summary, 180) || cleanText(payload.eventType, 120) || "Webhook triggered"
    return {
      id: event.id,
      eventKind: "webhook",
      source,
      summary,
      ...(provider ? { provider } : {}),
      createdAt: event.createdAt,
    }
  }

  if (reason === "im") {
    const platform = cleanText(payload.platform, 40) || undefined
    const source = formatProviderSource(platform, cleanText(payload.triggerName, 48), "Messaging")
    const sender = cleanText(payload.senderLabel, 60)
    const body = cleanText(payload.summary, 160)
    const summary = sender && body
      ? `${sender}: ${body}`.slice(0, 180)
      : body || sender || cleanText(payload.triggerName, 120) || "Message received"
    return {
      id: event.id,
      eventKind: "im",
      source,
      summary,
      ...(platform ? { provider: platform } : {}),
      createdAt: event.createdAt,
    }
  }

  return null
}
