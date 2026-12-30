"use client"

import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { common_action_done } from "#paraglide/messages/common_action_done"
import { community_settings_automation_confirm_done_desc } from "#paraglide/messages/community_settings_automation_confirm_done_desc"
import { community_settings_automation_confirm_done_title } from "#paraglide/messages/community_settings_automation_confirm_done_title"
import { community_settings_automation_create_label } from "#paraglide/messages/community_settings_automation_create_label"
import { community_settings_automation_created_desc } from "#paraglide/messages/community_settings_automation_created_desc"
import { community_settings_automation_created_title } from "#paraglide/messages/community_settings_automation_created_title"
import { community_settings_automation_delete_desc } from "#paraglide/messages/community_settings_automation_delete_desc"
import { community_settings_automation_empty_desc } from "#paraglide/messages/community_settings_automation_empty_desc"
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
import { legal_privacy_personal_item_name } from "#paraglide/messages/legal_privacy_personal_item_name"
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
  ["1h", "1 hour"], ["24h", "24 hours"], ["7d", "7 days"], ["30d", "30 days"], ["forever", "Never expires"],
] as const
const permissionOptions: ReadonlyArray<{
  permission: AutomationPermission
  label: string
  group: "Read" | "Write"
  description?: string
  fixedPerMinute?: number
}> = [
  { permission: "bot.create", label: "Create bots", group: "Write" },
  { permission: "server.create", label: "Create servers", group: "Write" },
  { permission: "server.invite", label: "Invite friends to servers", group: "Write" },
  { permission: "message.send", label: "Send messages", group: "Write" },
  {
    permission: "sdk.write",
    label: "Full app access (write)",
    group: "Write",
    description: "Let external apps send messages and update your profile, friends, pages, and memes.",
    fixedPerMinute: RATE_LIMITS["sdk:write"].max,
  },
  { permission: "machine.read", label: "List machines", group: "Read" },
  { permission: "friend.read", label: "List friends", group: "Read" },
  { permission: "server.read", label: "List servers and members", group: "Read" },
  {
    permission: "sdk.read",
    label: "Full app access (read)",
    group: "Read",
    description: "Let external apps read your channels, messages, pages, and live updates.",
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
  if (!code.expiresAt) return "Never expires"
  const time = new Date(code.expiresAt)
  return `${time.getTime() <= Date.now() ? "Expired" : "Expires"} ${time.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`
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
      if (!parsed.success) { if (parsed.error.issues.some((issue) => issue.path.includes("limit"))) setAdvanced(true); setError(`Enter a name, select at least one permission, and use a whole-number limit from 1–${AUTOMATION_PERMISSION_LIMITS.hour} per hour or 1–${AUTOMATION_PERMISSION_LIMITS.day.toLocaleString("en-US")} per day.`); return }
      try { await onSave(parsed.data, expiry !== "keep") } catch (cause) {
        if (!isAbortError(cause)) setError(getErrorMessage(cause, "Couldn't save this access code. Try again."))
      }
    }}>
      <h2 className="text-base font-medium">{code ? "Edit access code" : "Create access code"}</h2>
      <div className="space-y-4">
        <div className="space-y-2">
          <label htmlFor="automation-name" className="text-sm font-medium">
            {legal_privacy_personal_item_name()}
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
            {code ? "Expiration" : "Expires in"}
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
                  : expiryOptions.find(([value]) => value === expiry)?.[1]}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {code ? (
                <SelectItem value="keep" className="min-h-11 sm:min-h-8">
                  {community_settings_automation_expiry_keep()}
                </SelectItem>
              ) : null}
              {expiryOptions.map(([value, label]) => (
                <SelectItem key={value} value={value} className="min-h-11 sm:min-h-8">{label}</SelectItem>
              ))}
            </SelectContent>
          </Select>
          {code ? (
            <p className="text-xs leading-5 text-muted-foreground">
              {expiry === "keep" ? expiryLabel(code) : "The new expiration starts when you save."}
            </p>
          ) : null}
        </div>
      </div>
      <fieldset className="space-y-4" disabled={pending}>
        <legend className="mb-2 text-sm font-medium">{tools_guardrails_mode_permissions()}</legend>
        <p className="text-sm text-muted-foreground">{community_settings_automation_permissions_desc()}</p>
        {(["Read", "Write"] as const).map((group) => <fieldset key={group} className="space-y-2">
          <legend className="mb-2 text-xs font-medium text-muted-foreground">
            {group === "Read" ? "View only (Read)" : "Take actions (Write)"}
          </legend>
          {permissionOptions.map(({ permission, label, group: permissionGroup, description }, index) => {
          if (permissionGroup !== group) return null
          const policy = policies[index]
          const blockedByOnboarding = isOnboarding && isSdkPermission(permission)
          const detail = blockedByOnboarding
            ? "This setup code can't grant full app access — create a new access code instead."
            : description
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
          {permissionOptions.map(({ permission, label, fixedPerMinute }, index) => {
            const policy = policies[index]
            if (!policy.enabled) return null
            if (fixedPerMinute !== undefined) {
              return <div key={permission} className="flex flex-col gap-1.5 @md:flex-row @md:items-center @md:justify-between @md:gap-3">
                <span className="min-w-0 flex-1 text-sm">{label}</span>
                <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                  {`Fixed ${fixedPerMinute}/min`}
                </span>
              </div>
            }
            return <div key={permission} className="flex flex-col gap-1.5 @md:flex-row @md:items-center @md:justify-between @md:gap-3">
              <span className="min-w-0 flex-1 text-sm">{label}</span>
              <div className="flex shrink-0 items-center gap-2">
                <Input type="number" aria-label={`${label} request limit`} className={`${control} w-24 font-mono tabular-nums`} min={1} max={AUTOMATION_PERMISSION_LIMITS[policy.period]} step={1} required value={policy.limit} onChange={(event) => updatePolicy(index, { limit: event.target.value })} />
                <Select value={policy.period} onValueChange={(value) => { if (value) updatePolicy(index, { period: value }) }} disabled={pending}>
                  <SelectTrigger className={selectControl} aria-label={`${label} limit period`}>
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
          {pending ? "Saving…" : code ? "Save changes" : "Create access code"}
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
      <Input id="automation-secret" data-testid={tid.automationSecret} className={`${control} font-mono`} readOnly value={result.secret} autoComplete="off" spellCheck={false} onFocus={(event) => event.target.select()} />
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
        }}><Copy className="size-4" />{copyState === "copied" ? "Copied" : "Copy code"}</Button>
        <span role="status" className="text-xs text-muted-foreground">{copyState === "error" ? "Copy failed. Select the code and copy it manually." : copyState === "copied" ? "Code copied" : ""}</span>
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
      description={community_settings_automation_confirm_done_desc()}
      confirmLabel="I've saved it"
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
            description={community_settings_automation_empty_desc()}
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
              <IconButton variant="ghost" size="icon" className="size-11 sm:size-8" disabled={!isCurrentRead(code.id)} tooltip="Edit" aria-label={`Edit ${code.name}`} onClick={() => { setError(null); setEditing(code) }}><Pencil className="size-4" /></IconButton>
              <IconButton variant="ghost" size="icon" className="size-11 sm:size-8" disabled={!isCurrentRead(code.id)} tooltip="Delete" aria-label={`Delete ${code.name}`} onClick={() => { setError(null); setDeleting(code) }}><Trash2 className="size-4" /></IconButton>
            </div>
            <p className="col-span-2 text-xs leading-5 text-muted-foreground">{expiryLabel(code)}</p>
          </div>
          <div className="flex flex-wrap gap-2">{(["Read", "Write"] as const).flatMap((group) => permissionOptions.filter((option) => option.group === group && code.permissions.some((policy) => policy.permission === option.permission)).map(({ permission, label }) => <Badge key={permission} variant="secondary" className={group === "Write" ? "automation-write-color" : tagColorClassName} style={permissionColors[group]} aria-label={`${group}: ${label}`} title={group}>{label}</Badge>))}</div>
        </li>)}</ul>}
      {error ? <Alert variant="error" compact>{error}</Alert> : null}
      <div className="pt-2">
        <AutomationSetupPrompt />
      </div>
    </>}
    <ConfirmDialog
      open={Boolean(deleting)}
      onOpenChange={(open) => { if (!open && !pending) setDeleting(null) }}
      title={`Delete “${deleting?.name ?? "access code"}”?`}
      description={community_settings_automation_delete_desc()}
      confirmLabel="Delete code"
      loadingLabel="Deleting…"
      loading={pending}
      onConfirm={async () => {
      if (!deleting || pending) return
      setError(null)
      try { await execute({ kind: "delete", id: deleting.id }); setDeleting(null) } catch (cause) {
        if (!isAbortError(cause)) {
          setDeleting(null)
          setError(getErrorMessage(cause, "Couldn't delete this access code. Try again."))
        }
      }
    }} />
  </div>
}
