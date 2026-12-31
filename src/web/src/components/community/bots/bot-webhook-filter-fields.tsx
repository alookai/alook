"use client"

import * as m from "#paraglide/messages"
import { community_bots_webhook_add_rule } from "#paraglide/messages/community_bots_webhook_add_rule"
import {
  community_bots_webhook_comma_newline_hint,
} from "#paraglide/messages/community_bots_webhook_comma_newline_hint"
import { community_bots_webhook_cooldown_badge } from "#paraglide/messages/community_bots_webhook_cooldown_badge"
import { community_bots_webhook_cooldown_disabled } from "#paraglide/messages/community_bots_webhook_cooldown_disabled"
import { community_bots_webhook_cooldown_label } from "#paraglide/messages/community_bots_webhook_cooldown_label"
import {
  community_bots_webhook_cooldown_range_error,
} from "#paraglide/messages/community_bots_webhook_cooldown_range_error"
import { community_bots_webhook_duplicates_hint } from "#paraglide/messages/community_bots_webhook_duplicates_hint"
import {
  community_bots_webhook_events_default_hint,
} from "#paraglide/messages/community_bots_webhook_events_default_hint"
import {
  community_bots_webhook_events_default_ph,
} from "#paraglide/messages/community_bots_webhook_events_default_ph"
import { community_bots_webhook_events_label } from "#paraglide/messages/community_bots_webhook_events_label"
import {
  community_bots_webhook_events_placeholder,
} from "#paraglide/messages/community_bots_webhook_events_placeholder"
import { community_bots_webhook_exists_false } from "#paraglide/messages/community_bots_webhook_exists_false"
import { community_bots_webhook_exists_true } from "#paraglide/messages/community_bots_webhook_exists_true"
import { community_bots_webhook_field_name } from "#paraglide/messages/community_bots_webhook_field_name"
import { community_bots_webhook_group_by_label } from "#paraglide/messages/community_bots_webhook_group_by_label"
import { community_bots_webhook_limit_duplicates } from "#paraglide/messages/community_bots_webhook_limit_duplicates"
import { community_bots_webhook_match_all } from "#paraglide/messages/community_bots_webhook_match_all"
import { community_bots_webhook_match_any } from "#paraglide/messages/community_bots_webhook_match_any"
import { community_bots_webhook_match_mode_label } from "#paraglide/messages/community_bots_webhook_match_mode_label"
import { community_bots_webhook_match_rule_many } from "#paraglide/messages/community_bots_webhook_match_rule_many"
import { community_bots_webhook_match_rule_one } from "#paraglide/messages/community_bots_webhook_match_rule_one"
import { community_bots_webhook_match_rules_hint } from "#paraglide/messages/community_bots_webhook_match_rules_hint"
import {
  community_bots_webhook_match_rules_label,
} from "#paraglide/messages/community_bots_webhook_match_rules_label"
import { community_bots_webhook_op_in } from "#paraglide/messages/community_bots_webhook_op_in"
import { community_bots_webhook_op_neq } from "#paraglide/messages/community_bots_webhook_op_neq"
import { community_bots_webhook_op_not_in } from "#paraglide/messages/community_bots_webhook_op_not_in"
import { community_bots_webhook_remove_rule } from "#paraglide/messages/community_bots_webhook_remove_rule"
import { community_bots_webhook_remove_rule_aria } from "#paraglide/messages/community_bots_webhook_remove_rule_aria"
import { community_bots_webhook_rule_field_aria } from "#paraglide/messages/community_bots_webhook_rule_field_aria"
import { community_bots_webhook_rule_value_aria } from "#paraglide/messages/community_bots_webhook_rule_value_aria"
import { community_bots_webhook_rule_value_ph } from "#paraglide/messages/community_bots_webhook_rule_value_ph"
import { community_bots_webhook_rule_values_aria } from "#paraglide/messages/community_bots_webhook_rule_values_aria"
import { community_bots_webhook_rules_limit } from "#paraglide/messages/community_bots_webhook_rules_limit"
import { useId } from "react"
import {
  BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC,
  BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC,
  BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES,
  BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH,
  BOT_WEBHOOK_PAYLOAD_FILTER_VALUE_MAX_LENGTH,
  BotWebhookCoalesceSchema,
  BotWebhookPayloadFilterSchema,
  BotWebhookPayloadPathSchema,
  type BotWebhookCoalesce,
  type BotWebhookPayloadFilter,
  type BotWebhookPayloadFilterOperator,
  type BotWebhookPayloadFilterRule,
  type BotWebhookProvider,
  type BotWebhookSummary,
} from "@alook/shared"
import { Plus, Trash2 } from "@/components/icons/lucide"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { tid } from "@/lib/community/testids"
import { BotSelectMenuContent, BotSelectMenuItem } from "./bot-select-menu"
import { TRIGGER_CONTROL_CLASS as control } from "./bot-trigger-shared"

