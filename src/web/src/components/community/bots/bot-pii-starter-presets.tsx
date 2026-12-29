"use client"

import { CreditCard, KeyRound, LockKeyhole, Mail, Shield } from "@/components/icons/lucide"
import { PrivacyStarterPresets, type PrivacyStarterPreset } from "./bot-privacy-panel-shell"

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
      title="No filters yet"
      description={`Pick a starter preset to ask ${botName} to block sensitive info on your computer.`}
      presets={PII_STARTER_PRESETS}
      testIdPrefix="pii-preset"
      disabled={disabled}
      onSelectPreset={onSelectPreset}
    />
  )
}
