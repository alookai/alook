"use client"

import { ChevronRight, CreditCard, KeyRound, LockKeyhole, Mail, Shield } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"

const PII_STARTER_PRESETS = [
  {
    id: "phone-email",
    title: "Phone & Email",
    description: "Hide phone numbers and email addresses before messages leave your machine.",
    icon: Mail,
    prompt:
      "Add a privacy filter that automatically redacts phone numbers and email addresses before you send any message. Show me a brief confirmation once the filter is active.",
  },
  {
    id: "api-keys-tokens",
    title: "API Keys & Tokens",
    description: "Redact bearer tokens, API keys, and webhook signing secrets.",
    icon: KeyRound,
    prompt:
      "Add a privacy filter that automatically redacts API keys, bearer tokens, and webhook secrets before you send any message. Show me a brief confirmation once the filter is active.",
  },
  {
    id: "card-id-numbers",
    title: "Card & ID Numbers",
    description: "Mask payment card numbers and government identification numbers.",
    icon: CreditCard,
    prompt:
      "Add a privacy filter that automatically redacts payment card numbers and government ID numbers before you send any message. Show me a brief confirmation once the filter is active.",
  },
  {
    id: "passwords-private-keys",
    title: "Passwords & Private Keys",
    description: "Catch passwords, PEM blocks, and private SSH keys in outgoing text.",
    icon: LockKeyhole,
    prompt:
      "Add a privacy filter that automatically redacts passwords, PEM private key blocks, and SSH private keys before you send any message. Show me a brief confirmation once the filter is active.",
  },
] as const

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
    <div data-slot="pii-starter-presets" className="flex flex-col gap-4">
      <div className="flex items-start gap-3 rounded-xl border border-border/50 bg-muted/30 p-4">
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-muted text-muted-foreground">
          <Shield aria-hidden="true" className="size-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium text-foreground">No filters yet</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Pick a starter preset to ask {botName} to set up a local redaction filter before sending messages.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
        {PII_STARTER_PRESETS.map((preset) => {
          const Icon = preset.icon
          return (
            <Button
              key={preset.id}
              type="button"
              variant="ghost"
              disabled={disabled || !onSelectPreset}
              data-testid={`pii-preset-${preset.id}`}
              onClick={() => onSelectPreset?.(preset.prompt)}
              className="h-auto min-h-11 w-full items-start justify-start gap-3 rounded-lg border border-border/50 bg-card/40 p-3 text-left font-normal whitespace-normal hover:border-foreground/20 hover:bg-accent/40"
            >
              <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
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
