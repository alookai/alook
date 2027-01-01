"use client"

import * as m from "#paraglide/messages"
import { useState, type ReactNode } from "react"
import {
  BOT_WEBHOOK_PROVIDER_META,
  formatCoalesceSummary,
  formatPayloadFilterRule,
  hasAnyTriggerUpdateField,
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
  if (request.action === "create") {
    if (request.category === "email") {
      return (
        pending
          ? m.community_social_bot_trigger_eyebrow_new_email
          : m.community_social_bot_trigger_eyebrow_email
      )(p)
    }
    if (request.category === "im") {
      return (
        pending
          ? m.community_social_bot_trigger_eyebrow_new_im
          : m.community_social_bot_trigger_eyebrow_im
      )(p)
    }
    return (
      pending
        ? m.community_social_bot_trigger_eyebrow_new_app
        : m.community_social_bot_trigger_eyebrow_app
    )(p)
  }
  if (request.action === "allow_sender") {
    return (
      pending
        ? m.community_social_bot_trigger_eyebrow_allow_sender
        : m.community_social_bot_trigger_eyebrow_sender_access
    )(p)
  }
  if (request.action === "update") {
    const [directFn, appFn] = pending
      ? [
          m.community_social_bot_trigger_eyebrow_update_conn,
          m.community_social_bot_trigger_eyebrow_update_app,
        ]
      : [
          m.community_social_bot_trigger_eyebrow_conn_update,
          m.community_social_bot_trigger_eyebrow_app_update,
        ]
    return (isDirect ? directFn : appFn)(p)
  }
  const [directFn, appFn] = pending
    ? [
        m.community_social_bot_trigger_eyebrow_delete_conn,
        m.community_social_bot_trigger_eyebrow_delete_app,
      ]
    : [
        m.community_social_bot_trigger_eyebrow_conn_removal,
        m.community_social_bot_trigger_eyebrow_app_removal,
      ]
  return (isDirect ? directFn : appFn)(p)
}

export function approveButtonLabel(
  request: Pick<BotTriggerRequestPayload, "action" | "category" | "provider" | "update">,
  pending: boolean,
): string {
  if (
    request.category === "email" &&
    (request.action === "create" || (request.action === "update" && Boolean(request.update?.updateCredentials)))
  ) {
    return pending ? m.community_machines_state_connecting() : m.community_social_bot_trigger_approve_connect()
  }
  if (request.action === "update") {
    const meta = BOT_WEBHOOK_PROVIDER_META[request.provider]
    if (request.provider === "wechat" && Boolean(request.update?.updateCredentials)) {
      return pending ? m.community_machines_state_connecting() : m.community_social_bot_trigger_approve_reconnect()
    }
    if (
      Boolean(request.update?.rotateCredentials) ||
      (Boolean(request.update?.updateCredentials) && meta.secretMode === "generated")
    ) {
      return pending ? m.community_social_bot_trigger_rotating() : m.community_social_bot_trigger_approve_rotate()
    }
  }
  switch (request.action) {
    case "create":
      return pending ? m.community_channels_dm_mention_creating() : m.community_social_bot_trigger_approve_create()
    case "update":
      return pending ? m.errors_updating() : m.community_social_bot_trigger_approve_changes()
    case "allow_sender":
      return pending ? m.community_bots_trigger_allowing() : m.community_social_bot_trigger_allow_sender()
    case "delete":
      return pending ? m.community_members_removing() : m.community_social_bot_trigger_remove_connection()
  }
}

export function hasOtherUpdateFields(update: NonNullable<BotTriggerRequestPayload["update"]>): boolean {
  return hasAnyTriggerUpdateField(update, { includeUpdateCredentials: false })
}

export function providerAcceptsOwnerSecretsOnCard(
  action: BotTriggerRequestPayload["action"],
  provider: BotWebhookProvider,
  updateCredentials: boolean,
): boolean {
  const meta = BOT_WEBHOOK_PROVIDER_META[provider]
  if (meta.category === "email") return action === "create" || (action === "update" && updateCredentials)
  if (action === "create") {
    return (
      provider === "telegram" ||
      provider === "feishu" ||
      provider === "lark" ||
      provider === "slack" ||
      (meta.category === "webhook" && meta.secretMode === "external")
    )
  }
  return action === "update" && updateCredentials && provider !== "wechat" && meta.secretMode !== "generated"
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
    for (const rule of spec.payloadFilter?.rules ?? []) safe.inspect(formatPayloadFilterRule(rule))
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
  if (open) return m.community_social_bot_trigger_hide_details()
  if (ruleCount > 0) {
    const rulesText =
      ruleCount === 1
        ? m.community_social_bot_trigger_rules_one({ count: "1" })
        : m.community_social_bot_trigger_rules_many({ count: String(ruleCount) })
    return `${rulesText} · ${m.community_social_bot_trigger_show_details()}`
  }
  return m.community_social_bot_trigger_show_details()
}

