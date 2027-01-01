"use client"

import * as m from "#paraglide/messages"
import { common_label_name } from "#paraglide/messages/common_label_name"
import {
  community_bots_webhook_security_key_label,
} from "#paraglide/messages/community_bots_webhook_security_key_label"
import { community_settings_profile_status_label } from "#paraglide/messages/community_settings_profile_status_label"
import { community_settings_trust_tab_access } from "#paraglide/messages/community_settings_trust_tab_access"
import { community_social_bot_trigger_emails_read } from "#paraglide/messages/community_social_bot_trigger_emails_read"
import { community_social_bot_trigger_folder } from "#paraglide/messages/community_social_bot_trigger_folder"
import { community_social_bot_trigger_groups } from "#paraglide/messages/community_social_bot_trigger_groups"
import {
  community_social_bot_trigger_hide_details,
} from "#paraglide/messages/community_social_bot_trigger_hide_details"
import {
  community_social_bot_trigger_login_details,
} from "#paraglide/messages/community_social_bot_trigger_login_details"
import { community_social_bot_trigger_pairing } from "#paraglide/messages/community_social_bot_trigger_pairing"
import { community_social_bot_trigger_region } from "#paraglide/messages/community_social_bot_trigger_region"
import {
  community_social_bot_trigger_rotate_link_key,
} from "#paraglide/messages/community_social_bot_trigger_rotate_link_key"
import { community_social_bot_trigger_rules_many } from "#paraglide/messages/community_social_bot_trigger_rules_many"
import { community_social_bot_trigger_rules_one } from "#paraglide/messages/community_social_bot_trigger_rules_one"
import { community_social_bot_trigger_sending } from "#paraglide/messages/community_social_bot_trigger_sending"
import {
  community_social_bot_trigger_show_details,
} from "#paraglide/messages/community_social_bot_trigger_show_details"
import {
  community_social_bot_trigger_wechat_reconnect,
} from "#paraglide/messages/community_social_bot_trigger_wechat_reconnect"
import { community_social_bot_trigger_account } from "#paraglide/messages/community_social_bot_trigger_account"
import { community_social_bot_trigger_allowed_senders } from "#paraglide/messages/community_social_bot_trigger_allowed_senders"
import { community_social_bot_trigger_app_id } from "#paraglide/messages/community_social_bot_trigger_app_id"
import {
  community_social_bot_trigger_clear_approved_list,
} from "#paraglide/messages/community_social_bot_trigger_clear_approved_list"
import {
  community_social_bot_trigger_clear_instruction,
} from "#paraglide/messages/community_social_bot_trigger_clear_instruction"
import { community_social_bot_trigger_delete_prefix } from "#paraglide/messages/community_social_bot_trigger_delete_prefix"
import { community_social_bot_trigger_delete_suffix } from "#paraglide/messages/community_social_bot_trigger_delete_suffix"
import { community_social_bot_trigger_instruction } from "#paraglide/messages/community_social_bot_trigger_instruction"
import { community_social_bot_trigger_proposed_changes } from "#paraglide/messages/community_social_bot_trigger_proposed_changes"
import { useState } from "react"
import {
  BOT_WEBHOOK_PROVIDER_META,
  formatCoalesceSummary,
  formatPayloadFilterRule,
  isFeishuFamilyProvider,
  type BotTriggerRequestPayload,
  type BotWebhookProvider,
} from "@alook/shared"
import { formatApprovalSafeText } from "@alook/shared/approval-safe-text"
import { Badge } from "@/components/ui/badge"
import {
  formatEmailFolderLabel,
  formatEmailOutboundPolicyLabel,
  formatEmailReadScopeLabel,
} from "@/components/community/bots/bot-email-trigger-fields"
import { DisclosureToggle, TriggerProposalFilterDetails } from "@/components/community/bots/bot-trigger-shared"
import { getWebhookProviderLabel } from "@/lib/community/bots/webhook-provider-copy"
import { cn } from "@/lib/utils"
import { createApprovalTextFormatter } from "./approval-hidden-chars-notice"

