"use client"

import * as m from "#paraglide/messages"
import { getLocale } from "#paraglide/runtime"
import { common_action_copy } from "#paraglide/messages/common_action_copy"
import { common_state_copied } from "#paraglide/messages/common_state_copied"
import {
  community_bots_local_triggers_delete_action,
} from "#paraglide/messages/community_bots_local_triggers_delete_action"
import {
  community_bots_local_triggers_delete_loading,
} from "#paraglide/messages/community_bots_local_triggers_delete_loading"
import {
  community_settings_automation_code_copied,
} from "#paraglide/messages/community_settings_automation_code_copied"
import {
  community_settings_automation_copy_failed,
} from "#paraglide/messages/community_settings_automation_copy_failed"
import {
  community_settings_automation_delete_aria,
} from "#paraglide/messages/community_settings_automation_delete_aria"
import {
  community_settings_automation_delete_confirm,
} from "#paraglide/messages/community_settings_automation_delete_confirm"
import { community_bots_edit_title } from "#paraglide/messages/community_bots_edit_title"
import { community_settings_automation_edit_title } from "#paraglide/messages/community_settings_automation_edit_title"
import {
  community_settings_automation_expiration_label,
} from "#paraglide/messages/community_settings_automation_expiration_label"
import {
  community_settings_automation_expiration_save_hint,
} from "#paraglide/messages/community_settings_automation_expiration_save_hint"
import {
  community_settings_automation_expires_in_label,
} from "#paraglide/messages/community_settings_automation_expires_in_label"
import {
  community_settings_automation_fallback_code,
} from "#paraglide/messages/community_settings_automation_fallback_code"
import {
  community_settings_automation_fixed_per_min,
} from "#paraglide/messages/community_settings_automation_fixed_per_min"
import { community_settings_automation_group_read } from "#paraglide/messages/community_settings_automation_group_read"
import {
  community_settings_automation_group_write,
} from "#paraglide/messages/community_settings_automation_group_write"
import {
  community_settings_automation_limit_period_aria,
} from "#paraglide/messages/community_settings_automation_limit_period_aria"
import {
  community_settings_automation_perm_create_bots,
} from "#paraglide/messages/community_settings_automation_perm_create_bots"
import {
  community_settings_automation_perm_create_servers,
} from "#paraglide/messages/community_settings_automation_perm_create_servers"
import {
  community_settings_automation_perm_invite_friends,
} from "#paraglide/messages/community_settings_automation_perm_invite_friends"
import {
  community_settings_automation_perm_list_friends,
} from "#paraglide/messages/community_settings_automation_perm_list_friends"
import {
  community_settings_automation_perm_list_machines,
} from "#paraglide/messages/community_settings_automation_perm_list_machines"
import {
  community_settings_automation_perm_list_servers,
} from "#paraglide/messages/community_settings_automation_perm_list_servers"
import {
  community_settings_automation_perm_sdk_read,
} from "#paraglide/messages/community_settings_automation_perm_sdk_read"
import {
  community_settings_automation_perm_sdk_read_desc,
} from "#paraglide/messages/community_settings_automation_perm_sdk_read_desc"
import {
  community_settings_automation_perm_sdk_write,
} from "#paraglide/messages/community_settings_automation_perm_sdk_write"
import {
  community_settings_automation_perm_sdk_write_desc,
} from "#paraglide/messages/community_settings_automation_perm_sdk_write_desc"
import {
  community_settings_automation_perm_send_messages,
} from "#paraglide/messages/community_settings_automation_perm_send_messages"
import {
  community_settings_automation_request_limit_aria,
} from "#paraglide/messages/community_settings_automation_request_limit_aria"
import { community_bots_webhook_saved_it_confirm } from "#paraglide/messages/community_bots_webhook_saved_it_confirm"
import {
  community_bots_webhook_delete_quoted_title,
} from "#paraglide/messages/community_bots_webhook_delete_quoted_title"
import { community_settings_save_changes } from "#paraglide/messages/community_settings_save_changes"
import { community_settings_saving } from "#paraglide/messages/community_settings_saving"
import { home_demo_edit } from "#paraglide/messages/home_demo_edit"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_done } from "#paraglide/messages/common_action_done"
import { community_settings_automation_confirm_done_title } from "#paraglide/messages/community_settings_automation_confirm_done_title"
import { community_settings_automation_create_label } from "#paraglide/messages/community_settings_automation_create_label"
import { community_settings_automation_created_desc } from "#paraglide/messages/community_settings_automation_created_desc"
import { community_settings_automation_created_title } from "#paraglide/messages/community_settings_automation_created_title"
import { community_settings_automation_delete_desc } from "#paraglide/messages/community_settings_automation_delete_desc"
import { community_settings_automation_empty_label } from "#paraglide/messages/community_settings_automation_empty_label"
import { community_settings_automation_expiry_keep } from "#paraglide/messages/community_settings_automation_expiry_keep"
import { community_settings_automation_heading } from "#paraglide/messages/community_settings_automation_heading"
import { community_settings_automation_intro } from "#paraglide/messages/community_settings_automation_intro"
import { community_settings_automation_limits_desc } from "#paraglide/messages/community_settings_automation_limits_desc"
import { community_settings_automation_load_error } from "#paraglide/messages/community_settings_automation_load_error"
import { community_settings_automation_loading_aria } from "#paraglide/messages/community_settings_automation_loading_aria"
import { community_settings_automation_name_placeholder } from "#paraglide/messages/community_settings_automation_name_placeholder"
import { community_settings_automation_period_day } from "#paraglide/messages/community_settings_automation_period_day"
import { community_settings_automation_period_hour } from "#paraglide/messages/community_settings_automation_period_hour"
import { community_settings_automation_permissions_desc } from "#paraglide/messages/community_settings_automation_permissions_desc"
import { community_settings_automation_request_limits } from "#paraglide/messages/community_settings_automation_request_limits"
import { community_settings_automation_setup_badge } from "#paraglide/messages/community_settings_automation_setup_badge"
import { common_label_name } from "#paraglide/messages/common_label_name"
import { tools_guardrails_mode_permissions } from "#paraglide/messages/tools_guardrails_mode_permissions"
import type { CSSProperties } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store"
import {
  AUTOMATION_PERMISSION_LIMITS,
  AUTOMATION_READ_PERMISSIONS,
  AUTOMATION_SDK_PERMISSIONS,
  AutomationAccessCodeCreateSchema,
  RATE_LIMITS,
  type AutomationAccessCode,
  type AutomationAccessCodeCreate,
  type AutomationAccessCodeCreateResponse,
  type AutomationExpiry,
  type AutomationPermission,
  type AutomationPermissionPolicy,
} from "@alook/shared"
import { ChevronDown, Copy, KeyRound, Pencil, Trash2 } from "@/components/icons/lucide";
import { EmptyState } from "../empty-state"
import { ConversationResolutionErrorFrame } from "../channels/conversation-resolution-error-frame"
import { Alert } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Badge } from "@/components/ui/badge"
import { Switch } from "@/components/ui/switch"
import { Input } from "@/components/ui/input"
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from "@/components/ui/select"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { Skeleton } from "@/components/ui/skeleton"
import { useAutomation } from "@/hooks/community/use-automation"
import { useCommunityViewSource } from "@/hooks/community/use-community-view-source"
import { getErrorMessage } from "@/lib/api/client"
import { copyTextToClipboard } from "@/lib/clipboard"
import { isAbortError } from "@/lib/errors"
import { tid } from "@/lib/community/testids"
import { tagColorClassName } from "@/lib/community/channels/tag-color"
import { AutomationSetupPrompt } from "./automation-setup-prompt"

