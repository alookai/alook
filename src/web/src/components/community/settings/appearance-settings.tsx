"use client"

import { Sun, Moon, Monitor } from "@/components/icons/lucide"
import { useTheme } from "next-themes"
import { Button } from "@/components/ui/button"
import { FieldDescription, FieldLegend, FieldSet } from "@/components/ui/field"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useThemePack } from "@/lib/theme/theme-context"
import { useTextScale } from "@/hooks/use-text-scale"
import styles from "./appearance-settings.module.css"

const THEME_OPTIONS = [
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
  { value: "system", label: "System", icon: Monitor },
] as const

export function AppearanceSettings() {
  const { theme, setTheme } = useTheme()
  const { packId, pack, packs, setPackId } = useThemePack()
  const { scaleId, setScaleId, options: textScaleOptions } = useTextScale()
  const mounted = useHydratedClient()
  const singleMode = pack.supportedModes.length === 1 ? pack.supportedModes[0] : null
  const active = mounted ? (singleMode ?? theme ?? "system") : undefined

  return (
    <div className="flex flex-col gap-6">
      {packs.length > 1 && (
        <FieldSet className="min-w-0 gap-2">
          <FieldLegend variant="label" className="mb-1.5 text-xs font-normal text-muted-foreground">
            Style
          </FieldLegend>
          <div className={styles.switch}>
            {packs.map((candidate) => (
              <Button
                key={candidate.id}
                variant={mounted && packId === candidate.id ? "secondary" : "ghost"}
                onClick={() => setPackId(candidate.id)}
                aria-pressed={mounted ? packId === candidate.id : undefined}
              >
                {candidate.label}
              </Button>
            ))}
          </div>
          <FieldDescription className="text-center text-xs">{pack.description}</FieldDescription>
        </FieldSet>
      )}
      <FieldSet className="min-w-0 gap-2">
        <FieldLegend variant="label" className="mb-1.5 text-xs font-normal text-muted-foreground">
          Theme
        </FieldLegend>
        <div className={styles.switch}>
          {THEME_OPTIONS.map(({ value, label, icon: Icon }) => {
            const disabled = singleMode !== null && value !== singleMode
            return (
              <Button
                key={value}
                variant={active === value ? "secondary" : "ghost"}
                disabled={disabled}
                onClick={() => setTheme(value)}
                aria-pressed={active === value}
              >
                <Icon aria-hidden="true" className="size-4" />{label}
              </Button>
            )
          })}
        </div>
        {singleMode && (
          <FieldDescription className="text-center text-xs">
            {pack.label} is a {singleMode}-only theme.
          </FieldDescription>
        )}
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
    </div>
  )
}
