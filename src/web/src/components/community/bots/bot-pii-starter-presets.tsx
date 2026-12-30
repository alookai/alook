"use client"

import type { ComponentType } from "react"
import { community_bots_pii_presets_empty_title } from "#paraglide/messages/community_bots_pii_presets_empty_title"
import { ChevronRight, CreditCard, KeyRound, LockKeyhole, Mail, Shield } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { SURFACE_TONAL_CLASS } from "@/components/ui/surface"

type PresetIcon = ComponentType<{ className?: string; "aria-hidden"?: boolean | "true" | "false" }>

export interface PrivacyStarterPreset {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly icon: PresetIcon
  readonly prompt: string
}

const PII_STARTER_PRESETS: readonly PrivacyStarterPreset[] = [
  {
    id: "phone-email",
    title: "Phone & email",
    description: "Phone numbers and email addresses.",
    icon: Mail,
    prompt:
      "Add a privacy filter that blocks phone numbers and email addresses before anything leaves my computer. "
      + "Let me know once it's turned on.",
  },
  {
    id: "api-keys-tokens",
    title: "Secret keys & logins",
    description: "Secret app keys and login tokens.",
    icon: KeyRound,
    prompt:
      "Add a privacy filter that blocks secret app keys and login tokens before anything leaves my computer. "
      + "Let me know once it's turned on.",
  },
  {
    id: "card-id-numbers",
    title: "Card & ID numbers",
    description: "Bank card and government ID numbers.",
    icon: CreditCard,
    prompt:
      "Add a privacy filter that blocks bank card numbers and government ID numbers "
      + "before anything leaves my computer. Let me know once it's turned on.",
  },
  {
    id: "passwords-private-keys",
    title: "Passwords & private keys",
    description: "Passwords and private security keys in messages or files.",
    icon: LockKeyhole,
    prompt:
      "Add a privacy filter that blocks passwords and private security keys before anything leaves my computer. "
      + "Let me know once it's turned on.",
  },
]

export function PrivacyStarterPresets({
  slot,
  icon: HeaderIcon,
  title,
  description,
  presets,
  testIdPrefix,
  disabled = false,
  onSelectPreset,
}: {
  slot: string
  icon: PresetIcon
  title: string
  description: string
  presets: readonly PrivacyStarterPreset[]
  testIdPrefix: string
  disabled?: boolean
  onSelectPreset?: (prompt: string) => void
}) {
  return (
    <div data-slot={slot} className="flex flex-col gap-4">
      <div className={`flex items-start gap-3 ${SURFACE_TONAL_CLASS} p-4`}>
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
          <HeaderIcon aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {presets.map((preset) => {
          const Icon = preset.icon
          return (
            <Button
              key={preset.id}
              type="button"
              variant="ghost"
              disabled={disabled || !onSelectPreset}
              data-testid={`${testIdPrefix}-${preset.id}`}
              onClick={() => onSelectPreset?.(preset.prompt)}
              className={
                "h-auto min-h-11 w-full items-start justify-start gap-3 rounded-xl "
                + "bg-muted/25 p-3 text-left font-normal whitespace-normal hover:bg-accent/50"
              }
            >
              <span
                className={
                  "mt-0.5 grid size-7 shrink-0 place-items-center "
                  + "rounded-md bg-muted text-muted-foreground"
                }
              >
                <Icon aria-hidden="true" className="size-3.5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">{preset.title}</span>
                <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
                  {preset.description}
                </span>
              </span>
              <ChevronRight aria-hidden="true" className="mt-1 size-4 shrink-0 text-muted-foreground" />
            </Button>
          )
        })}
      </div>
    </div>
  )
}

export function BotPiiStarterPresets({
  botName,
  disabled = false,
  onSelectPreset,
}: {
  botName: string
  disabled?: boolean
  onSelectPreset?: (prompt: string) => void
}) {
  return (
    <PrivacyStarterPresets
      slot="pii-starter-presets"
      icon={Shield}
      title={community_bots_pii_presets_empty_title()}
      description={`Pick a starter preset to ask ${botName} to block sensitive info on your computer.`}
      presets={PII_STARTER_PRESETS}
      testIdPrefix="pii-preset"
      disabled={disabled}
      onSelectPreset={onSelectPreset}
    />
  )
}
