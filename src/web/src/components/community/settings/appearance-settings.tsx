"use client"

import { Sun, Moon, Monitor } from "@/components/icons/lucide"
import { useTheme } from "next-themes"
import { Button } from "@/components/ui/button"
import { FieldDescription, FieldLegend, FieldSet } from "@/components/ui/field"
import { Switch } from "@/components/ui/switch"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import { useMessageChainFoldPreference } from "@/hooks/community/use-message-chain-fold-preference"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useTextScale } from "@/hooks/use-text-scale"
import { tid } from "@/lib/community/testids"
import styles from "./appearance-settings.module.css"

const THEME_OPTIONS = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
] as const

export function AppearanceSettings() {
  const { theme, setTheme } = useTheme()
  const currentUserId = useOptionalCurrentUserId()
  const { scaleId, setScaleId, options: textScaleOptions } = useTextScale()
  const { enabled: hideIntermediateReplies, setEnabled: setHideIntermediateReplies } = useMessageChainFoldPreference(currentUserId)
  const mounted = useHydratedClient()
  const active = mounted ? (theme ?? "system") : undefined

  return (
    <div className="flex flex-col gap-6">
      <FieldSet className="min-w-0 gap-2">
        <FieldLegend variant="label" className="mb-1.5 text-xs font-normal text-muted-foreground">
          Theme
        </FieldLegend>
        <div className={styles.switch}>
          {THEME_OPTIONS.map(({ value, label, icon: Icon }) => (
            <Button
              key={value}
              variant={active === value ? "secondary" : "ghost"}
              onClick={() => setTheme(value)}
              aria-pressed={active === value}
            >
              <Icon aria-hidden="true" className="size-4" />{label}
            </Button>
          ))}
        </div>
      </FieldSet>
      <FieldSet className="min-w-0 gap-2">
        <FieldLegend variant="label" className="mb-1.5 text-xs font-normal text-muted-foreground">
          Text size
        </FieldLegend>
        <div className={styles.switch}>
          {textScaleOptions.map((option) => (
            <Button
              key={option.id}
              variant={mounted && scaleId === option.id ? "secondary" : "ghost"}
              onClick={() => setScaleId(option.id)}
              aria-pressed={mounted ? scaleId === option.id : undefined}
            >
              {option.label}
            </Button>
          ))}
        </div>
        <FieldDescription className="text-center text-xs">
          Scales interface and message typography while respecting browser zoom.
        </FieldDescription>
      </FieldSet>
      <div className="flex items-start justify-between gap-4 border-t border-border/60 pt-5">
        <div className="min-w-0 space-y-1">
          <label htmlFor="appearance-hide-intermediate-replies" className="text-sm font-medium text-foreground">
            Hide intermediate replies
          </label>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Fold back-and-forth replies from others into one row above the latest reply.
          </p>
        </div>
        <Switch
          id="appearance-hide-intermediate-replies"
          data-testid={tid.appearanceMessageChainFold}
          aria-label="Hide intermediate replies"
          checked={mounted ? hideIntermediateReplies : true}
          onCheckedChange={setHideIntermediateReplies}
          className="mt-0.5"
        />
      </div>
    </div>
  )
}