function countFilterRules(spec: {
  eventFilter?: readonly string[] | null
  payloadFilter?: { rules: readonly unknown[] } | null
  coalesce?: unknown
}): number {
  return (spec.eventFilter?.length ?? 0) + (spec.payloadFilter?.rules.length ?? 0) + (spec.coalesce ? 1 : 0)
}

function CollapsibleDetails({
  resolved,
  open,
  onToggle,
  ruleCount,
  hasCollapsible,
  children,
}: {
  resolved: boolean
  open: boolean
  onToggle: () => void
  ruleCount: number
  hasCollapsible: boolean
  children: ReactNode
}) {
  if (!hasCollapsible) return null
  return (
    <>
      {resolved ? (
        <DisclosureToggle open={open} onToggle={onToggle} label={resolvedDetailsToggleLabel(open, ruleCount)} compact />
      ) : null}
      {!resolved || open ? <div className="space-y-1.5">{children}</div> : null}
    </>
  )
}

function AllowedSendersList({ senders, emptyLabel }: { senders: readonly string[]; emptyLabel?: string }) {
  return (
    <div className="space-y-1">
      <p className="text-muted-foreground">
        {m.community_social_bot_trigger_allowed_senders({ count: String(senders.length) })}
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
      <p className="font-medium text-foreground">{m.community_social_bot_trigger_instruction()}</p>
      <p className="wrap-anywhere whitespace-pre-wrap leading-5 text-muted-foreground">{safeText || emptyLabel}</p>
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

type ProposalRow = readonly [label: string, value: string, mono?: boolean]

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
            m.community_social_bot_trigger_badge_folder({ folder: formatSafeEmailFolderLabel(spec.folderOrLabel) }),
            m.community_social_bot_trigger_badge_read_scope({ scope: formatEmailReadScopeLabel(spec.readScope) }),
          ]
        : []),
    ].filter((item): item is string => Boolean(item))

    const ruleCount = countFilterRules(spec)
    const hasCollapsible =
      badges.length > 0 || Boolean(spec.allowedSenders?.length) || ruleCount > 0 || Boolean(spec.instruction)
    const hasDirectRows =
      (showFeishuAppIdRow && Boolean(spec.feishuAppId)) || (showEmailAccountRow && Boolean(spec.accountEmail))
    if (!hasCollapsible && !hasDirectRows) return null

    return (
      <div className="space-y-1.5 text-xs">
        {showFeishuAppIdRow && spec.feishuAppId ? (
          <dl>
            <KeyValueRow
              label={m.community_social_bot_trigger_app_id()}
              value={formatApprovalSafeText(spec.feishuAppId).text}
              mono
            />
          </dl>
        ) : null}

        {showEmailAccountRow && spec.accountEmail ? (
          <dl>
            <KeyValueRow
              label={m.community_social_bot_trigger_account()}
              value={formatApprovalSafeText(spec.accountEmail).text}
              mono
            />
          </dl>
        ) : null}

        <CollapsibleDetails
          resolved={resolved}
          open={resolvedExpanded}
          onToggle={toggleResolvedExpanded}
          ruleCount={ruleCount}
          hasCollapsible={hasCollapsible}
        >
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
        </CollapsibleDetails>
      </div>
    )
  }

  if (request.action === "update" && request.update) {
    const u = request.update
    const updateCredValue =
      meta.category === "email"
        ? m.community_social_bot_trigger_update_gmail_password()
        : request.provider === "wechat"
          ? m.community_social_bot_trigger_wechat_reconnect()
          : meta.secretMode === "generated"
            ? m.community_social_bot_trigger_rotate_link_key()
            : showSecretInputs
              ? m.community_social_bot_trigger_update_key_below()
              : m.community_social_bot_trigger_update_key()

    const candidateRows: Array<ProposalRow | false | undefined> = [
      u.name !== undefined && [m.common_label_name(), formatApprovalSafeText(u.name).text],
      u.enabled !== undefined && [
        m.community_settings_profile_status_label(),
        u.enabled ? m.community_social_bot_trigger_turn_on() : m.home_faq_replay_pause(),
      ],
      u.feishuRegion !== undefined && [
        m.community_social_bot_trigger_region(),
        getWebhookProviderLabel(u.feishuRegion === "global" ? "lark" : "feishu"),
      ],
      u.feishuAppId !== undefined && [
        m.community_social_bot_trigger_app_id(),
        formatApprovalSafeText(u.feishuAppId).text,
        true,
      ],
      u.accessPolicy !== undefined && [
        m.community_settings_trust_tab_access(),
        u.accessPolicy === "anyone"
          ? m.community_bots_webhook_anyone()
          : m.community_social_bot_trigger_badge_approved_only(),
      ],
      u.requireMentionInGroups !== undefined && [
        m.community_social_bot_trigger_groups(),
        u.requireMentionInGroups
          ? m.community_social_bot_trigger_mention_only()
          : m.community_settings_trust_notif_all(),
      ],
      u.requireSecret !== undefined && [
        m.community_bots_webhook_security_key_label(),
        u.requireSecret ? m.community_social_bot_trigger_enable() : m.community_social_bot_trigger_disable(),
      ],
      u.rotateCredentials && [
        m.community_social_bot_trigger_login_details(),
        m.community_social_bot_trigger_rotate_link_key(),
      ],
      u.updateCredentials && [m.community_social_bot_trigger_login_details(), updateCredValue],
      u.accountEmail !== undefined && [
        m.community_social_bot_trigger_account(),
        formatApprovalSafeText(u.accountEmail).text,
        true,
      ],
      u.outboundPolicy !== undefined && [
        m.community_social_bot_trigger_sending(),
        formatEmailOutboundPolicyLabel(u.outboundPolicy),
      ],
      u.folderOrLabel !== undefined && [
        m.community_social_bot_trigger_folder(),
        formatSafeEmailFolderLabel(u.folderOrLabel),
      ],
      u.readScope !== undefined && [
        m.community_social_bot_trigger_emails_read(),
        formatEmailReadScopeLabel(u.readScope),
      ],
      u.regeneratePairingCode && [
        m.community_social_bot_trigger_pairing(),
        m.community_social_bot_trigger_generate_code(),
      ],
    ]
    const rows = candidateRows.filter((row): row is ProposalRow => Boolean(row))
    const ruleCount = countFilterRules(u)
    const hasCollapsible =
      u.eventFilter !== undefined ||
      u.payloadFilter !== undefined ||
      u.coalesce !== undefined ||
      u.allowedSenders !== undefined ||
      u.instruction !== undefined

    return (
      <div className="space-y-1.5 text-xs">
        <p className="font-medium text-foreground">{m.community_social_bot_trigger_proposed_changes()}</p>
        {rows.length > 0 ? (
          <dl className="space-y-1">
            {rows.map(([label, value, mono], idx) => (
              <KeyValueRow key={`${idx}:${label}`} label={label} value={value} mono={mono} />
            ))}
          </dl>
        ) : null}

        <CollapsibleDetails
          resolved={resolved}
          open={resolvedExpanded}
          onToggle={toggleResolvedExpanded}
          ruleCount={ruleCount}
          hasCollapsible={hasCollapsible}
        >
          <TriggerProposalFilterDetails
            mode="update"
            eventFilter={u.eventFilter}
            payloadFilter={u.payloadFilter}
            coalesce={u.coalesce}
          />

          {u.allowedSenders !== undefined ? (
            <AllowedSendersList
              senders={u.allowedSenders}
              emptyLabel={m.community_social_bot_trigger_clear_approved_list()}
            />
          ) : null}

          {u.instruction !== undefined ? (
            <InstructionBlock
              text={u.instruction}
              emptyLabel={m.community_social_bot_trigger_clear_instruction()}
            />
          ) : null}
        </CollapsibleDetails>
      </div>
    )
  }

  if (request.action === "allow_sender" && request.allowSender) {
    const { senderId, senderLabel, chatLabel } = request.allowSender
    const items: ProposalRow[] = [
      [
        request.category === "email"
          ? m.legal_privacy_personal_item_email()
          : m.community_social_bot_trigger_sender_id(),
        formatApprovalSafeText(senderId).text,
        true,
      ],
      ...(senderLabel
        ? ([[m.community_social_bot_trigger_sender_label(), formatApprovalSafeText(senderLabel).text]] as ProposalRow[])
        : []),
      ...(chatLabel ? ([[m.home_demo_chat(), formatApprovalSafeText(chatLabel).text]] as ProposalRow[]) : []),
    ]
    return (
      <dl className="space-y-1.5 pt-1 text-xs">
        {items.map(([label, value, mono]) => (
          <KeyValueRow key={label} label={label} value={value} mono={mono} />
        ))}
      </dl>
    )
  }

  if (request.action === "delete" && request.status === "pending") {
    return (
      <div className="rounded-lg border border-destructive/25 bg-destructive/5 p-2.5 text-xs leading-5 text-destructive">
        {m.community_social_bot_trigger_delete_prefix()}{" "}
        <span className="font-medium">{formatApprovalSafeText(request.targetName).text}</span>
        {m.community_social_bot_trigger_delete_suffix({ provider: getWebhookProviderLabel(request.provider) })}
      </div>
    )
  }

  return null
}