function getOperatorItems(): ReadonlyArray<{ value: BotWebhookPayloadFilterOperator; label: string }> {
  return [
    { value: "eq", label: m.community_bots_webhook_op_eq() },
    { value: "neq", label: community_bots_webhook_op_neq() },
    { value: "in", label: community_bots_webhook_op_in() },
    { value: "not_in", label: community_bots_webhook_op_not_in() },
    { value: "contains", label: m.community_bots_webhook_op_contains() },
    { value: "exists", label: m.community_bots_webhook_op_exists() },
  ]
}

function getExistsItems() {
  return [
    { value: "true", label: community_bots_webhook_exists_true() },
    { value: "false", label: community_bots_webhook_exists_false() },
  ] as const
}

const EVENT_PLACEHOLDERS: Partial<Record<BotWebhookProvider, string>> = {
  github: "workflow_run.completed, pull_request.opened",
  linear: "issue.create, comment.create",
  sentry: "issue.created, event_alert",
  stripe: "invoice.payment_failed, customer.subscription",
  vercel: "deployment.error, deployment.created",
  gitlab: "pipeline.failed, merge_request.open",
  openai: "batch.completed, response.failed",
  resend: "email.bounced, email.complained",
  clerk: "user.created, organization.created",
  polar: "order.created, subscription.canceled",
}

const EVENT_HINT_EXAMPLES: Partial<Record<BotWebhookProvider, string>> = {
  github: "workflow_run.completed or workflow_run",
  stripe: "invoice.payment_failed or invoice",
}

function getEventHint(provider: BotWebhookProvider): string {
  const examples = EVENT_HINT_EXAMPLES[provider]
  return examples
    ? m.community_bots_webhook_events_hint_examples({ examples })
    : community_bots_webhook_events_default_hint()
}

const MONO_FIELD_PROPS = { autoComplete: "off", spellCheck: false } as const
const RULE_SELECT_CONTROL_CLASS = "data-[size=default]:h-11 sm:data-[size=default]:h-8"

let nextRuleDraftId = 1

interface PayloadFilterRuleDraft {
  id: string
  path: string
  op: BotWebhookPayloadFilterOperator
  value: string
  existsValue: boolean
}

export interface WebhookFilterDraft {
  payloadMatch: BotWebhookPayloadFilter["match"]
  payloadRules: PayloadFilterRuleDraft[]
  coalesceWindowSec: string
  coalesceKeyPath: string
}

const parseList = (raw: string): string[] =>
  raw.split(/[\n,]+/).map((entry) => entry.trim()).filter(Boolean)

export function parseEventFilterInput(raw: string): string[] | null {
  const entries = [...new Set(parseList(raw))]
  return entries.length > 0 ? entries : null
}

function pathValidationError(raw: string): string | null {
  const parsed = BotWebhookPayloadPathSchema.safeParse(raw)
  return parsed.success ? null : (parsed.error.issues[0]?.message ?? m.community_bots_webhook_err_invalid_path())
}

function coalesceWindowError(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!/^\d+$/.test(trimmed)) {
    return m.community_bots_webhook_err_whole_number({
      min: BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC,
      max: BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC,
    })
  }
  return BotWebhookCoalesceSchema.shape.windowSec.safeParse(Number(trimmed)).success
    ? null
    : m.community_bots_webhook_err_cooldown_seconds({
        min: BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC,
        max: BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC,
      })
}

function ruleToDraft(rule: BotWebhookPayloadFilterRule, index: number): PayloadFilterRuleDraft {
  const id = `initial_rule_${index}`
  if (rule.op === "exists") return { id, path: rule.path, op: rule.op, value: "", existsValue: rule.value ?? true }
  const value = rule.op === "in" || rule.op === "not_in" ? rule.value.map(String).join(", ") : String(rule.value)
  return { id, path: rule.path, op: rule.op, value, existsValue: true }
}