export function actionEyebrow(request: BotTriggerRequestPayload, provider: string): string {
  const pending = request.status === "pending"
  const isDirect = request.category === "email" || request.category === "im"
  const p = { provider }
  switch (request.action) {
    case "create":
      if (request.category === "email") {
        return pending
          ? m.community_social_bot_trigger_eyebrow_new_email(p)
          : m.community_social_bot_trigger_eyebrow_email(p)
      }
      if (request.category === "im") {
        return pending
          ? m.community_social_bot_trigger_eyebrow_new_im(p)
          : m.community_social_bot_trigger_eyebrow_im(p)
      }
      return pending
        ? m.community_social_bot_trigger_eyebrow_new_app(p)
        : m.community_social_bot_trigger_eyebrow_app(p)
    case "update":
      if (pending) {
        return isDirect
          ? m.community_social_bot_trigger_eyebrow_update_conn(p)
          : m.community_social_bot_trigger_eyebrow_update_app(p)
      }
      return isDirect
        ? m.community_social_bot_trigger_eyebrow_conn_update(p)
        : m.community_social_bot_trigger_eyebrow_app_update(p)
    case "allow_sender":
      return pending
        ? m.community_social_bot_trigger_eyebrow_allow_sender(p)
        : m.community_social_bot_trigger_eyebrow_sender_access(p)
    case "delete":
      if (pending) {
        return isDirect
          ? m.community_social_bot_trigger_eyebrow_delete_conn(p)
          : m.community_social_bot_trigger_eyebrow_delete_app(p)
      }
      return isDirect
        ? m.community_social_bot_trigger_eyebrow_conn_removal(p)
        : m.community_social_bot_trigger_eyebrow_app_removal(p)
  }
}

export function approveButtonLabel(
  request: Pick<BotTriggerRequestPayload, "action" | "category" | "provider" | "update">,
  pending: boolean,
): string {
  if (
    request.category === "email" &&
    (request.action === "create" ||
      (request.action === "update" && Boolean(request.update?.updateCredentials)))
  ) {
    return pending
      ? m.community_machines_state_connecting()
      : m.community_social_bot_trigger_approve_connect()
  }
  if (request.action === "update") {
    const meta = BOT_WEBHOOK_PROVIDER_META[request.provider]
    if (request.provider === "wechat" && Boolean(request.update?.updateCredentials)) {
      return pending
        ? m.community_machines_state_connecting()
        : m.community_social_bot_trigger_approve_reconnect()
    }
    if (
      Boolean(request.update?.rotateCredentials) ||
      (Boolean(request.update?.updateCredentials) && meta.secretMode === "generated")
    ) {
      return pending
        ? m.community_social_bot_trigger_rotating()
        : m.community_social_bot_trigger_approve_rotate()
    }
  }
  switch (request.action) {
    case "create":
      return pending
        ? m.community_channels_dm_mention_creating()
        : m.community_social_bot_trigger_approve_create()
    case "update":
      return pending ? m.errors_updating() : m.community_social_bot_trigger_approve_changes()
    case "allow_sender":
      return pending
        ? m.community_bots_trigger_allowing()
        : m.community_social_bot_trigger_allow_sender()
    case "delete":
      return pending
        ? m.community_members_removing()
        : m.community_social_bot_trigger_remove_connection()
  }
}

export function hasOtherUpdateFields(
  update: NonNullable<BotTriggerRequestPayload["update"]>,
): boolean {
  return (
    update.name !== undefined ||
    update.enabled !== undefined ||
    update.eventFilter !== undefined ||
    update.payloadFilter !== undefined ||
    update.coalesce !== undefined ||
    update.instruction !== undefined ||
    update.requireSecret !== undefined ||
    update.rotateCredentials === true ||
    update.feishuRegion !== undefined ||
    update.feishuAppId !== undefined ||
    update.accessPolicy !== undefined ||
    update.allowedSenders !== undefined ||
    update.requireMentionInGroups !== undefined ||
    update.regeneratePairingCode === true ||
    update.accountEmail !== undefined ||
    update.folderOrLabel !== undefined ||
    update.outboundPolicy !== undefined ||
    update.readScope !== undefined
  )
}

