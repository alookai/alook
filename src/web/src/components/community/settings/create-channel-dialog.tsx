"use client"

import * as m from "#paraglide/messages"
import { common_action_cancel } from "#paraglide/messages/common_action_cancel"
import { community_channels_create_channel } from "#paraglide/messages/community_channels_create_channel"
import { community_members_bot_permissions } from "#paraglide/messages/community_members_bot_permissions"
import { community_members_perm_read_only } from "#paraglide/messages/community_members_perm_read_only"
import { community_pages_doc_editor_hint_prefix } from "#paraglide/messages/community_pages_doc_editor_hint_prefix"
import { community_pages_slides_text } from "#paraglide/messages/community_pages_slides_text"
import { community_settings_advanced_label } from "#paraglide/messages/community_settings_advanced_label"
import { community_settings_channel_bot_permissions_info_aria } from "#paraglide/messages/community_settings_channel_bot_permissions_info_aria"
import { community_settings_channel_bot_permissions_tighten_note } from "#paraglide/messages/community_settings_channel_bot_permissions_tighten_note"
import { community_settings_channel_default_notifications_label } from "#paraglide/messages/community_settings_channel_default_notifications_label"
import { community_settings_channel_name_aria } from "#paraglide/messages/community_settings_channel_name_aria"
import { community_settings_channel_read_only_aria } from "#paraglide/messages/community_settings_channel_read_only_aria"
import { community_settings_channel_read_only_desc } from "#paraglide/messages/community_settings_channel_read_only_desc"
import { community_settings_channel_type_aria } from "#paraglide/messages/community_settings_channel_type_aria"
import { community_settings_channel_type_forum } from "#paraglide/messages/community_settings_channel_type_forum"
import { tools_codex_save_prefix } from "#paraglide/messages/tools_codex_save_prefix"
import { useId } from "react"
import { useAtom, useCreateAtom } from "@tanstack/react-store";

import { Bell, Bot, ChevronRight, CircleHelp, Lock } from "@/components/icons/lucide"
import { EntityIcon } from "../entity-icon"
import { CreateDialogShell } from "./create-dialog-shell"
import { Button, buttonVariants } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { cn } from "@/lib/utils"
import { tid } from "@/lib/community/testids"
import { onEnterSubmit } from "@/lib/ime"
import { SlugHint } from "./slug-hint"
import { previewSlug } from "@/lib/community/channels/slug-preview"
import type { ChannelBotDefaultPermission, ChannelDefaultNotificationLevel, ChannelPostingPolicy, ChannelType, ServerDefaultNotificationLevel } from "@alook/shared"
import { CHANNEL_BOT_PERMISSION_OPTIONS } from "@/lib/community/channels/bot-permission-options"
import { CHANNEL_DEFAULT_NOTIFICATION_INHERIT, fromChannelDefaultNotificationSelectValue, getChannelDefaultNotificationOptions } from "@/lib/community/channels/default-notification-options"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { FieldLabel } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"