export function createWebhookFilterDraft(
  webhook?: Pick<BotWebhookSummary, "payloadFilter" | "coalesce">,
): WebhookFilterDraft {
  return {
    payloadMatch: webhook?.payloadFilter?.match ?? "all",
    payloadRules: (webhook?.payloadFilter?.rules ?? []).map(ruleToDraft),
    coalesceWindowSec: webhook?.coalesce ? String(webhook.coalesce.windowSec) : "",
    coalesceKeyPath: webhook?.coalesce?.keyPath ?? "",
  }
}

export function isPayloadFilterDraftDirty(current: WebhookFilterDraft, initial: WebhookFilterDraft): boolean {
  if (current.payloadRules.length === 0 && initial.payloadRules.length === 0) return false
  if (current.payloadMatch !== initial.payloadMatch || current.payloadRules.length !== initial.payloadRules.length) {
    return true
  }
  return current.payloadRules.some((a, i) => {
    const b = initial.payloadRules[i]!
    return a.path !== b.path || a.op !== b.op || a.value !== b.value || a.existsValue !== b.existsValue
  })
}

export const isCoalesceDraftDirty = (current: WebhookFilterDraft, initial: WebhookFilterDraft): boolean =>
  current.coalesceWindowSec !== initial.coalesceWindowSec || current.coalesceKeyPath !== initial.coalesceKeyPath

export const isWebhookFilterDraftDirty = (current: WebhookFilterDraft, initial: WebhookFilterDraft): boolean =>
  isPayloadFilterDraftDirty(current, initial) || isCoalesceDraftDirty(current, initial)

export function serializeWebhookFilterDraft(
  draft: WebhookFilterDraft,
  options?: { validatePayload?: boolean; validateCoalesce?: boolean },
):
  | { ok: true; payloadFilter: BotWebhookPayloadFilter | null; coalesce: BotWebhookCoalesce | null }
  | { ok: false; error: string } {
  const validatePayload = options?.validatePayload ?? true
  const validateCoalesce = options?.validateCoalesce ?? true

  let payloadFilter: BotWebhookPayloadFilter | null = null
  if (validatePayload && draft.payloadRules.length > 0) {
    const rules: BotWebhookPayloadFilterRule[] = []
    for (let i = 0; i < draft.payloadRules.length; i += 1) {
      const row = draft.payloadRules[i]!
      const path = row.path.trim()
      const pathErr = pathValidationError(path)
      if (pathErr) {
        return { ok: false, error: m.community_bots_webhook_err_rule_detail({ index: i + 1, error: pathErr }) }
      }
      if (row.op === "exists") {
        rules.push({ path, op: "exists", value: row.existsValue })
      } else if (row.op === "in" || row.op === "not_in") {
        const items = parseList(row.value)
        if (items.length === 0) {
          return { ok: false, error: m.community_bots_webhook_err_rule_at_least_one({ index: i + 1 }) }
        }
        rules.push({ path, op: row.op, value: items })
      } else {
        const value = row.value.trim()
        if (!value) {
          return { ok: false, error: m.community_bots_webhook_err_rule_value_required({ index: i + 1 }) }
        }
        rules.push({ path, op: row.op, value })
      }
    }
    const parsed = BotWebhookPayloadFilterSchema.safeParse({ match: draft.payloadMatch, rules })
    if (!parsed.success) {
      return {
        ok: false,
        error: parsed.error.issues[0]?.message ?? m.community_bots_webhook_err_check_rules(),
      }
    }
    payloadFilter = parsed.data
  }

  let coalesce: BotWebhookCoalesce | null = null
  const trimmedWindow = draft.coalesceWindowSec.trim()
  const trimmedKeyPath = draft.coalesceKeyPath.trim()
  if (validateCoalesce && (trimmedWindow || trimmedKeyPath)) {
    if (!trimmedWindow) {
      return {
        ok: false,
        error: m.community_bots_webhook_err_cooldown_required({
          min: BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC,
          max: BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC,
        }),
      }
    }
    const winErr = coalesceWindowError(trimmedWindow)
    if (winErr) return { ok: false, error: winErr }
    if (trimmedKeyPath) {
      const keyErr = pathValidationError(trimmedKeyPath)
      if (keyErr) return { ok: false, error: m.community_bots_webhook_err_group_by_field({ error: keyErr }) }
    }
    const parsed = BotWebhookCoalesceSchema.safeParse({ windowSec: Number(trimmedWindow), keyPath: trimmedKeyPath || null })
    if (!parsed.success) {
      return {
        ok: false,
        error: parsed.error.issues[0]?.message ?? m.community_bots_webhook_err_duplicate_settings(),
      }
    }
    coalesce = parsed.data
  }

  return { ok: true, payloadFilter, coalesce }
}