export function providerAcceptsOwnerSecretsOnCard(
  action: BotTriggerRequestPayload["action"],
  provider: BotWebhookProvider,
  updateCredentials: boolean,
): boolean {
  const meta = BOT_WEBHOOK_PROVIDER_META[provider]
  if (meta.category === "email") {
    return action === "create" || (action === "update" && updateCredentials)
  }
  if (action === "create") {
    if (provider === "telegram" || isFeishuFamilyProvider(provider) || provider === "slack") {
      return true
    }
    if (meta.category === "webhook" && meta.secretMode === "external") return true
    return false
  }
  if (action === "update" && updateCredentials) {
    return provider !== "wechat" && meta.secretMode !== "generated"
  }
  return false
}

function formatSafeEmailFolderLabel(raw: string | null | undefined): string {
  if (raw) {
    const safe = formatApprovalSafeText(raw)
    if (safe.hasHiddenChars) return safe.text
  }
  return formatEmailFolderLabel(raw)
}

export function hasBotTriggerProposalHiddenChars(request: BotTriggerRequestPayload): boolean {
  const safe = createApprovalTextFormatter()
  safe.inspect(request.targetName)
  safe.inspect(request.reason)
  safe.inspect(request.result?.name)
  safe.inspect(request.result?.accountEmail)
  safe.inspect(request.result?.machineName)
  safe.inspect(request.result?.botUsername)

  const spec = request.action === "create" ? request.create : request.update
  if (spec) {
    if ("name" in spec) safe.inspect(spec.name)
    safe.inspect(spec.feishuAppId)
    safe.inspect(spec.accountEmail)
    safe.inspect(spec.folderOrLabel)
    safe.inspect(spec.instruction)
    for (const sender of spec.allowedSenders ?? []) safe.inspect(sender)
    for (const ev of spec.eventFilter ?? []) safe.inspect(ev)
    for (const rule of spec.payloadFilter?.rules ?? []) {
      safe.inspect(formatPayloadFilterRule(rule))
    }
    if (spec.coalesce) safe.inspect(formatCoalesceSummary(spec.coalesce))
  }

  if (request.allowSender) {
    safe.inspect(request.allowSender.senderId)
    safe.inspect(request.allowSender.senderLabel)
    safe.inspect(request.allowSender.chatLabel)
  }

  return safe.hasHiddenChars
}

function resolvedDetailsToggleLabel(open: boolean, ruleCount: number): string {
  if (open) return community_social_bot_trigger_hide_details()
  if (ruleCount > 0) {
    const rulesText =
      ruleCount === 1
        ? community_social_bot_trigger_rules_one({ count: "1" })
        : community_social_bot_trigger_rules_many({ count: String(ruleCount) })
    return `${rulesText} · ${community_social_bot_trigger_show_details()}`
  }
  return community_social_bot_trigger_show_details()
}

function AllowedSendersList({ senders, emptyLabel }: { senders: readonly string[]; emptyLabel?: string }) {
  return (
    <div className="space-y-1">
      <p className="text-muted-foreground">
        {community_social_bot_trigger_allowed_senders({ count: String(senders.length) })}
      </p>
      {senders.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {senders.map((sender, idx) => {
            const safeSender = formatApprovalSafeText(sender).text
            return (
              <Badge
                key={`${idx}:${safeSender}`}
                variant="outline"
                className="max-w-full truncate font-mono font-normal"
              >
                {safeSender}
              </Badge>
            )
          })}
        </div>
      ) : emptyLabel ? (
        <p className="text-foreground">{emptyLabel}</p>
      ) : null}
    </div>
  )
}

