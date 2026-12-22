"use client"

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
    { value: "text", label: "Text", desc: "Send messages, images, emoji, and opinions" },
    { value: "forum", label: "Forum", desc: "Create a space for organized discussions" },
  ]
  const selectedBotPermissionOption =
    CHANNEL_BOT_PERMISSION_OPTIONS.find((o) => o.value === botDefaultPermission) ?? CHANNEL_BOT_PERMISSION_OPTIONS[0]!
  const defaultNotifOptions = getChannelDefaultNotificationOptions(serverDefaultNotificationLevel)
  const defaultNotifValue = defaultNotificationLevel ?? CHANNEL_DEFAULT_NOTIFICATION_INHERIT
  const selectedDefaultNotifOption = defaultNotifOptions.find((o) => o.value === defaultNotifValue) ?? defaultNotifOptions[0]!
  const showBotPermissionTightenHelp =
    editing && initialBotDefaultPermission === "write" && botDefaultPermission !== "write"
  const advancedSummary = [
    canEditPostingPolicy && postingPolicy === "admins_only" ? "Read-only" : null,
    canEditBotDefaultPermission && botDefaultPermission !== "write"
      ? `Bots: ${selectedBotPermissionOption.label}`
      : null,
    canEditDefaultNotificationLevel && defaultNotificationLevel !== null
      ? `Notifications: ${selectedDefaultNotifOption.shortLabel}`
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
            <div className={cn("flex items-center gap-2.5", editing && "border-t border-border/60 pt-3")}>
              <Lock className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-sm font-medium text-foreground">Read-only</div>
                  <Switch
                    data-testid={tid.channelReadOnlySwitch}
                    aria-label="Read-only channel"
                    checked={postingPolicy === "admins_only"}
                    onCheckedChange={(checked) => setPostingPolicy(checked ? "admins_only" : "everyone")}
                  />
                </div>
                <p className="text-xs leading-snug text-muted-foreground">
                  Only admins and allowed posters can post
                </p>
              </div>
            </div>
          )}
          {canEditBotDefaultPermission && (
            <div className={cn("flex items-center gap-2.5", (editing || canEditPostingPolicy) && "border-t border-border/60 pt-3")}>
              <Bot className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div id="channel-bot-permission-label" className="min-w-0 truncate text-sm font-medium text-foreground">
                    Bot permissions
                  </div>
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    {showBotPermissionTightenHelp && (
                      <Popover>
                        <PopoverTrigger
                          openOnHover
                          delay={150}
                          data-testid={tid.channelBotPermissionHelp}
                          aria-label="Bot permissions info"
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
                            Admin bots stay set to Can read &amp; write. Other bots inherit the new default.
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
            <div className={cn("flex items-center gap-2.5", (editing || canEditPostingPolicy || canEditBotDefaultPermission) && "border-t border-border/60 pt-3")}>
              <Bell className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <div id="channel-default-notif-label" className="min-w-0 truncate text-sm font-medium text-foreground">Default notifications</div>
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
      title={`${editing ? "Edit channel" : "New channel"}${category ? ` in ${category}` : ""}`}
      footer={(requestClose) => (
        <>
          <Button variant="ghost" size="sm" onClick={requestClose}>Cancel</Button>
          <Button size="sm" data-testid={tid.createChannelSubmit} onClick={submit} disabled={!namePreview.slug || (editing && !dirty)}>{editing ? "Save" : "Create Channel"}</Button>
        </>
      )}
    >
        <div className="min-w-0 space-y-4 px-5 pb-5 pt-2">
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
                aria-label="Channel name"
                className="w-full rounded-none border-0 border-b border-transparent bg-transparent p-0 text-[30px] font-medium leading-tight tracking-tight shadow-none outline-none placeholder:font-normal placeholder:text-muted-foreground/40 focus-visible:border-ring focus-visible:ring-0"
              />
            </div>
            <div className="mt-1 pl-8">
              <SlugHint {...namePreview} />
            </div>
          </div>
          {/* Channel type = secondary: quiet vertical list, selected row tinted + check. */}
          {!editing && (
            <div>
              <div className="mb-1 text-xs text-muted-foreground">Type</div>
              <RadioGroup value={type} onValueChange={(value) => setType(value as ChannelType)} aria-label="Channel type" className="gap-1">
                {options.map((o) => (
                  <FieldLabel
                    key={o.value}
                    data-selected={type === o.value || undefined}
                    className={[
                      "flex w-full items-center gap-3 rounded-lg border p-2 text-left cursor-pointer transition-colors",
                      type === o.value ? "bg-accent" : "hover:bg-accent/40",
                    ].join(" ")}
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
              <div className="border-t border-border/60 pt-2">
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
                    <span>Advanced</span>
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
                    className="mt-2.5 space-y-3 rounded-lg border border-border/60 bg-muted/25 p-3"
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