export function BotWebhookFilterBadges({
  webhook,
}: {
  webhook: Pick<BotWebhookSummary, "id" | "category" | "eventFilter" | "payloadFilter" | "coalesce">
}) {
  if (webhook.category !== "webhook") return null
  const events = webhook.eventFilter ?? []
  const ruleCount = webhook.payloadFilter?.rules.length ?? 0
  if (events.length === 0 && ruleCount === 0 && !webhook.coalesce) return null

  return (
    <div data-testid={tid.botWebhookEventFilters(webhook.id)} className="flex flex-wrap items-center gap-1 pt-0.5">
      {events.slice(0, 3).map((eventName) => (
        <Badge key={eventName} variant="secondary" className="max-w-full truncate font-mono font-normal">{eventName}</Badge>
      ))}
      {events.length > 3 ? (
        <span className="text-xs text-muted-foreground">
          {m.home_release_extra_highlights({ count: events.length - 3 })}
        </span>
      ) : null}
      {ruleCount > 0 ? (
        <Badge variant="secondary" className="max-w-full truncate font-normal">
          {ruleCount === 1
            ? community_bots_webhook_match_rule_one({ count: ruleCount })
            : community_bots_webhook_match_rule_many({ count: ruleCount })}
        </Badge>
      ) : null}
      {webhook.coalesce ? (
        <Badge variant="secondary" className="max-w-full truncate font-normal">
          {community_bots_webhook_cooldown_badge({ seconds: webhook.coalesce.windowSec })}
        </Badge>
      ) : null}
    </div>
  )
}

function RuleSelect<T extends string>(props: {
  items: ReadonlyArray<{ value: T; label: string }>
  value: T
  disabled: boolean
  testId: string
  ariaLabel: string
  className: string
  onChange: (value: T) => void
}) {
  return (
    <Select items={props.items} value={props.value} disabled={props.disabled} onValueChange={(next) => { if (next) props.onChange(next as T) }}>
      <SelectTrigger data-testid={props.testId} aria-label={props.ariaLabel} className={props.className}><SelectValue /></SelectTrigger>
      <BotSelectMenuContent>
        {props.items.map((item) => <BotSelectMenuItem key={item.value} value={item.value}>{item.label}</BotSelectMenuItem>)}
      </BotSelectMenuContent>
    </Select>
  )
}