function InstructionBlock({ text, emptyLabel }: { text: string; emptyLabel?: string }) {
  const safeText = text ? formatApprovalSafeText(text).text : ""
  return (
    <div className="space-y-0.5 rounded-lg bg-muted/40 p-2">
      <p className="font-medium text-foreground">{community_social_bot_trigger_instruction()}</p>
      <p className="wrap-anywhere whitespace-pre-wrap leading-5 text-muted-foreground">
        {safeText || emptyLabel}
      </p>
    </div>
  )
}

function KeyValueRow({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className={cn("min-w-0 truncate text-right text-foreground", mono && "font-mono")}>{value}</dd>
    </div>
  )
}

export function BotTriggerProposalDetails({
  request,
  showFeishuAppIdRow,
  showEmailAccountRow = false,
  showSecretInputs = false,
}: {
  request: BotTriggerRequestPayload
  showFeishuAppIdRow: boolean
  showEmailAccountRow?: boolean
  showSecretInputs?: boolean
}) {
  const [expandedRequestId, setExpandedRequestId] = useState<string | null>(null)
  const meta = BOT_WEBHOOK_PROVIDER_META[request.provider]
  const resolved = request.status !== "pending"
  const resolvedExpanded = expandedRequestId === request.requestId
  const toggleResolvedExpanded = () =>
    setExpandedRequestId((current) => (current === request.requestId ? null : request.requestId))

  if (request.action === "create" && request.create) {
    const spec = request.create
    const badges = [
      spec.feishuRegion && getWebhookProviderLabel(spec.feishuRegion === "global" ? "lark" : "feishu"),
      spec.accessPolicy &&
        (spec.accessPolicy === "anyone"
          ? m.community_social_bot_trigger_badge_anyone()
          : m.community_social_bot_trigger_badge_approved_only()),
      meta.category === "im" &&
        meta.supportsGroups &&
        spec.requireMentionInGroups !== undefined &&
        (spec.requireMentionInGroups
          ? m.community_social_bot_trigger_badge_groups_mention()
          : m.community_social_bot_trigger_badge_groups_all()),
      spec.requireSecret === true && m.community_social_bot_trigger_badge_key_enabled(),
      request.provider === "wechat" && m.community_social_bot_trigger_badge_wechat_qr(),
      ...(meta.category === "email"
        ? [
            formatEmailOutboundPolicyLabel(spec.outboundPolicy),
            m.community_social_bot_trigger_badge_folder({
              folder: formatSafeEmailFolderLabel(spec.folderOrLabel),
            }),
            m.community_social_bot_trigger_badge_read_scope({
              scope: formatEmailReadScopeLabel(spec.readScope),
            }),
          ]
        : []),
    ].filter((item): item is string => Boolean(item))

    const ruleCount =
      (spec.eventFilter?.length ?? 0) +
      (spec.payloadFilter?.rules.length ?? 0) +
      (spec.coalesce ? 1 : 0)
    const hasCollapsible =
      badges.length > 0 ||
      Boolean(spec.allowedSenders?.length) ||
      ruleCount > 0 ||
      Boolean(spec.instruction)
    const hasDirectRows =
      (showFeishuAppIdRow && Boolean(spec.feishuAppId)) ||
      (showEmailAccountRow && Boolean(spec.accountEmail))
    if (!hasCollapsible && !hasDirectRows) return null

    const showCollapsibleBody = !resolved || resolvedExpanded

    return (
      <div className="space-y-1.5 text-xs">
        {showFeishuAppIdRow && spec.feishuAppId ? (
          <dl>
            <KeyValueRow
              label={community_social_bot_trigger_app_id()}
              value={formatApprovalSafeText(spec.feishuAppId).text}
              mono
            />
          </dl>
        ) : null}

        {showEmailAccountRow && spec.accountEmail ? (
          <dl>
            <KeyValueRow
              label={community_social_bot_trigger_account()}
              value={formatApprovalSafeText(spec.accountEmail).text}
              mono
            />
          </dl>
        ) : null}

        {resolved && hasCollapsible ? (
          <DisclosureToggle
            open={resolvedExpanded}
            onToggle={toggleResolvedExpanded}
            label={resolvedDetailsToggleLabel(resolvedExpanded, ruleCount)}
            compact
          />
        ) : null}

        {showCollapsibleBody && hasCollapsible ? (
          <div className="space-y-1.5">
            {badges.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {badges.map((item) => (
                  <Badge key={item} variant="secondary" className="font-normal">
                    {item}
                  </Badge>
                ))}
              </div>
            ) : null}

            {spec.allowedSenders && spec.allowedSenders.length > 0 ? (
              <AllowedSendersList senders={spec.allowedSenders} />
            ) : null}

            <TriggerProposalFilterDetails
              mode="create"
              eventFilter={spec.eventFilter}
              payloadFilter={spec.payloadFilter}
              coalesce={spec.coalesce}
            />

            {spec.instruction ? <InstructionBlock text={spec.instruction} /> : null}
          </div>
        ) : null}
      </div>
    )
  }

  if (request.action === "update" && request.update) {
    const u = request.update
    type ProposalRow = { key: string; label: string; value: string; mono?: boolean }
    const candidateRows: Array<ProposalRow | false | undefined> = [
      u.name !== undefined && {
        key: "name",
        label: common_label_name(),
        value: formatApprovalSafeText(u.name).text,
      },
      u.enabled !== undefined && {
        key: "enabled",
        label: community_settings_profile_status_label(),
        value: u.enabled
          ? m.community_social_bot_trigger_turn_on()
          : m.home_faq_replay_pause(),
      },
      u.feishuRegion !== undefined && {
        key: "feishuRegion",
        label: community_social_bot_trigger_region(),
        value: getWebhookProviderLabel(u.feishuRegion === "global" ? "lark" : "feishu"),
      },
      u.feishuAppId !== undefined && {
        key: "feishuAppId",
        label: community_social_bot_trigger_app_id(),
        value: formatApprovalSafeText(u.feishuAppId).text,
        mono: true,
      },
      u.accessPolicy !== undefined && {
        key: "accessPolicy",
        label: community_settings_trust_tab_access(),
        value: u.accessPolicy === "anyone"
          ? m.community_bots_webhook_anyone()
          : m.community_social_bot_trigger_badge_approved_only(),
      },
      u.requireMentionInGroups !== undefined && {
        key: "requireMentionInGroups",
        label: community_social_bot_trigger_groups(),
        value: u.requireMentionInGroups
          ? m.community_social_bot_trigger_mention_only()
          : m.community_settings_trust_notif_all(),
      },
      u.requireSecret !== undefined && {
        key: "requireSecret",
        label: community_bots_webhook_security_key_label(),
        value: u.requireSecret
          ? m.community_social_bot_trigger_enable()
          : m.community_social_bot_trigger_disable(),
      },
      u.rotateCredentials && {
        key: "rotate",
        label: community_social_bot_trigger_login_details(),
        value: community_social_bot_trigger_rotate_link_key(),
      },
      u.updateCredentials && {
        key: "updateCreds",
        label: community_social_bot_trigger_login_details(),
        value: meta.category === "email"
          ? m.community_social_bot_trigger_update_gmail_password()
          : request.provider === "wechat"
            ? community_social_bot_trigger_wechat_reconnect()
            : meta.secretMode === "generated"
              ? community_social_bot_trigger_rotate_link_key()
              : showSecretInputs
                ? m.community_social_bot_trigger_update_key_below()
                : m.community_social_bot_trigger_update_key(),
      },
      u.accountEmail !== undefined && {
        key: "accountEmail",
        label: community_social_bot_trigger_account(),
        value: formatApprovalSafeText(u.accountEmail).text,
        mono: true,
      },
      u.outboundPolicy !== undefined && {
        key: "outboundPolicy",
        label: community_social_bot_trigger_sending(),
        value: formatEmailOutboundPolicyLabel(u.outboundPolicy),
      },
      u.folderOrLabel !== undefined && {
        key: "folderOrLabel",
        label: community_social_bot_trigger_folder(),
        value: formatSafeEmailFolderLabel(u.folderOrLabel),
      },
      u.readScope !== undefined && {
        key: "readScope",
        label: community_social_bot_trigger_emails_read(),
        value: formatEmailReadScopeLabel(u.readScope),
      },
      u.regeneratePairingCode && {
        key: "pairing",
        label: community_social_bot_trigger_pairing(),
        value: m.community_social_bot_trigger_generate_code(),
      },
    ]
    const rows = candidateRows.filter((row): row is ProposalRow => Boolean(row))
    const ruleCount =
      (u.eventFilter?.length ?? 0) +
      (u.payloadFilter?.rules.length ?? 0) +
      (u.coalesce ? 1 : 0)
    const hasCollapsible =
      u.eventFilter !== undefined ||
      u.payloadFilter !== undefined ||
      u.coalesce !== undefined ||
      u.allowedSenders !== undefined ||
      u.instruction !== undefined
    const showCollapsibleBody = !resolved || resolvedExpanded

    return (
      <div className="space-y-1.5 text-xs">
        <p className="font-medium text-foreground">{community_social_bot_trigger_proposed_changes()}</p>
        {rows.length > 0 ? (
          <dl className="space-y-1">
            {rows.map((row) => (
              <KeyValueRow key={row.key} label={row.label} value={row.value} mono={row.mono} />
            ))}
          </dl>
        ) : null}

        {resolved && hasCollapsible ? (
          <DisclosureToggle
            open={resolvedExpanded}
            onToggle={toggleResolvedExpanded}
            label={resolvedDetailsToggleLabel(resolvedExpanded, ruleCount)}
            compact
          />
        ) : null}

        {showCollapsibleBody && hasCollapsible ? (
          <div className="space-y-1.5">
            <TriggerProposalFilterDetails
              mode="update"
              eventFilter={u.eventFilter}
              payloadFilter={u.payloadFilter}
              coalesce={u.coalesce}
            />

            {u.allowedSenders !== undefined ? (
              <AllowedSendersList
                senders={u.allowedSenders}
                emptyLabel={community_social_bot_trigger_clear_approved_list()}
              />
            ) : null}

            {u.instruction !== undefined ? (
              <InstructionBlock
                text={u.instruction}
                emptyLabel={community_social_bot_trigger_clear_instruction()}
              />
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  if (request.action === "allow_sender" && request.allowSender) {
    const { senderId, senderLabel, chatLabel } = request.allowSender
    const items: Array<[string, string, boolean]> = [
      [
        request.category === "email"
          ? m.legal_privacy_personal_item_email()
          : m.community_social_bot_trigger_sender_id(),
        formatApprovalSafeText(senderId).text,
        true,
      ],
      ...(senderLabel
        ? [
            [
              m.community_social_bot_trigger_sender_label(),
              formatApprovalSafeText(senderLabel).text,
              false,
            ] as [string, string, boolean],
          ]
        : []),
      ...(chatLabel
        ? [[m.home_demo_chat(), formatApprovalSafeText(chatLabel).text, false] as [string, string, boolean]]
        : []),
    ]
    return (
      <dl className="space-y-1.5 pt-1 text-xs">
        {items.map(([label, value, mono]) => <KeyValueRow key={label} label={label} value={value} mono={mono} />)}
      </dl>
    )
  }

  if (request.action === "delete" && request.status === "pending") {
    return (
      <div className="rounded-lg border border-destructive/25 bg-destructive/5 p-2.5 text-xs leading-5 text-destructive">
        {community_social_bot_trigger_delete_prefix()}{" "}
        <span className="font-medium">{formatApprovalSafeText(request.targetName).text}</span>
        {community_social_bot_trigger_delete_suffix({
          provider: getWebhookProviderLabel(request.provider),
        })}
      </div>
    )
  }

  return null
}
