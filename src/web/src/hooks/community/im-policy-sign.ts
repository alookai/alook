import {
  DEFAULT_EMAIL_FOLDER_OR_LABEL,
  DEFAULT_EMAIL_OUTBOUND_POLICY,
  DEFAULT_EMAIL_READ_SCOPE,
  DEFAULT_EMAIL_REPLY_MODE,
  mapReplyModeToOutboundPolicy,
  normalizeStrictEmailAddress,
  type EmailReplyMode,
} from "@alook/shared/email-trigger-contract"
import type { OwnerSignSpec } from "@/lib/owner-auth/egress-stub"

const asStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined)

export function asImProvider(provider: string | undefined): "wechat" | "gmail" | null {
  return provider === "wechat" || provider === "gmail" ? provider : null
}

export function buildImQrSignSpec(
  botId: string,
  triggerId: string,
  machineId: string | undefined,
): OwnerSignSpec | null {
  if (!machineId) return null
  return {
    kind: "control",
    scope: "im:qr_start",
    machineId,
    payload: { type: "im:qr_start", botId, triggerId, provider: "wechat" },
  }
}

export function buildEmailConnectSignSpec(
  botId: string,
  triggerId: string,
  machineId: string | undefined,
  accountEmail: string,
): OwnerSignSpec | null {
  if (!machineId) return null
  return {
    kind: "control",
    scope: "email:connect",
    machineId,
    payload: {
      type: "email:connect",
      botId,
      triggerId,
      provider: "gmail",
      accountEmail: accountEmail.trim().toLowerCase(),
    },
  }
}

const IM_MERGE_KEYS = [
  "name", "enabled", "accessPolicy", "allowedSenders", "instruction",
  "accountEmail", "folderOrLabel", "outboundPolicy", "replyMode", "readScope",
] as const

export function isToggleOnlyImPatch(patch: Record<string, unknown> | undefined): boolean {
  if (!patch) return false
  const keys = Object.keys(patch).filter((k) => patch[k] !== undefined)
  return keys.length === 1 && keys[0] === "enabled" && typeof patch.enabled === "boolean"
}

export function buildImPolicyUpdateSpec(input: {
  botId: string
  triggerId?: string
  machineId?: string
  provider: "wechat" | "gmail"
  existing?: Partial<Record<string, unknown>>
  patch: Record<string, unknown>
}): OwnerSignSpec | null {
  if (isToggleOnlyImPatch(input.patch)) {
    return buildImPolicyControlSpec({
      botId: input.botId,
      triggerId: input.triggerId,
      machineId: input.machineId,
      provider: input.provider,
      action: "set_enabled",
      enabled: input.patch.enabled as boolean,
    })
  }
  const fields: Record<string, unknown> = {}
  for (const key of IM_MERGE_KEYS) {
    if (input.patch[key] !== undefined) fields[key] = input.patch[key]
    else if (input.existing?.[key] !== undefined) fields[key] = input.existing[key]
  }
  return buildImPolicyControlSpec({
    botId: input.botId,
    triggerId: input.triggerId,
    machineId: input.machineId,
    provider: input.provider,
    action: "upsert",
    fields,
  })
}

export function buildImPolicyControlSpec(input: {
  botId: string
  triggerId?: string
  machineId?: string
  provider: "wechat" | "gmail"
  action: "upsert" | "delete" | "allow_sender" | "set_enabled"
  senderId?: string
  enabled?: boolean
  fields?: Record<string, unknown>
}): OwnerSignSpec | null {
  if (!input.machineId) return null
  const base = {
    type: "im:config_sync",
    botId: input.botId,
    ...(input.triggerId ? { triggerId: input.triggerId } : {}),
    provider: input.provider,
  }
  if (input.action === "delete" || input.action === "set_enabled" || input.action === "allow_sender") {
    const senderId = input.action === "allow_sender"
      ? (input.provider === "gmail" ? normalizeStrictEmailAddress(input.senderId ?? "") : input.senderId?.trim())
      : undefined
    if (input.action === "allow_sender" && !senderId) return null
    return {
      kind: "control",
      scope: "im:policy",
      machineId: input.machineId,
      payload: {
        ...base,
        action: input.action,
        ...(senderId ? { senderId } : {}),
        ...(input.action === "set_enabled" ? { enabled: input.enabled === true } : {}),
      },
    }
  }
  const f = input.fields ?? {}
  const rawSenders = Array.isArray(f.allowedSenders) ? f.allowedSenders : []
  const allowedSenders: string[] = []
  for (const s of rawSenders) {
    if (typeof s !== "string") return null
    const v = input.provider === "gmail" ? normalizeStrictEmailAddress(s) : s.trim()
    if (!v) return null
    if (!allowedSenders.includes(v)) allowedSenders.push(v)
  }
  const readScope = f.readScope === "folder" || f.readScope === "allowed_senders"
    ? f.readScope : DEFAULT_EMAIL_READ_SCOPE
  const replyMode: EmailReplyMode =
    f.replyMode === "ask_first" || f.replyMode === "draft_only" || f.replyMode === "read_only"
      ? f.replyMode
      : DEFAULT_EMAIL_REPLY_MODE
  const rawOutbound = f.outboundPolicy === "auto_send" || f.outboundPolicy === "approval_required"
    ? f.outboundPolicy : DEFAULT_EMAIL_OUTBOUND_POLICY
  const outboundPolicy = mapReplyModeToOutboundPolicy(replyMode, rawOutbound)
  const accountEmail = f.accountEmail === null
    ? null
    : typeof f.accountEmail === "string" ? normalizeStrictEmailAddress(f.accountEmail) : null
  if (input.provider === "gmail" && typeof f.accountEmail === "string" && !accountEmail) return null
  const accessPolicy = input.provider === "gmail"
    ? (readScope === "folder" ? "anyone" : "allowlist")
    : (f.accessPolicy === "anyone" || f.accessPolicy === "allowlist" ? f.accessPolicy : "anyone")
  return {
    kind: "control",
    scope: "im:policy",
    machineId: input.machineId,
    payload: {
      ...base,
      action: "upsert",
      ...(asStr(f.name)?.trim() ? { name: asStr(f.name)!.trim() } : {}),
      enabled: typeof f.enabled === "boolean" ? f.enabled : true,
      accessPolicy,
      allowedSenders,
      instruction: asStr(f.instruction)?.trim() ?? "",
      ...(input.provider === "gmail" ? {
        accountEmail,
        outboundPolicy,
        ...(replyMode !== DEFAULT_EMAIL_REPLY_MODE ? { replyMode } : {}),
        readScope,
        folderOrLabel: asStr(f.folderOrLabel) ?? DEFAULT_EMAIL_FOLDER_OR_LABEL,
      } : {}),
    },
  }
}