function PayloadRuleRow({
  rule, index, disabled, onUpdate, onRemove,
}: {
  rule: PayloadFilterRuleDraft
  index: number
  disabled: boolean
  onUpdate: (patch: Partial<PayloadFilterRuleDraft>) => void
  onRemove: () => void
}) {
  const pathErr = rule.path.trim() ? pathValidationError(rule.path) : null
  const isListOp = rule.op === "in" || rule.op === "not_in"

  const pathInputId = useId()

  return (
    <div data-testid={tid.botWebhookPayloadFilterRule(index)} className="space-y-2 rounded-lg border border-border/70 bg-muted/25 p-2.5">
      <div className="space-y-1">
        <Label htmlFor={pathInputId} className="text-xs text-muted-foreground">
          {community_bots_webhook_field_name()}
        </Label>
        <div className="flex items-center gap-1.5">
          <Input
            {...MONO_FIELD_PROPS}
            id={pathInputId}
            data-testid={tid.botWebhookPayloadFilterPath(index)}
            aria-label={community_bots_webhook_rule_field_aria({ index: index + 1 })}
            aria-invalid={Boolean(pathErr)}
            value={rule.path}
            onChange={(e) => onUpdate({ path: e.target.value })}
            placeholder="workflow_run.name"
            maxLength={BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH}
            disabled={disabled}
            className={`${control} min-w-0 flex-1 font-mono text-xs`}
          />
          <IconButton
            type="button" variant="ghost" size="icon-sm" tooltip={community_bots_webhook_remove_rule()}
            aria-label={community_bots_webhook_remove_rule_aria({ index: index + 1 })}
            data-testid={tid.botWebhookPayloadFilterRemove(index)}
            disabled={disabled}
            className="size-11 shrink-0 text-muted-foreground hover:text-destructive sm:size-8"
            onClick={onRemove}
          >
            <Trash2 className="size-3.5" aria-hidden />
          </IconButton>
        </div>
        {pathErr ? <p role="alert" className="text-xs leading-4 text-destructive">{pathErr}</p> : null}
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
        <RuleSelect
          items={getOperatorItems()} value={rule.op} disabled={disabled}
          testId={tid.botWebhookPayloadFilterOp(index)}
          ariaLabel={m.community_bots_webhook_rule_operator_aria({ index: index + 1 })}
          className={`${RULE_SELECT_CONTROL_CLASS} w-full shrink-0 text-xs sm:w-38`}
          onChange={(op) => onUpdate({ op })}
        />
        <div className="min-w-0 flex-1">
          {rule.op === "exists" ? (
            <RuleSelect
              items={getExistsItems()} value={rule.existsValue ? "true" : "false"} disabled={disabled}
              testId={tid.botWebhookPayloadFilterValue(index)}
              ariaLabel={m.community_bots_webhook_rule_existence_aria({ index: index + 1 })}
              className={`${RULE_SELECT_CONTROL_CLASS} w-full text-xs`}
              onChange={(next) => onUpdate({ existsValue: next === "true" })}
            />
          ) : isListOp ? (
            <div className="space-y-1">
              <Textarea
                {...MONO_FIELD_PROPS}
                data-testid={tid.botWebhookPayloadFilterValue(index)}
                aria-label={community_bots_webhook_rule_values_aria({ index: index + 1 })}
                rows={2}
                value={rule.value}
                onChange={(e) => onUpdate({ value: e.target.value })}
                placeholder={community_bots_webhook_events_placeholder()}
                disabled={disabled}
                className="min-h-11 resize-none font-mono text-xs sm:min-h-12"
              />
              <p className="text-xs leading-4 text-muted-foreground">
                {community_bots_webhook_comma_newline_hint()}
              </p>
            </div>
          ) : (
            <Input
              {...MONO_FIELD_PROPS}
              data-testid={tid.botWebhookPayloadFilterValue(index)}
              aria-label={community_bots_webhook_rule_value_aria({ index: index + 1 })}
              value={rule.value}
              onChange={(e) => onUpdate({ value: e.target.value })}
              placeholder={rule.op === "contains" ? "deploy" : community_bots_webhook_rule_value_ph()}
              maxLength={BOT_WEBHOOK_PAYLOAD_FILTER_VALUE_MAX_LENGTH}
              disabled={disabled}
              className={`${control} font-mono text-xs`}
            />
          )}
        </div>
      </div>
    </div>
  )
}