// Create / edit Channel dialog. v0.1 supports Text + Forum only. No private toggle.
// Submits { name, type, postingPolicy }.
// Pass `initial` to edit an existing channel (prefills + relabels to "Edit Channel").
export function CreateChannelDialog({
  category,
  initial,
  serverDefaultNotificationLevel = "all",
  canEditPostingPolicy = false,
  canEditBotDefaultPermission = canEditPostingPolicy,
  canEditDefaultNotificationLevel = canEditPostingPolicy,
  onClose,
  onCreate,
}: {
  category: string
  initial?: {
    name: string
    type: ChannelType
    postingPolicy?: ChannelPostingPolicy
    botDefaultPermission?: ChannelBotDefaultPermission
    defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
  }
  serverDefaultNotificationLevel?: ServerDefaultNotificationLevel
  canEditPostingPolicy?: boolean
  canEditBotDefaultPermission?: boolean
  canEditDefaultNotificationLevel?: boolean
  onClose: () => void
  onCreate: (channel: {
    name: string
    type: ChannelType
    postingPolicy?: ChannelPostingPolicy
    botDefaultPermission?: ChannelBotDefaultPermission
    defaultNotificationLevel?: ChannelDefaultNotificationLevel | null
  }) => void
}) {
  const editing = !!initial
  const initialType: ChannelType = initial?.type ?? "text"
  const initialName = initial?.name ?? ""
  const initialPostingPolicy: ChannelPostingPolicy = initial?.postingPolicy ?? "everyone"
  const initialBotDefaultPermission: ChannelBotDefaultPermission = initial?.botDefaultPermission ?? "write"
  const initialDefaultNotif: ChannelDefaultNotificationLevel | null = initial?.defaultNotificationLevel ?? null
  const [type, setType] = useAtom(useCreateAtom<ChannelType>(initialType))
  const [name, setName] = useAtom(useCreateAtom(initialName))
  const [postingPolicy, setPostingPolicy] = useAtom(useCreateAtom<ChannelPostingPolicy>(initialPostingPolicy))
  const [botDefaultPermission, setBotDefaultPermission] = useAtom(useCreateAtom<ChannelBotDefaultPermission>(initialBotDefaultPermission))
  const [defaultNotificationLevel, setDefaultNotificationLevel] = useAtom(useCreateAtom<ChannelDefaultNotificationLevel | null>(initialDefaultNotif))
  const [advancedOpen, setAdvancedOpen] = useAtom(useCreateAtom(false))
  const advancedPanelId = useId()
  const hasAdvancedOptions = canEditPostingPolicy || canEditBotDefaultPermission || canEditDefaultNotificationLevel
  const trimmedName = name.trim()
  const dirty = editing
    ? trimmedName !== initialName.trim()
      || (canEditPostingPolicy && postingPolicy !== initialPostingPolicy)
      || (canEditBotDefaultPermission && botDefaultPermission !== initialBotDefaultPermission)
      || (canEditDefaultNotificationLevel && defaultNotificationLevel !== initialDefaultNotif)
    : name !== initialName
      || type !== initialType
      || (canEditPostingPolicy && postingPolicy !== initialPostingPolicy)
      || (canEditBotDefaultPermission && botDefaultPermission !== initialBotDefaultPermission)
      || (canEditDefaultNotificationLevel && defaultNotificationLevel !== initialDefaultNotif)

  const options: { value: ChannelType; label: string; desc: string }[] = [
    {
      value: "text",
      label: community_pages_slides_text(),
      desc: m.community_settings_channel_create_text_desc(),
    },
    {
      value: "forum",
      label: community_settings_channel_type_forum(),
      desc: m.community_settings_channel_create_forum_desc(),
    },
  ]
  const selectedBotPermissionOption =
    CHANNEL_BOT_PERMISSION_OPTIONS.find((o) => o.value === botDefaultPermission) ?? CHANNEL_BOT_PERMISSION_OPTIONS[0]!
  const defaultNotifOptions = getChannelDefaultNotificationOptions(serverDefaultNotificationLevel)
  const defaultNotifValue = defaultNotificationLevel ?? CHANNEL_DEFAULT_NOTIFICATION_INHERIT
  const selectedDefaultNotifOption = defaultNotifOptions.find((o) => o.value === defaultNotifValue) ?? defaultNotifOptions[0]!
  const showBotPermissionTightenHelp =
    editing && initialBotDefaultPermission === "write" && botDefaultPermission !== "write"
  const advancedSummary = [
    canEditPostingPolicy && postingPolicy === "admins_only" ? community_members_perm_read_only() : null,
    canEditBotDefaultPermission && botDefaultPermission !== "write"
      ? m.community_settings_channel_create_summary_bots({ label: selectedBotPermissionOption.label })
      : null,
    canEditDefaultNotificationLevel && defaultNotificationLevel !== null
      ? m.community_settings_channel_create_summary_notifs({ label: selectedDefaultNotifOption.shortLabel })
      : null,
  ].filter(Boolean).join(" · ")

  const namePreview = previewSlug(name)
  const submit = () => {
    if (!namePreview.slug || (editing && !dirty)) return
    onCreate({
      name: trimmedName,
      type,
      ...(canEditPostingPolicy ? { postingPolicy } : {}),
      ...(canEditBotDefaultPermission ? { botDefaultPermission } : {}),
      ...(canEditDefaultNotificationLevel && defaultNotificationLevel !== initialDefaultNotif
        ? { defaultNotificationLevel }
        : {}),
    })
    onClose()
  }

  const permissionFields = (
    <>
          {canEditPostingPolicy && (
            <div className="flex items-center gap-2.5">
              <Lock className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-medium text-foreground">
                    {community_members_perm_read_only()}
                  </div>
                  <Switch
                    data-testid={tid.channelReadOnlySwitch}
                    aria-label={community_settings_channel_read_only_aria()}
                    checked={postingPolicy === "admins_only"}
                    onCheckedChange={(checked) => setPostingPolicy(checked ? "admins_only" : "everyone")}
                  />
                </div>
                <p className="text-xs leading-snug text-muted-foreground">
                  {community_settings_channel_read_only_desc()}
                </p>
              </div>
            </div>
          )}
          {canEditBotDefaultPermission && (
            <div className="flex items-center gap-2.5">
              <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div id="channel-bot-permission-label" className="min-w-0 truncate text-sm font-medium text-foreground">
                    {community_members_bot_permissions()}
                  </div>
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    {showBotPermissionTightenHelp && (
                      <Popover>
                        <PopoverTrigger
                          openOnHover
                          delay={150}
                          data-testid={tid.channelBotPermissionHelp}
                          aria-label={community_settings_channel_bot_permissions_info_aria()}
                          className={cn(
                            buttonVariants({ variant: "ghost", size: "icon-xs" }),
                            "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          <CircleHelp className="size-3.5" aria-hidden="true" />
                        </PopoverTrigger>
                        <PopoverContent
                          data-testid={tid.channelBotPermissionHelpContent}
                          side="top"
                          align="end"
                          className="w-68 max-w-[calc(var(--app-safe-width)-2rem)] p-3 text-xs leading-relaxed"
                        >
                          <p
                            data-testid={tid.channelBotPermissionTightenNote}
                            className="text-muted-foreground"
                          >
                            {community_settings_channel_bot_permissions_tighten_note()}
                          </p>
                        </PopoverContent>
                      </Popover>
                    )}
                    <Select
                      items={CHANNEL_BOT_PERMISSION_OPTIONS}
                      value={botDefaultPermission}
                      onValueChange={(value) => { if (value) setBotDefaultPermission(value as ChannelBotDefaultPermission) }}
                    >
                      <SelectTrigger
                        aria-labelledby="channel-bot-permission-label"
                        data-testid={tid.channelBotPermissionSelect}
                        size="sm"
                        className="shrink-0 bg-background"
                      >
                        <SelectValue>{selectedBotPermissionOption.label}</SelectValue>
                      </SelectTrigger>
                      <SelectContent align="end" alignItemWithTrigger={false} className="w-max min-w-(--anchor-width) max-w-[calc(var(--app-safe-width)-2rem)]">
                        {CHANNEL_BOT_PERMISSION_OPTIONS.map((o) => (
                          <SelectItem
                            key={o.value}
                            value={o.value}
                            data-testid={tid.channelBotPermissionOption(o.value)}
                          >
                            {o.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <p className="text-xs leading-snug text-muted-foreground">
                  {selectedBotPermissionOption.desc}
                </p>
              </div>
            </div>
          )}
          {canEditDefaultNotificationLevel && (
            <div className="flex items-center gap-2.5">
              <Bell className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div
                    id="channel-default-notif-label"
                    className="min-w-0 truncate text-sm font-medium text-foreground"
                  >
                    {community_settings_channel_default_notifications_label()}
                  </div>
                  <Select items={defaultNotifOptions} value={defaultNotifValue} onValueChange={(v) => { if (v) setDefaultNotificationLevel(fromChannelDefaultNotificationSelectValue(v)) }}>
                    <SelectTrigger aria-labelledby="channel-default-notif-label" data-testid={tid.channelDefaultNotifSelect} size="sm" className="shrink-0 bg-background">
                      <SelectValue>{selectedDefaultNotifOption.shortLabel}</SelectValue>
                    </SelectTrigger>
                    <SelectContent align="end" alignItemWithTrigger={false} className="w-max min-w-(--anchor-width) max-w-[calc(var(--app-safe-width)-2rem)]">
                      {defaultNotifOptions.map((o) => (
                        <SelectItem key={o.value} value={o.value} data-testid={tid.channelDefaultNotifOption(o.value)}>{o.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <p className="text-xs leading-snug text-muted-foreground">{selectedDefaultNotifOption.desc}</p>
              </div>
            </div>
          )}
    </>
  )

  return (
    <CreateDialogShell
      dirty={dirty}
      onClose={onClose}
      title={editing
        ? category
          ? m.community_settings_channel_create_edit_in_category({ category })
          : m.community_channels_edit_channel()
        : category
          ? m.community_settings_channel_create_new_in_category({ category })
          : m.community_settings_channel_create_new_title()}
      footer={(requestClose) => (
        <>
          <Button variant="ghost" size="sm" onClick={requestClose}>
            {common_action_cancel()}
          </Button>
          <Button
            size="sm"
            data-testid={tid.createChannelSubmit}
            onClick={submit}
            disabled={!namePreview.slug || (editing && !dirty)}
          >
            {editing ? tools_codex_save_prefix().trim() : community_channels_create_channel()}
          </Button>
        </>
      )}
    >
        <div className="min-w-0 space-y-5 px-5 pb-5 pt-2">
          {/* Channel name = hero: large inline title input, glyph in front. */}
          <div>
            <div className="flex items-center gap-2">
              <EntityIcon kind={type} className="size-6 shrink-0 text-muted-foreground" />
              <Input variant="frameless"
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={onEnterSubmit(submit)}
                placeholder="new-channel"
                autoFocus
                aria-label={community_settings_channel_name_aria()}
                className={[
                  "w-full rounded-none border-0 border-b border-transparent bg-transparent p-0",
                  "text-3xl font-medium leading-tight tracking-tight shadow-none outline-none",
                  "placeholder:font-normal placeholder:text-muted-foreground/40",
                  "focus-visible:border-ring focus-visible:ring-0",
                ].join(" ")}
              />
            </div>
            <div className="mt-1 pl-8">
              <SlugHint {...namePreview} />
            </div>
          </div>
          {/* Channel type = secondary: quiet vertical list, selected row tinted + check. */}
          {!editing && (
            <div>
              <div className="mb-1 text-xs text-muted-foreground">
                {community_pages_doc_editor_hint_prefix()}
              </div>
              <RadioGroup
                value={type}
                onValueChange={(value) => setType(value as ChannelType)}
                aria-label={community_settings_channel_type_aria()}
                className="gap-1"
              >
                {options.map((o) => (
                  <FieldLabel
                    key={o.value}
                    variant="option"
                    data-selected={type === o.value || undefined}
                    className="items-center gap-3 p-2"
                  >
                    <RadioGroupItem value={o.value} />
                    <EntityIcon kind={o.value} className="size-4 shrink-0 text-muted-foreground" />
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium">{o.label}</span>
                      <span className="block text-xs text-muted-foreground">{o.desc}</span>
                    </span>
                  </FieldLabel>
                ))}
              </RadioGroup>
            </div>
          )}
          {hasAdvancedOptions && (
            editing ? (
              permissionFields
            ) : (
              <div className="pt-1">
                <button
                  type="button"
                  data-testid={tid.createChannelAdvancedToggle}
                  aria-expanded={advancedOpen}
                  aria-controls={advancedPanelId}
                  onClick={() => setAdvancedOpen((open) => !open)}
                  className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md py-1 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <ChevronRight
                      className={cn(
                        "size-3.5 shrink-0 transition-transform duration-150",
                        advancedOpen && "rotate-90",
                      )}
                      aria-hidden="true"
                    />
                    <span>{community_settings_advanced_label()}</span>
                  </span>
                  {!advancedOpen && advancedSummary && (
                    <span className="min-w-0 truncate font-normal text-foreground/80">
                      {advancedSummary}
                    </span>
                  )}
                </button>
                {advancedOpen && (
                  <div
                    id={advancedPanelId}
                    className="mt-2.5 space-y-5 rounded-xl bg-muted/30 p-3.5"
                  >
                    {permissionFields}
                  </div>
                )}
              </div>
            )
          )}
        </div>
    </CreateDialogShell>
  )
}
