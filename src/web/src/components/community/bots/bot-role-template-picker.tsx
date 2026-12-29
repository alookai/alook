"use client"

import { assertNever } from "@alook/shared"
import * as m from "#paraglide/messages"
import { Activity, Check, Mail, Palette, Pencil, Terminal } from "@/components/icons/lucide"
import { Label } from "@/components/ui/label"
import {
  BOT_ROLE_UI_META,
  findBotRoleUiMeta,
  type BotRoleTemplateId,
} from "@/lib/community/bots/bot-role-templates"
import { cn } from "@/lib/utils"
import badgeStyles from "./bot-role-badges.module.css"

export function BotRoleIcon({
  id,
  className,
}: {
  id: BotRoleTemplateId
  className?: string
}) {
  switch (id) {
    case "design-frontend":
      return <Palette aria-hidden="true" className={className} />
    case "architect-backend":
      return <Terminal aria-hidden="true" className={className} />
    case "ops-monitoring":
      return <Activity aria-hidden="true" className={className} />
    case "personal-assistant":
      return <Mail aria-hidden="true" className={className} />
    case "content-writer":
      return <Pencil aria-hidden="true" className={className} />
    default:
      return assertNever(id)
  }
}

export function BotRoleTemplatePicker({
  value,
  onChange,
  selectedMachineOnline = true,
}: {
  value: BotRoleTemplateId | null
  onChange: (id: BotRoleTemplateId | null) => void
  selectedMachineOnline?: boolean
}) {
  const selected = findBotRoleUiMeta(value)

  return (
    <div data-slot="bot-role-template-picker" className="flex min-w-0 flex-col gap-2">
      <Label className="text-xs text-muted-foreground">
        {m.community_bots_template_heading()}
      </Label>

      <div
        role="radiogroup"
        aria-label={m.community_bots_template_heading()}
        className="flex flex-wrap gap-2"
      >
        <button
          type="button"
          role="radio"
          aria-checked={value === null}
          data-selected={value === null ? "true" : undefined}
          onClick={() => onChange(null)}
          className={badgeStyles.blankKeycap}
        >
          {value === null ? <Check aria-hidden="true" className="size-3.5 shrink-0" /> : null}
          <span>{m.community_bots_template_blank()}</span>
        </button>

        {BOT_ROLE_UI_META.map((template) => {
          const active = value === template.id
          return (
            <button
              key={template.id}
              type="button"
              role="radio"
              aria-checked={active}
              data-role-tone={template.id}
              data-selected={active ? "true" : undefined}
              onClick={() => onChange(template.id)}
              className={cn(badgeStyles.tone, badgeStyles.roleKeycap)}
            >
              <span className={badgeStyles.medallion}>
                <BotRoleIcon id={template.id} className="size-3 shrink-0" />
              </span>
              <span>{template.role}</span>
            </button>
          )
        })}
      </div>

      {selected && !selectedMachineOnline ? (
        <p data-slot="bot-role-template-note" className="text-xs leading-relaxed text-muted-foreground">
          {m.community_bots_template_offline_note()}
        </p>
      ) : null}
    </div>
  )
}