export function BotWebhookFilterFields({
  provider, eventFilterText, onEventFilterChange, draft, onChange, disabled,
}: {
  provider: BotWebhookProvider
  eventFilterText: string
  onEventFilterChange: (value: string) => void
  draft: WebhookFilterDraft
  onChange: (next: WebhookFilterDraft) => void
  disabled: boolean
}) {
  const idPrefix = useId()
  const ruleCount = draft.payloadRules.length
  const atMaxRules = ruleCount >= BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES
  const windowError = coalesceWindowError(draft.coalesceWindowSec)
  const keyPathTrimmed = draft.coalesceKeyPath.trim()
  const keyPathError = keyPathTrimmed ? pathValidationError(keyPathTrimmed) : null
  const missingWindowForKeyPath = Boolean(keyPathTrimmed && !draft.coalesceWindowSec.trim())

  return (
    <div className="space-y-7 pt-1">
      <div className="space-y-1.5">
        <Label htmlFor="bot-webhook-event-filter" className="text-xs text-muted-foreground">
          {community_bots_webhook_events_label()}
        </Label>
        <Textarea
          {...MONO_FIELD_PROPS}
          id="bot-webhook-event-filter" data-testid={tid.botWebhookEventFilterInput} rows={2}
          value={eventFilterText} onChange={(e) => onEventFilterChange(e.target.value)}
          placeholder={EVENT_PLACEHOLDERS[provider] ?? community_bots_webhook_events_default_ph()}
          disabled={disabled} className="font-mono text-xs"
        />
        <p className="text-xs leading-5 text-muted-foreground">
          {getEventHint(provider)}
        </p>
      </div>

      <div className="space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-baseline gap-2">
            <span className="text-xs font-medium text-foreground">
              {community_bots_webhook_match_rules_label()}
            </span>
            {ruleCount > 0 ? (
              <span className="text-xs tabular-nums text-muted-foreground">
                {ruleCount} / {BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES}
              </span>
            ) : null}
          </div>
          {ruleCount > 0 ? (
            <Tabs
              value={draft.payloadMatch}
              onValueChange={(v) => {
                if (v === "all" || v === "any") onChange({ ...draft, payloadMatch: v })
              }}
            >
              <TabsList aria-label={community_bots_webhook_match_mode_label()} className="w-fit">
                <TabsTrigger
                  value="all"
                  disabled={disabled}
                  data-testid={tid.botWebhookPayloadFilterMatch("all")}
                  className="text-xs"
                >
                  {community_bots_webhook_match_all()}
                </TabsTrigger>
                <TabsTrigger
                  value="any"
                  disabled={disabled}
                  data-testid={tid.botWebhookPayloadFilterMatch("any")}
                  className="text-xs"
                >
                  {community_bots_webhook_match_any()}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          ) : null}
        </div>

        {ruleCount === 0 ? (
          <p className="text-xs leading-5 text-muted-foreground">
            {community_bots_webhook_match_rules_hint()}
          </p>
        ) : (
          <div className="space-y-2.5">
            {draft.payloadRules.map((rule, index) => (
              <PayloadRuleRow
                key={rule.id} rule={rule} index={index} disabled={disabled}
                onUpdate={(patch) =>
                  onChange({ ...draft, payloadRules: draft.payloadRules.map((item, i) => (i === index ? { ...item, ...patch } : item)) })
                }
                onRemove={() => onChange({ ...draft, payloadRules: draft.payloadRules.filter((_, i) => i !== index) })}
              />
            ))}
          </div>
        )}

        <div className="flex items-center justify-between gap-2">
          <Button
            type="button" variant="secondary" size="sm" data-testid={tid.botWebhookPayloadFilterAdd}
            disabled={disabled || atMaxRules} className={`${control} gap-1.5`}
            onClick={() => {
              if (atMaxRules) return
              const id = `rule_${nextRuleDraftId}`
              nextRuleDraftId += 1
              onChange({ ...draft, payloadRules: [...draft.payloadRules, { id, path: "", op: "eq", value: "", existsValue: true }] })
            }}
          >
            <Plus className="size-3.5" aria-hidden />
            <span>{community_bots_webhook_add_rule()}</span>
          </Button>
          {atMaxRules ? (
            <span className="text-xs text-muted-foreground">
              {community_bots_webhook_rules_limit({ max: BOT_WEBHOOK_PAYLOAD_FILTER_MAX_RULES })}
            </span>
          ) : null}
        </div>
      </div>

      <div className="space-y-2.5">
        <span className="block text-xs font-medium text-foreground">
          {community_bots_webhook_limit_duplicates()}
        </span>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[8.5rem_minmax(0,1fr)]">
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-coalesce-sec`} className="text-xs text-muted-foreground">
              {community_bots_webhook_cooldown_label()}
            </Label>
            <Input
              id={`${idPrefix}-coalesce-sec`}
              data-testid={tid.botWebhookCoalesceWindow}
              type="number"
              inputMode="numeric"
              step={1}
              min={BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC}
              max={BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC}
              value={draft.coalesceWindowSec}
              onChange={(e) => onChange({ ...draft, coalesceWindowSec: e.target.value })}
              placeholder={community_bots_webhook_cooldown_disabled()}
              aria-invalid={Boolean(windowError || missingWindowForKeyPath)}
              disabled={disabled}
              className={`${control} font-mono text-xs tabular-nums`}
            />
            {windowError || missingWindowForKeyPath ? (
              <p role="alert" className="text-xs leading-4 text-destructive">
                {windowError ?? community_bots_webhook_cooldown_range_error({
                  min: BOT_WEBHOOK_COALESCE_MIN_WINDOW_SEC,
                  max: BOT_WEBHOOK_COALESCE_MAX_WINDOW_SEC,
                })}
              </p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-coalesce-key`} className="text-xs text-muted-foreground">
              {community_bots_webhook_group_by_label()}
            </Label>
            <Input
              {...MONO_FIELD_PROPS}
              id={`${idPrefix}-coalesce-key`} data-testid={tid.botWebhookCoalesceKeyPath}
              value={draft.coalesceKeyPath} onChange={(e) => onChange({ ...draft, coalesceKeyPath: e.target.value })}
              placeholder="data.issue.id" maxLength={BOT_WEBHOOK_PAYLOAD_FILTER_PATH_MAX_LENGTH}
              aria-invalid={Boolean(keyPathError)} disabled={disabled} className={`${control} font-mono text-xs`}
            />
            {keyPathError ? <p role="alert" className="text-xs leading-4 text-destructive">{keyPathError}</p> : null}
          </div>
        </div>
        <p className="text-xs leading-5 text-muted-foreground">
          {community_bots_webhook_duplicates_hint()}
        </p>
      </div>
    </div>
  )
}