const expiryOptions = [
  ["1h", () => m.community_social_invite_expiry_hour_one()],
  ["24h", () => m.community_social_invite_expiry_hours({ count: 24 })],
  ["7d", () => m.community_social_invite_expiry_days({ count: 7 })],
  ["30d", () => m.community_social_invite_expiry_days({ count: 30 })],
  ["forever", () => m.community_social_invite_never_expires()],
] as const
const permissionOptions: ReadonlyArray<{
  permission: AutomationPermission
  getLabel: () => string
  group: "Read" | "Write"
  getDescription?: () => string
  fixedPerMinute?: number
}> = [
  { permission: "bot.create", getLabel: () => community_settings_automation_perm_create_bots(), group: "Write" },
  {
    permission: "server.create",
    getLabel: () => community_settings_automation_perm_create_servers(),
    group: "Write",
  },
  {
    permission: "server.invite",
    getLabel: () => community_settings_automation_perm_invite_friends(),
    group: "Write",
  },
  {
    permission: "message.send",
    getLabel: () => community_settings_automation_perm_send_messages(),
    group: "Write",
  },
  {
    permission: "sdk.write",
    getLabel: () => community_settings_automation_perm_sdk_write(),
    group: "Write",
    getDescription: () => community_settings_automation_perm_sdk_write_desc(),
    fixedPerMinute: RATE_LIMITS["sdk:write"].max,
  },
  {
    permission: "machine.read",
    getLabel: () => community_settings_automation_perm_list_machines(),
    group: "Read",
  },
  { permission: "friend.read", getLabel: () => community_settings_automation_perm_list_friends(), group: "Read" },
  {
    permission: "server.read",
    getLabel: () => community_settings_automation_perm_list_servers(),
    group: "Read",
  },
  {
    permission: "sdk.read",
    getLabel: () => community_settings_automation_perm_sdk_read(),
    group: "Read",
    getDescription: () => community_settings_automation_perm_sdk_read_desc(),
    fixedPerMinute: RATE_LIMITS["sdk:read"].max,
  },
]
const permissionColors: Record<"Read" | "Write", CSSProperties & { "--forum-tag-hue": number }> = {
  Read: { "--forum-tag-hue": 145 },
  Write: { "--forum-tag-hue": 30 },
}
const control = "h-11 sm:h-8"
const selectControl = "data-[size=default]:h-11 sm:data-[size=default]:h-8"

function expiryLabel(code: AutomationAccessCode) {
  if (!code.expiresAt) return m.community_social_invite_never_expires()
  const time = new Date(code.expiresAt)
  const formatted = time.toLocaleString(getLocale(), { dateStyle: "medium", timeStyle: "short" })
  return time.getTime() <= Date.now()
    ? m.community_settings_automation_expired_at({ date: formatted })
    : m.community_settings_automation_expires_at({ date: formatted })
}

type DraftPolicy = { enabled: boolean; limit: string; period: AutomationPermissionPolicy["period"] }

const isSdkPermission = (permission: AutomationPermission) =>
  (AUTOMATION_SDK_PERMISSIONS as readonly string[]).includes(permission)

export function AutomationCodeForm({ code, pending, onCancel, onSave }: {
  code?: AutomationAccessCode
  pending: boolean
  onCancel: () => void
  onSave: (data: AutomationAccessCodeCreate, renew: boolean) => Promise<void>
}) {
  const isOnboarding = code?.purpose === "onboarding"
  const initialPolicies = permissionOptions.map(({ permission }) => {
    const existing = code?.permissions.find((policy) => policy.permission === permission)
    const blockedByOnboarding = isOnboarding && isSdkPermission(permission)
    return {
      enabled: code
        ? !blockedByOnboarding && Boolean(existing)
        : (AUTOMATION_READ_PERMISSIONS as readonly string[]).includes(permission),
      limit: String(existing?.limit ?? AUTOMATION_PERMISSION_LIMITS.hour),
      period: existing?.period ?? "hour",
    }
  })
  const [advanced, setAdvanced] = useAtom(useCreateAtom(false))
  const [name, setName] = useAtom(useCreateAtom(code?.name ?? ""))
  const [expiry, setExpiry] = useAtom(useCreateAtom<AutomationExpiry | "keep">(code ? "keep" : "24h"))
  const [policies, setPolicies] = useAtom(useCreateAtom<DraftPolicy[]>(initialPolicies))
  const [error, setError] = useAtom(useCreateAtom<string | null>(null))
  const updatePolicy = (index: number, patch: Partial<DraftPolicy>) => setPolicies((current) => current.map((policy, i) => i === index ? { ...policy, ...patch } : policy))
  const dirty = !code ||
    name !== code.name ||
    expiry !== "keep" ||
    policies.some((policy, index) => {
      const initial = initialPolicies[index]
      if (policy.enabled !== initial.enabled) return true
      if (!policy.enabled) return false
      return policy.limit !== initial.limit || policy.period !== initial.period
    })
  return (
    <form className="space-y-8" onSubmit={async (event) => {
      event.preventDefault()
      if (pending || !dirty) return
      setError(null)
      const parsed = AutomationAccessCodeCreateSchema.safeParse({
        name, expiresIn: expiry === "keep" ? "24h" : expiry,
        permissions: policies.flatMap((policy, index) => policy.enabled ? [{ permission: permissionOptions[index].permission, limit: Number(policy.limit), period: policy.period }] : []),
      })
      if (!parsed.success) {
        if (parsed.error.issues.some((issue) => issue.path.includes("limit"))) setAdvanced(true)
        setError(m.community_settings_automation_validation_error({
          maxPerHour: AUTOMATION_PERMISSION_LIMITS.hour.toLocaleString(getLocale()),
          maxPerDay: AUTOMATION_PERMISSION_LIMITS.day.toLocaleString(getLocale()),
        }))
        return
      }
      try { await onSave(parsed.data, expiry !== "keep") } catch (cause) {
        if (!isAbortError(cause)) setError(getErrorMessage(cause, m.community_settings_automation_save_error()))
      }
    }}>
      <h2 className="text-base font-medium">
        {code ? community_settings_automation_edit_title() : community_settings_automation_create_label()}
      </h2>
      <div className="space-y-4">
        <div className="space-y-2">
          <label htmlFor="automation-name" className="text-sm font-medium">
            {common_label_name()}
          </label>
          <Input
            id="automation-name"
            data-testid={tid.automationName}
            className={control}
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={100}
            required
            autoComplete="off"
            placeholder={community_settings_automation_name_placeholder()}
            disabled={pending}
          />
        </div>
        <div className="space-y-2">
          <label id="automation-expiry-label" className="text-sm font-medium">
            {code
              ? community_settings_automation_expiration_label()
              : community_settings_automation_expires_in_label()}
          </label>
          <Select value={expiry} onValueChange={(value) => { if (value) setExpiry(value) }} disabled={pending}>
            <SelectTrigger
              aria-labelledby="automation-expiry-label"
              data-testid={tid.automationExpiry}
              className={`${selectControl} w-full`}
            >
              <SelectValue>
                {expiry === "keep"
                  ? community_settings_automation_expiry_keep()
                  : expiryOptions.find(([value]) => value === expiry)?.[1]()}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {code ? (
                <SelectItem value="keep" className="min-h-11 sm:min-h-8">
                  {community_settings_automation_expiry_keep()}
                </SelectItem>
              ) : null}
              {expiryOptions.map(([value, getLabel]) => (
                <SelectItem key={value} value={value} className="min-h-11 sm:min-h-8">{getLabel()}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {code ? (
            <p className="text-xs leading-5 text-muted-foreground">
              {expiry === "keep"
                ? expiryLabel(code)
                : community_settings_automation_expiration_save_hint()}
            </p>
          ) : null}
        </div>
      </div>
      <fieldset className="space-y-4" disabled={pending}>
        <legend className="mb-2 text-sm font-medium">{tools_guardrails_mode_permissions()}</legend>
        <p className="text-sm text-muted-foreground">{community_settings_automation_permissions_desc()}</p>
        {(["Read", "Write"] as const).map((group) => <fieldset key={group} className="space-y-2">
          <legend className="mb-2 text-xs font-medium text-muted-foreground">
            {group === "Read"
              ? community_settings_automation_group_read()
              : community_settings_automation_group_write()}
          </legend>
          {permissionOptions.map(({ permission, getLabel, group: permissionGroup, getDescription }, index) => {
          if (permissionGroup !== group) return null
          const label = getLabel()
          const policy = policies[index]
          const blockedByOnboarding = isOnboarding && isSdkPermission(permission)
          const detail = blockedByOnboarding
            ? m.community_settings_automation_onboarding_blocked()
            : getDescription?.()
          const descId = detail ? `automation-perm-desc-${permission}` : undefined
          return <div key={permission} className="space-y-0.5">
            <label
              className={`flex min-h-11 items-center gap-2 text-sm sm:min-h-8 ${
                blockedByOnboarding ? "cursor-not-allowed text-muted-foreground" : "cursor-pointer"
              }`}
            >
              <Switch
                checked={policy.enabled}
                onCheckedChange={(checked) => updatePolicy(index, { enabled: checked })}
                disabled={pending || blockedByOnboarding}
                aria-describedby={descId}
              />
              {label}
            </label>
            {detail ? <p id={descId} className="pl-10 text-xs leading-5 text-muted-foreground">{detail}</p> : null}
          </div>
        })}
        </fieldset>)}
      </fieldset>
      <section className="space-y-4">
        <Button
          type="button"
          variant="ghost"
          className={`${control} -ml-2 justify-start gap-2 px-2`}
          aria-expanded={advanced}
          aria-controls="automation-rate-limits"
          onClick={() => setAdvanced(!advanced)}
          disabled={pending}
        >
          <ChevronDown className={`size-4 transition-transform ${advanced ? "rotate-180" : ""}`} />
          <span>{community_settings_automation_request_limits()}</span>
        </Button>
        {advanced ? <fieldset id="automation-rate-limits" className="@container space-y-4" disabled={pending}>
          <legend className="sr-only">{community_settings_automation_request_limits()}</legend>
          <p className="text-xs leading-5 text-muted-foreground">
            {community_settings_automation_limits_desc({ defaultPerHour: AUTOMATION_PERMISSION_LIMITS.hour })}
          </p>
          {permissionOptions.map(({ permission, getLabel, fixedPerMinute }, index) => {
            const label = getLabel()
            const policy = policies[index]
            if (!policy.enabled) return null
            if (fixedPerMinute !== undefined) {
              return <div key={permission} className="flex flex-col gap-1.5 @md:flex-row @md:items-center @md:justify-between @md:gap-3">
                <span className="min-w-0 flex-1 text-sm">{label}</span>
                <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                  {community_settings_automation_fixed_per_min({ count: fixedPerMinute })}
                </span>
              </div>
            }
            return <div key={permission} className="flex flex-col gap-1.5 @md:flex-row @md:items-center @md:justify-between @md:gap-3">
              <span className="min-w-0 flex-1 text-sm">{label}</span>
              <div className="flex shrink-0 items-center gap-2">
                <Input
                  type="number"
                  aria-label={community_settings_automation_request_limit_aria({ label })}
                  className={`${control} w-24 font-mono tabular-nums`}
                  min={1}
                  max={AUTOMATION_PERMISSION_LIMITS[policy.period]}
                  step={1}
                  required
                  value={policy.limit}
                  onChange={(event) => updatePolicy(index, { limit: event.target.value })}
                />
                <Select value={policy.period} onValueChange={(value) => { if (value) updatePolicy(index, { period: value }) }} disabled={pending}>
                  <SelectTrigger
                    className={selectControl}
                    aria-label={community_settings_automation_limit_period_aria({ label })}
                  >
                    <SelectValue>
                      {policy.period === "hour"
                        ? community_settings_automation_period_hour()
                        : community_settings_automation_period_day()}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="hour" className="min-h-11 sm:min-h-8">
                      {community_settings_automation_period_hour()}
                    </SelectItem>
                    <SelectItem value="day" className="min-h-11 sm:min-h-8">
                      {community_settings_automation_period_day()}
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          })}
        </fieldset> : null}
      </section>
      {error ? <Alert variant="error" compact>{error}</Alert> : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" className={control} onClick={onCancel} disabled={pending}>
          {common_action_cancel()}
        </Button>
        <Button type="submit" className={control} data-testid={tid.automationSave} disabled={pending || !dirty}>
          {pending
            ? community_settings_saving()
            : code
              ? community_settings_save_changes()
              : community_settings_automation_create_label()}
        </Button>
      </div>
    </form>
  )
}

function CreatedCode({ result, onDone }: { result: AutomationAccessCodeCreateResponse; onDone: () => void }) {
  const [copyState, setCopyState] = useAtom(useCreateAtom<"idle" | "copied" | "error">("idle"))
  const [confirmDone, setConfirmDone] = useAtom(useCreateAtom(false))
  const source = useCommunityViewSource("automation-secret")
  return <section className="space-y-8">
    <div className="space-y-2">
      <h2 className="text-base font-medium">{community_settings_automation_created_title()}</h2>
      <p className="text-sm leading-6 text-muted-foreground">
        {community_settings_automation_created_desc()}
      </p>
    </div>
    <div className="space-y-2">
      <label htmlFor="automation-secret" className="block wrap-break-word text-sm font-medium">{result.accessCode.name}</label>
      <Input
        id="automation-secret"
        data-testid={tid.automationSecret}
        data-alook-touch-audit-ignore=""
        className="h-9 font-mono text-xs sm:h-8"
        readOnly
        value={result.secret}
        autoComplete="off"
        spellCheck={false}
        onFocus={(event) => event.target.select()}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" className={control} onClick={async () => {
          const assert = source.capture()
          try {
            assert()
            await copyTextToClipboard(result.secret)
            assert()
            setCopyState("copied")
          } catch (cause) {
            if (!isAbortError(cause)) {
              try {
                assert()
                setCopyState("error")
              } catch {
                return
              }
            }
          }
        }}>
          <Copy className="size-4" />
          {copyState === "copied" ? common_state_copied() : common_action_copy()}
        </Button>
        <span role="status" className="text-xs text-muted-foreground">
          {copyState === "error"
            ? community_settings_automation_copy_failed()
            : copyState === "copied"
              ? community_settings_automation_code_copied()
              : ""}
        </span>
      </div>
    </div>
    <div className="flex justify-end">
      <Button variant="outline" className={control} onClick={() => setConfirmDone(true)}>
        {common_action_done()}
      </Button>
    </div>
    <ConfirmDialog
      open={confirmDone}
      onOpenChange={setConfirmDone}
      title={community_settings_automation_confirm_done_title()}
      description={community_settings_automation_created_desc()}
      confirmLabel={community_bots_webhook_saved_it_confirm()}
      confirmVariant="default"
      onConfirm={onDone}
    />
  </section>
}

export function AutomationSettings({ userId }: { userId: string }) {
  const { list, isCurrentRead, execute, pending } = useAutomation(userId)
  const [editing, setEditing] = useAtom(useCreateAtom<AutomationAccessCode | "new" | null>(null))
  const [created, setCreated] = useAtom(useCreateAtom<AutomationAccessCodeCreateResponse | null>(null))
  const [deleting, setDeleting] = useAtom(useCreateAtom<AutomationAccessCode | null>(null))
  const [error, setError] = useAtom(useCreateAtom<string | null>(null))
  return <div className="flex w-full flex-1 flex-col space-y-8" data-testid={tid.automationPanel}>
    {created ? <CreatedCode result={created} onDone={() => setCreated(null)} /> : editing ? (
      <AutomationCodeForm key={editing === "new" ? "new" : editing.id} code={editing === "new" ? undefined : editing} pending={pending} onCancel={() => setEditing(null)} onSave={async (data, renew) => {
        if (editing === "new") await execute({ kind: "create", data }, setCreated)
        else await execute({ kind: "update", id: editing.id, data: { name: data.name, permissions: data.permissions, ...(renew ? { expiresIn: data.expiresIn } : {}) } })
        setEditing(null)
      }} />
    ) : <>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-medium text-foreground">
            {community_settings_automation_heading()}
          </h2>
          <p className="max-w-prose text-sm text-muted-foreground">
            {community_settings_automation_intro()}
          </p>
        </div>
        <Button
          variant="outline"
          className={`${control} shrink-0`}
          data-testid={tid.automationCreate}
          onClick={() => {
            setError(null)
            setEditing("new")
          }}
        >
          {community_settings_automation_create_label()}
        </Button>
      </div>
      {list.isError ? (
        <ConversationResolutionErrorFrame
          as="div"
          title={community_settings_automation_load_error()}
          source="automation_codes"
          error={list.error}
          retrying={list.isFetching}
          onRetry={() => { void list.refetch() }}
        />
      ) : null}
      {list.isPending && !list.data ? (
        <div
          aria-label={community_settings_automation_loading_aria()}
          role="status"
          className="space-y-4"
        >
          {[0, 1].map((i) => (
            <div key={i} className="space-y-2 py-4">
              <Skeleton className="h-5 w-40" />
              <Skeleton className="h-4 w-64 max-w-full" />
              <Skeleton className="h-4 w-48" />
            </div>
          ))}
        </div>
      )
        : !list.data ? null : !list.data.accessCodes.length ? (
          <EmptyState
            icon={KeyRound}
            label={community_settings_automation_empty_label()}
            description={community_settings_automation_intro()}
          />
        )
        : <ul className="space-y-6">{list.data.accessCodes.map((code) => <li key={code.id} data-testid={tid.automationCode(code.id)} className="space-y-3">
          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-1">
            <h2 className="flex min-h-11 min-w-0 items-center gap-2 text-base leading-6 font-medium sm:min-h-8">
              <span className="min-w-0 wrap-break-word">{code.name}</span>
              {code.purpose === "onboarding" ? (
                <Badge variant="secondary">{community_settings_automation_setup_badge()}</Badge>
              ) : null}
            </h2>
            <div className="flex items-center gap-2">
              <IconButton
                variant="ghost"
                size="icon"
                className="size-11 sm:size-8"
                disabled={!isCurrentRead(code.id)}
                tooltip={home_demo_edit()}
                aria-label={community_bots_edit_title({ name: code.name })}
                onClick={() => {
                  setError(null)
                  setEditing(code)
                }}
              >
                <Pencil className="size-4" />
              </IconButton>
              <IconButton
                variant="ghost"
                size="icon"
                className="size-11 sm:size-8"
                disabled={!isCurrentRead(code.id)}
                tooltip={community_bots_local_triggers_delete_action()}
                aria-label={community_settings_automation_delete_aria({ name: code.name })}
                onClick={() => {
                  setError(null)
                  setDeleting(code)
                }}
              >
                <Trash2 className="size-4" />
              </IconButton>
            </div>
            <p className="col-span-2 text-xs leading-5 text-muted-foreground">{expiryLabel(code)}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            {(["Read", "Write"] as const).flatMap((group) =>
              permissionOptions
                .filter(
                  (option) =>
                    option.group === group
                    && code.permissions.some((policy) => policy.permission === option.permission),
                )
                .map(({ permission, getLabel }) => {
                  const label = getLabel()
                  const groupTitle = group === "Read"
                    ? community_settings_automation_group_read()
                    : community_settings_automation_group_write()
                  const badgeAria = group === "Read"
                    ? m.community_settings_automation_perm_badge_read_aria({ label })
                    : m.community_settings_automation_perm_badge_write_aria({ label })
                  return (
                    <Badge
                      key={permission}
                      variant="secondary"
                      className={group === "Write" ? "automation-write-color" : tagColorClassName}
                      style={permissionColors[group]}
                      aria-label={badgeAria}
                      title={groupTitle}
                    >
                      {label}
                    </Badge>
                  )
                }),
            )}
          </div>
        </li>)}</ul>}
      {error ? <Alert variant="error" compact>{error}</Alert> : null}
      <div className="pt-2">
        <AutomationSetupPrompt />
      </div>
    </>}
    <ConfirmDialog
      open={Boolean(deleting)}
      onOpenChange={(open) => { if (!open && !pending) setDeleting(null) }}
      title={community_bots_webhook_delete_quoted_title({
        name: deleting?.name ?? community_settings_automation_fallback_code(),
      })}
      description={community_settings_automation_delete_desc()}
      confirmLabel={community_settings_automation_delete_confirm()}
      loadingLabel={community_bots_local_triggers_delete_loading()}
      loading={pending}
      onConfirm={async () => {
      if (!deleting || pending) return
      setError(null)
      try { await execute({ kind: "delete", id: deleting.id }); setDeleting(null) } catch (cause) {
        if (!isAbortError(cause)) {
          setDeleting(null)
          setError(getErrorMessage(cause, m.community_settings_automation_delete_error()))
        }
      }
    }} />
  </div>
}
